package native

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const maxACPContextWindow = 100_000_000

// ACPProbe describes what one isolated ACP session/new handshake reports:
// whether credentials are required and which selectable models are offered.
type ACPProbe struct {
	AuthenticationRequired bool
	Models                 ModelList
}

// ACPProbeOptions configures a standard ACP 1.0 catalog and authentication
// probe against an arbitrary ACP server executable.
type ACPProbeOptions struct {
	ProviderID  string
	DisplayName string
	Args        []string
	TempBase    string
	OpenCall    func(ctx context.Context, conn *acpConn, env map[string]string, open func() (json.RawMessage, error)) (json.RawMessage, error)
}

type acpSessionUsage struct {
	latestSize    int
	usageSeq      uint64
	cmdSeq        uint64
	configOptions []acpConfigOption
}

type acpUsageObserver struct {
	mu          sync.Mutex
	sessions    map[string]*acpSessionUsage
	notifyCh    chan struct{}
	hasModelsFn func([]acpConfigOption) bool
}

func newACPUsageObserver(hasModelsFn func([]acpConfigOption) bool) *acpUsageObserver {
	return &acpUsageObserver{
		sessions:    map[string]*acpSessionUsage{},
		notifyCh:    make(chan struct{}, 1),
		hasModelsFn: hasModelsFn,
	}
}

func (o *acpUsageObserver) sessionLocked(sessionID string) *acpSessionUsage {
	state, ok := o.sessions[sessionID]
	if !ok {
		state = &acpSessionUsage{}
		o.sessions[sessionID] = state
	}
	return state
}

func (o *acpUsageObserver) signal() {
	select {
	case o.notifyCh <- struct{}{}:
	default:
	}
}

func (o *acpUsageObserver) handle(frame acpFrame) {
	if frame.Method != "session/update" {
		return
	}
	var envelope struct {
		SessionID string `json:"sessionId"`
		Update    struct {
			SessionUpdate string            `json:"sessionUpdate"`
			Size          json.RawMessage   `json:"size"`
			ConfigOptions []acpConfigOption `json:"configOptions"`
		} `json:"update"`
	}
	if json.Unmarshal(frame.Params, &envelope) != nil || envelope.SessionID == "" {
		return
	}
	switch envelope.Update.SessionUpdate {
	case "usage_update":
		size, ok := parseACPContextWindow(envelope.Update.Size)
		if !ok {
			size = 0
		}
		o.mu.Lock()
		state := o.sessionLocked(envelope.SessionID)
		state.latestSize = size
		state.usageSeq++
		o.mu.Unlock()
		o.signal()
	case "available_commands_update":
		o.mu.Lock()
		state := o.sessionLocked(envelope.SessionID)
		state.cmdSeq++
		o.mu.Unlock()
		o.signal()
	case "config_option_update":
		accept := len(envelope.Update.ConfigOptions) > 0
		if o.hasModelsFn != nil {
			accept = o.hasModelsFn(envelope.Update.ConfigOptions)
		}
		if accept {
			o.mu.Lock()
			state := o.sessionLocked(envelope.SessionID)
			state.configOptions = envelope.Update.ConfigOptions
			o.mu.Unlock()
			o.signal()
		}
	}
}

func (o *acpUsageObserver) snapshot(sessionID string) (usageSeq, cmdSeq uint64) {
	o.mu.Lock()
	defer o.mu.Unlock()
	state, ok := o.sessions[sessionID]
	if !ok {
		return 0, 0
	}
	return state.usageSeq, state.cmdSeq
}

func (o *acpUsageObserver) updatedSession(session acpSession) (acpSession, bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	state := o.sessions[session.SessionID]
	if state == nil || len(state.configOptions) == 0 {
		return session, false
	}
	session.ConfigOptions = state.configOptions
	return session, true
}

func (o *acpUsageObserver) waitConfigOptions(ctx context.Context, primary acpSession, fallbacks ...acpSession) acpSession {
	check := func() (acpSession, bool) {
		if session, ok := o.updatedSession(primary); ok {
			return session, true
		}
		for _, fallback := range fallbacks {
			if session, ok := o.updatedSession(fallback); ok {
				return session, true
			}
		}
		return primary, false
	}
	if session, ok := check(); ok {
		return session
	}
	timer := time.NewTimer(antigravityProbeCatalogWait)
	defer timer.Stop()
	for {
		select {
		case <-o.notifyCh:
			if session, ok := check(); ok {
				return session
			}
			continue
		case <-timer.C:
		case <-ctx.Done():
		}
		session, _ := check()
		return session
	}
}

// wait blocks until a new usage_update arrives for sessionID after
// prevUsageSeq, or until totalWait expires or ctx is cancelled.
func (o *acpUsageObserver) wait(
	ctx context.Context,
	sessionID string,
	prevUsageSeq, prevCmdSeq uint64,
	totalWait, settleAfterCmd time.Duration,
) (size int, gotUsage, sawCmd bool) {
	check := func() (int, bool, bool) {
		o.mu.Lock()
		defer o.mu.Unlock()
		state, ok := o.sessions[sessionID]
		if !ok {
			return 0, false, false
		}
		return state.latestSize, state.usageSeq > prevUsageSeq, state.cmdSeq > prevCmdSeq
	}
	size, gotUsage, sawCmd = check()
	if gotUsage {
		return size, true, sawCmd
	}
	if totalWait <= 0 {
		return 0, false, sawCmd
	}
	totalTimer := time.NewTimer(totalWait)
	defer totalTimer.Stop()
	var settleTimer *time.Timer
	var settleC <-chan time.Time
	armSettle := func() {
		if settleAfterCmd <= 0 || settleTimer != nil {
			return
		}
		settleTimer = time.NewTimer(settleAfterCmd)
		settleC = settleTimer.C
	}
	defer func() {
		if settleTimer != nil {
			settleTimer.Stop()
		}
	}()
	if sawCmd {
		armSettle()
	}
	for {
		select {
		case <-o.notifyCh:
			size, gotUsage, sawCmd = check()
			if gotUsage {
				return size, true, sawCmd
			}
			if sawCmd {
				armSettle()
			}
		case <-settleC:
			size, gotUsage, sawCmd = check()
			if gotUsage {
				return size, true, sawCmd
			}
			return 0, false, sawCmd
		case <-totalTimer.C:
			size, gotUsage, sawCmd = check()
			if gotUsage {
				return size, true, sawCmd
			}
			return 0, false, sawCmd
		case <-ctx.Done():
			size, gotUsage, sawCmd = check()
			if gotUsage {
				return size, true, sawCmd
			}
			return 0, false, sawCmd
		}
	}
}

func parseACPContextWindow(raw json.RawMessage) (int, bool) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return 0, false
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] < '0' || trimmed[i] > '9' {
			return 0, false
		}
	}
	size, err := strconv.Atoi(trimmed)
	if err != nil || size <= 0 || size > maxACPContextWindow {
		return 0, false
	}
	return size, true
}

func acpModelConfigOption(session acpSession) *acpConfigOption {
	for i := range session.ConfigOptions {
		if session.ConfigOptions[i].Category == "model" {
			return &session.ConfigOptions[i]
		}
	}
	for i := range session.ConfigOptions {
		if session.ConfigOptions[i].ID == "model" {
			return &session.ConfigOptions[i]
		}
	}
	return nil
}

func acpEffortConfigOption(session acpSession) *acpConfigOption {
	for i := range session.ConfigOptions {
		if session.ConfigOptions[i].Category == "thought_level" {
			return &session.ConfigOptions[i]
		}
	}
	for i := range session.ConfigOptions {
		if session.ConfigOptions[i].ID == "thought_level" || session.ConfigOptions[i].ID == "reasoning_effort" {
			return &session.ConfigOptions[i]
		}
	}
	return nil
}

// CatalogFromACPSession extracts a normalized ModelList from a standard ACP 1.0
// session/new response, supporting both flat model options and provider-grouped
// route tuples (`["provider","model"]`) as well as standard thought_level /
// reasoning_effort config options (`"off"` -> `"none"`).
func CatalogFromACPSession(session acpSession, provider string, windows map[string]int) ModelList {
	if strings.TrimSpace(provider) == "" {
		provider = "acp"
	}
	var efforts *EffortSupport
	if effortOpt := acpEffortConfigOption(session); effortOpt != nil {
		var ec effortCatalog
		for _, choice := range effortOpt.flatChoices() {
			canonical := acpCanonicalConfigValue("thought_level", choice.Value)
			if canonical == "" {
				continue
			}
			ec.add(canonical, choice.Description)
		}
		efforts = ec.support(acpCanonicalConfigValue("thought_level", effortOpt.CurrentValue))
	}

	var catalog catalogModels
	if modelOpt := acpModelConfigOption(session); modelOpt != nil {
		choices := modelOpt.flatChoices()
		// The wire value identifies a route. Providers can offer the same model.
		defaultAssigned := false
		for _, choice := range choices {
			id := strings.TrimSpace(choice.Value)
			if id == "" {
				continue
			}
			label := choice.Name
			group, model, tuple := acpParseModelTuple(id)
			if tuple {
				if label == "" {
					label = model
				}
				label += " (" + group + ")"
			}
			isDefault := id == strings.TrimSpace(modelOpt.CurrentValue)
			defaultAssigned = defaultAssigned || isDefault
			win := windows[id]
			if win == 0 {
				win = windows[model]
			}
			catalog.add(ModelOption{
				ID:            id,
				Label:         label,
				Provider:      provider,
				Default:       isDefault,
				Effort:        efforts,
				ContextWindow: win,
			})
		}
		list := catalog.list()
		if !defaultAssigned && len(list.Models) > 0 {
			list.Models[0].Default = true
		}
		return list
	}

	if session.Models != nil {
		for _, m := range session.Models.AvailableModels {
			id := strings.TrimSpace(m.ModelID)
			if id == "" {
				continue
			}
			catalog.add(ModelOption{
				ID:            id,
				Label:         m.Name,
				Provider:      provider,
				Default:       id == session.Models.CurrentModelID,
				Effort:        efforts,
				ContextWindow: windows[id],
			})
		}
	}
	return catalog.list()
}

// ProbeACPCatalog runs an isolated `initialize` -> `session/new` ->
// `session/close` exchange against a standard ACP 1.0 executable and returns
// its authentication status and discovered model catalog.
func ProbeACPCatalog(ctx context.Context, inv Invocation, opts ACPProbeOptions) (ACPProbe, error) {
	providerID := opts.ProviderID
	if strings.TrimSpace(providerID) == "" {
		providerID = "acp"
	}
	displayName := opts.DisplayName
	if strings.TrimSpace(displayName) == "" {
		displayName = "ACP"
	}
	root, removeRoot, err := localworkspace.PrivateTempRoot(opts.TempBase, "linger-acp-probe-")
	if err != nil {
		return ACPProbe{}, err
	}
	defer func() { _ = removeRoot() }()
	workDir := filepath.Join(root, "workspace")
	if err := privatefs.EnsureDir(workDir); err != nil {
		return ACPProbe{}, err
	}

	env := invocationEnvironment(inv)
	openCall := opts.OpenCall
	if openCall == nil {
		openCall = func(_ context.Context, _ *acpConn, _ map[string]string, open func() (json.RawMessage, error)) (json.RawMessage, error) {
			return open()
		}
	}
	hasModels := func(options []acpConfigOption) bool {
		return len(CatalogFromACPSession(acpSession{ConfigOptions: options}, providerID, nil).Models) > 0
	}
	observer := newACPUsageObserver(hasModels)
	var result ACPProbe
	err = withACPProcessArgs(ctx, inv, opts.Args, workDir, providerID, displayName, observer.handle, func(conn *acpConn) error {
		caps, err := acpInitializeNamed(ctx, conn, displayName)
		if acpNeedsAuth(err) {
			result.AuthenticationRequired = true
			return nil
		}
		if err != nil {
			return err
		}
		raw, err := openCall(ctx, conn, env, func() (json.RawMessage, error) {
			return conn.call(ctx, "session/new", map[string]any{"cwd": workDir, "mcpServers": []any{}})
		})
		if acpNeedsAuth(err) {
			result.AuthenticationRequired = true
			return nil
		}
		if err != nil {
			return err
		}
		var session acpSession
		if json.Unmarshal(raw, &session) != nil || session.SessionID == "" {
			return errors.New(displayName + " session/new returned no session")
		}
		if caps.SessionClose {
			defer func() {
				closeCtx, cancel := context.WithTimeout(context.Background(), time.Second)
				_, _ = conn.call(closeCtx, "session/close", map[string]any{"sessionId": session.SessionID})
				cancel()
			}()
		}
		if len(CatalogFromACPSession(session, providerID, nil).Models) == 0 {
			session = observer.waitConfigOptions(ctx, session)
		}
		var windows map[string]int
		if size, gotUsage, _ := observer.wait(ctx, session.SessionID, 0, 0, 50*time.Millisecond, 0); gotUsage && size > 0 {
			if modelOpt := acpModelConfigOption(session); modelOpt != nil && modelOpt.CurrentValue != "" {
				windows = map[string]int{modelOpt.CurrentValue: size}
			}
		}
		result.Models = CatalogFromACPSession(session, providerID, windows)
		return nil
	})
	return result, err
}

func withACPProcessArgs(
	ctx context.Context,
	inv Invocation,
	args []string,
	dir string,
	providerID string,
	displayName string,
	handle func(acpFrame),
	exchange func(*acpConn) error,
) error {
	proc, err := startACPProcess(inv, args, dir, providerID, displayName, nil, handle)
	if err != nil {
		return err
	}
	exchangeErr := exchange(proc.conn)
	if !proc.stop() && exchangeErr == nil {
		exchangeErr = errors.New(displayName + " probe process did not exit")
	}
	return exchangeErr
}

// invocationEnvironment reads back the environment an Invocation carries.
func invocationEnvironment(inv Invocation) map[string]string {
	env := map[string]string{}
	entries := inv.Env
	if entries == nil {
		entries = os.Environ()
	}
	for _, entry := range entries {
		if key, value, ok := strings.Cut(entry, "="); ok {
			env[key] = value
		}
	}
	return env
}
