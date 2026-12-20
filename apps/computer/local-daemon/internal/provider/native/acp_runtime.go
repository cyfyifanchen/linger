package native

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

const acpEventBuffer = 256

var errACPWake = errors.New("ACP turn woken by user input")

// acpDialect customizes only the provider-specific edges around the shared
// standard ACP 1.0 execution engine (launch flags, optional auth retry, and
// system-prompt attachment).
type acpDialect struct {
	CheckTool              func(*acpTurn, acpUpdate) bool
	ID                     string
	DisplayName            string
	DefaultModel           string
	ModelsAreVariants      bool // The model list describes effort variants, not selectable routes.
	TurnIDPrefix           string
	TextIDPrefix           string
	CallIDPrefix           string
	RequireActivityOrUsage bool
	Residents              *residentTable[*acpProcess]
	ResidentKey            func(Profile) string
	ResolveProgram         func(Profile) (string, error)
	PrepareLaunch          func(RunSpec, Profile) (args []string, hookEP *AntigravityHookEndpoint, hookDir, cleanHome, storeRoot string, err error)
	AuthFingerprint        func(env map[string]string) string
	OpenCall               func(ctx context.Context, conn *acpConn, env map[string]string, open func() (json.RawMessage, error)) (json.RawMessage, error)
	WarmPrestart           func(ctx context.Context, proc *acpProcess, env map[string]string, dir string) error
	PrepareSessionParams   func(params map[string]any, systemPrompt string, force bool)
	FormatPrompt           func(prompt string, spec RunSpec, resumed bool) string
	BeginCompactionWatch   func(t *acpTurn, sessionID string) func() *int64
}

func (d *acpDialect) runtimeSession(raw json.RawMessage) acpSession {
	var session acpSession
	if json.Unmarshal(raw, &session) != nil {
		return acpSession{}
	}
	if d != nil && d.ModelsAreVariants {
		session.Models = nil
	}
	return session
}

func (d *acpDialect) displayName() string {
	if d != nil && strings.TrimSpace(d.DisplayName) != "" {
		return d.DisplayName
	}
	return "ACP"
}

func (d *acpDialect) providerID() string {
	if d != nil && strings.TrimSpace(d.ID) != "" {
		return d.ID
	}
	return "acp"
}

func (d *acpDialect) residentKey(profile Profile) string {
	if d != nil && d.ResidentKey != nil {
		return d.ResidentKey(profile)
	}
	return strings.TrimSpace(profile.ContextKey)
}

func (d *acpDialect) isDefaultModel(model string) bool {
	return model == "" || (d != nil && d.DefaultModel != "" && model == d.DefaultModel)
}

func (d *acpDialect) openCall(ctx context.Context, conn *acpConn, env map[string]string, open func() (json.RawMessage, error)) (json.RawMessage, error) {
	if d != nil && d.OpenCall != nil {
		return d.OpenCall(ctx, conn, env, open)
	}
	return open()
}

// acpSettledRun returns a Run that never launched a turn: its events channel is
// closed and its single Outcome is ready immediately.
func acpSettledRun(outcome Outcome) *Run {
	events := make(chan Event)
	close(events)
	outcomes := make(chan Outcome, 1)
	outcomes <- outcome
	close(outcomes)
	return &Run{Events: events, Outcome: outcomes}
}

// acpRuntime manages ACP 1.0 processes for one dialect, sharing one process
// supervisor, resident pool protocol, MCP front, and session state machine.
type acpRuntime struct {
	profile Profile
	dialect *acpDialect
}

func newACPRuntime(profile Profile, dialect *acpDialect) Runtime {
	return &acpRuntime{profile: profile, dialect: dialect}
}

func acpPromptHash(prompt string) string {
	sum := sha256.Sum256([]byte(prompt))
	return hex.EncodeToString(sum[:])
}

func (r *acpRuntime) Start(ctx context.Context, prompt string, spec RunSpec) (*Run, error) {
	name := r.dialect.displayName()
	spec.SystemPrompt = withPluginSkills(spec.SystemPrompt, r.profile.PluginSkillPrompt)
	if spec.AssignSessionID != "" {
		return nil, fmt.Errorf("%s names its own sessions", name)
	}
	if len(spec.ComputerArgs) > 0 || len(spec.AgentArgs) > 0 {
		return nil, fmt.Errorf("%s accepts no custom launch arguments", name)
	}
	if spec.Dir == "" || !filepath.IsAbs(spec.Dir) {
		return nil, fmt.Errorf("%s requires an absolute working directory", name)
	}
	if spec.PrepareOnly {
		if spec.WarmMCP {
			return nil, fmt.Errorf("%s has no MCP prepare", name)
		}
		program, err := r.dialect.ResolveProgram(r.profile)
		if err != nil {
			return nil, err
		}
		return r.prestart(ctx, spec, program, r.dialect.residentKey(r.profile))
	}
	if strings.TrimSpace(prompt) == "" {
		return nil, fmt.Errorf("%s requires a non-empty prompt", name)
	}
	mcpConfig := mcpNamespace(spec.MCPServers)
	directServers, err := acpMCPServers(mcpConfig)
	if err != nil {
		return nil, err
	}
	mcpShape, targets, mcpEligible := residentMCPShape(mcpConfig)
	program, err := r.dialect.ResolveProgram(r.profile)
	if err != nil {
		return nil, err
	}
	key := r.dialect.residentKey(r.profile)
	fence := captureReleaseFence(r.profile)
	residents := r.dialect.Residents
	var epoch uint64
	if residents != nil {
		epoch = residents.currentEpoch()
	}
	launchArgs, hookEP, hookDir, cleanHome, storeRoot, err := r.dialect.PrepareLaunch(spec, r.profile)
	if err != nil {
		return nil, err
	}
	authFP := ""
	if r.dialect.AuthFingerprint != nil {
		authFP = r.dialect.AuthFingerprint(r.profile.Env)
	}
	wantShape := acpShapeFor(
		r.dialect.providerID(), program, launchArgs, r.profile, spec,
		authFP, hookDir, cleanHome, mcpShape, mcpEligible,
	)

	if key != "" && residents != nil && residents.enabled() {
		proc, adopted, takeErr := residents.take(key, acpMismatch(residents, r.dialect.DefaultModel, wantShape, spec), r.profile.Logger, spec.Readiness)
		if takeErr != nil {
			return nil, takeErr
		}
		if proc != nil {
			run, stale, reuseErr := r.reuse(ctx, proc, prompt, spec, mcpConfig, directServers, targets, mcpEligible, wantShape, fence, adopted)
			if reuseErr != nil || !stale {
				return run, reuseErr
			}
		}
	}

	if residents != nil {
		if err := residents.stopKey(key, r.profile.Logger, spec.Readiness); err != nil {
			return nil, err
		}
	}
	parkEligible := key != "" && mcpEligible && residents != nil && residents.enabled()
	var front *mcpFront
	servers := directServers
	if parkEligible && len(targets) > 0 {
		if front, err = newMCPFront(); err != nil {
			return nil, fmt.Errorf("%s MCP front could not start: %w", name, err)
		}
		if err = front.Bind(targets); err != nil {
			front.Close()
			return nil, err
		}
		rewritten, rewriteErr := front.Rewrite(mcpConfig)
		if rewriteErr != nil {
			front.Close()
			return nil, rewriteErr
		}
		if servers, err = acpMCPServers(rewritten); err != nil {
			front.Close()
			return nil, err
		}
	}
	var releaseTemp func() error
	if r.profile.RetainProcessTemp != nil {
		if releaseTemp, err = r.profile.RetainProcessTemp(); err != nil {
			front.Close()
			return nil, fmt.Errorf("%s process temp directory could not be retained: %w", name, err)
		}
	}
	runCtx, cancel := budgetContext(ctx, spec.Budget)
	proc, err := startACPProcess(profileInvocation(program, nil, r.profile.Env), launchArgs, spec.Dir, r.dialect.providerID(), name, r.profile.Logger, nil)
	if err != nil {
		cancel()
		front.Close()
		if releaseTemp != nil {
			_ = releaseTemp()
		}
		return nil, err
	}
	proc.res.bind(key, r.profile)
	if residents != nil {
		proc.res.bindEpoch(epoch)
	}
	proc.runtimeHome = cleanHome
	proc.front = front
	proc.hookEP = hookEP
	proc.storeRoot = storeRoot
	proc.releaseTemp = releaseTemp
	var parkShape *acpShape
	if parkEligible {
		parkShape = wantShape
	}
	turn := newACPTurn(runCtx, cancel, r.profile, spec, proc, r.dialect, false, false, fence, parkShape)
	if err := proc.bind(turn); err != nil {
		cancel()
		if residents != nil {
			residents.retire(proc)
		} else {
			proc.stop()
		}
		return nil, err
	}
	spec.Readiness.spawned()
	spec.Readiness.session(spec.ResumeID != "")
	go turn.drive(prompt, servers)
	return &Run{Events: turn.events, Outcome: turn.outcome, Steer: turn.steer}, nil
}

func (r *acpRuntime) prestart(ctx context.Context, spec RunSpec, program, key string) (*Run, error) {
	name := r.dialect.displayName()
	residents := r.dialect.Residents
	if key == "" || residents == nil || !residents.enabled() {
		return nil, fmt.Errorf("%w: %s residency is unavailable", ErrProviderPrepareNotEligible, name)
	}
	fence := captureReleaseFence(r.profile)
	epoch := residents.currentEpoch()
	launchArgs, hookEP, hookDir, cleanHome, storeRoot, err := r.dialect.PrepareLaunch(spec, r.profile)
	if err != nil {
		return nil, err
	}
	authFP := ""
	if r.dialect.AuthFingerprint != nil {
		authFP = r.dialect.AuthFingerprint(r.profile.Env)
	}
	wantShape := acpShapeFor(
		r.dialect.providerID(), program, launchArgs, r.profile, spec,
		authFP, hookDir, cleanHome, "", false,
	)

	live, fields := residents.peek(key, acpMismatch(residents, r.dialect.DefaultModel, wantShape, spec))
	if live && len(fields) == 0 {
		residents.touch(key)
		return acpSettledRun(Outcome{Status: statusCompleted, SessionID: spec.ResumeID}), nil
	}
	reason := "spawn"
	if live {
		reason = "incompatible"
	}
	stopped, err := residents.stopWhere(reason, func(proc *acpProcess) bool { return proc.res.key == key }, r.profile.Logger)
	for range stopped {
		spec.Readiness.recycled(reason, fields)
	}
	if err != nil {
		return nil, err
	}

	var releaseTemp func() error
	if r.profile.RetainProcessTemp != nil {
		if releaseTemp, err = r.profile.RetainProcessTemp(); err != nil {
			return nil, fmt.Errorf("%s process temp directory could not be retained: %w", name, err)
		}
	}
	proc, err := startACPProcess(profileInvocation(program, nil, r.profile.Env), launchArgs, spec.Dir, r.dialect.providerID(), name, r.profile.Logger, nil)
	if err != nil {
		if releaseTemp != nil {
			_ = releaseTemp()
		}
		return nil, err
	}
	proc.res.bind(key, r.profile)
	proc.res.bindEpoch(epoch)
	proc.runtimeHome = cleanHome
	proc.hookEP = hookEP
	proc.storeRoot = storeRoot
	proc.releaseTemp = releaseTemp
	spec.Readiness.spawned()

	caps, err := acpInitializeNamed(ctx, proc.conn, name)
	if err != nil {
		residents.retire(proc)
		return nil, fmt.Errorf("initialize %s pre-start: %w", name, err)
	}
	if !caps.supportsResidency() {
		residents.retire(proc)
		return nil, fmt.Errorf("%w: %s ACP server lacks session list or resume support", ErrProviderPrepareNotEligible, name)
	}
	if r.dialect.WarmPrestart != nil {
		if err := r.dialect.WarmPrestart(ctx, proc, r.profile.Env, spec.Dir); err != nil {
			residents.retire(proc)
			return nil, err
		}
	}
	proc.caps = caps
	proc.shape = wantShape
	if !residents.park(proc, fence, true, r.profile.Logger, spec.Readiness) {
		residents.retire(proc)
		return nil, fmt.Errorf("%s provider prepare could not park the process", name)
	}
	return acpSettledRun(Outcome{Status: statusCompleted, SessionID: spec.ResumeID, Parked: true}), nil
}

// reuse runs a turn on a taken resident process. stale reports that the
// process could not be reused and the caller should fall back to a cold spawn.
func (r *acpRuntime) reuse(
	ctx context.Context, proc *acpProcess, prompt string, spec RunSpec,
	mcpConfig json.RawMessage, directServers []any, targets map[string]string, mcpEligible bool,
	wantShape *acpShape, fence releaseFence, adopted bool,
) (run *Run, stale bool, err error) {
	name := r.dialect.displayName()
	residents := r.dialect.Residents
	retireStale := func() (*Run, bool, error) {
		residents.note(proc.res.loggerOr(r.profile.Logger), proc, "recycled", "stale", nil, false)
		spec.Readiness.recycled("stale", nil)
		if !residents.retire(proc) {
			return nil, false, errResidentRecycleUnconfirmed
		}
		return nil, true, nil
	}
	if !proc.alive() {
		return retireStale()
	}
	var servers []any
	var parkShape *acpShape
	if mcpEligible {
		parkShape = wantShape
	}
	if adopted {
		switch {
		case mcpEligible && len(targets) > 0:
			front, frontErr := newMCPFront()
			if frontErr != nil {
				residents.retire(proc)
				return nil, false, fmt.Errorf("%s MCP front could not start: %w", name, frontErr)
			}
			if bindErr := front.Bind(targets); bindErr != nil {
				front.Close()
				residents.retire(proc)
				return nil, false, bindErr
			}
			rewritten, rewriteErr := front.Rewrite(mcpConfig)
			if rewriteErr != nil {
				front.Close()
				residents.retire(proc)
				return nil, false, rewriteErr
			}
			servers, err = acpMCPServers(rewritten)
			if err != nil {
				front.Close()
				residents.retire(proc)
				return nil, false, err
			}
			proc.front = front
		case mcpEligible:
			servers = []any{}
		default:
			servers = directServers
			parkShape = nil
		}
	} else {
		if len(targets) > 0 {
			if proc.front == nil {
				return retireStale()
			}
			if err := proc.front.Bind(targets); err != nil {
				residents.retire(proc)
				return nil, false, err
			}
		}
		servers = nil
	}
	runCtx, cancel := budgetContext(ctx, spec.Budget)
	turn := newACPTurn(runCtx, cancel, r.profile, spec, proc, r.dialect, true, adopted, fence, parkShape)
	if err := proc.bind(turn); err != nil {
		cancel()
		if !adopted {
			proc.front.Unbind()
		}
		return retireStale()
	}
	go turn.drive(prompt, servers)
	return &Run{Events: turn.events, Outcome: turn.outcome, Steer: turn.steer}, false, nil
}

func newACPTurn(
	runCtx context.Context, cancel context.CancelFunc, profile Profile, spec RunSpec, proc *acpProcess,
	dialect *acpDialect, reused, adopted bool, fence releaseFence, parkShape *acpShape,
) *acpTurn {
	turnPrefix := "acp-turn-"
	if dialect != nil && dialect.TurnIDPrefix != "" {
		turnPrefix = dialect.TurnIDPrefix
	}
	var hookEP *AntigravityHookEndpoint
	if proc != nil {
		hookEP = proc.hookEP
	}
	return &acpTurn{
		profile: profile, spec: spec, proc: proc, dialect: dialect, runCtx: runCtx, cancel: cancel,
		reused: reused, adopted: adopted, fence: fence, parkShape: parkShape,
		turnID: turnPrefix + piRandomHex(12),
		hookEP: hookEP,
		events: make(chan Event, acpEventBuffer), outcome: make(chan Outcome, 1),
		wakeCh: make(chan struct{}, 1), done: make(chan struct{}),
		tools: map[string]BackgroundTool{}, phase: "running",
		requests: newModelRequestClock(GranularityDelta),
	}
}

type acpSteer struct {
	text    string
	done    chan error
	claimed bool
	once    sync.Once
}

func (s *acpSteer) resolve(err error) {
	s.once.Do(func() { s.done <- err })
}

type acpPromptResult struct {
	gen uint64
	raw json.RawMessage
	err error
}

// acpPromptQueue preserves wire-order prompt replies delivered on the ACP
// reader goroutine without blocking it.
type acpPromptQueue struct {
	mu    sync.Mutex
	items []acpPromptResult
	ready chan struct{}
}

func newACPPromptQueue() *acpPromptQueue {
	return &acpPromptQueue{ready: make(chan struct{}, 1)}
}

func (q *acpPromptQueue) push(res acpPromptResult) {
	q.mu.Lock()
	q.items = append(q.items, res)
	select {
	case q.ready <- struct{}{}:
	default:
	}
	q.mu.Unlock()
}

func (q *acpPromptQueue) pop() (acpPromptResult, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if len(q.items) == 0 {
		return acpPromptResult{}, false
	}
	res := q.items[0]
	q.items[0] = acpPromptResult{}
	q.items = q.items[1:]
	if len(q.items) == 0 {
		q.items = nil
	} else {
		select {
		case q.ready <- struct{}{}:
		default:
		}
	}
	return res, true
}

// acpTurn is the one prompt of an Operation.
type acpTurn struct {
	profile    Profile
	spec       RunSpec
	proc       *acpProcess
	dialect    *acpDialect
	runCtx     context.Context
	cancel     context.CancelFunc
	reused     bool
	adopted    bool
	compaction bool
	fence      releaseFence
	parkShape  *acpShape
	turnID     string
	hookEP     *AntigravityHookEndpoint

	events       chan Event
	outcome      chan Outcome
	wakeCh       chan struct{}
	done         chan struct{}
	emitMu       sync.RWMutex
	eventsClosed bool
	requests     *modelRequestClock

	mu sync.Mutex
	// prompting is set once session/prompt is sent; updates before it are
	// the history session/load replays and belong to earlier turns.
	prompting bool
	// replayedPrompts counts the user prompts session/load replayed.
	replayedPrompts int
	// background is set when the turn enters background wait so the process is
	// never parked with a background continuation in flight.
	background bool
	// sawActivity records whether the prompted turn observed any reasoning,
	// tool call, or plan. Antigravity surfaces some upstream refusals as a
	// plain agent_message_chunk followed by end_turn with no usage or activity.
	sawActivity           bool
	stopHookBlocked       bool
	phase                 string
	ended                 bool
	wokenByUser           bool
	steers                []*acpSteer
	unregisterHook        func()
	sessionID             string
	appDataDir            string
	transcriptOffset      int64
	transcriptSizeChecked int64
	turnLinked            bool
	preTokens             *int64
	textID                string
	output                strings.Builder
	tools                 map[string]BackgroundTool
	// Last progress per started call. Keep the IDs through the turn so a repeated
	// start cannot reopen a finished activity.
	publishedTools map[string]string
	// lastUpdate is when the prompted session last reported anything.
	lastUpdate time.Time
}

func (t *acpTurn) displayName() string {
	return t.dialect.displayName()
}

func (t *acpTurn) providerID() string {
	return t.dialect.providerID()
}

func (t *acpTurn) textPrefix() string {
	if t.dialect != nil && t.dialect.TextIDPrefix != "" {
		return t.dialect.TextIDPrefix
	}
	return "acp-text-"
}

func (t *acpTurn) callID(native string) string {
	prefix := "acp-call-"
	if t.dialect != nil && t.dialect.CallIDPrefix != "" {
		prefix = t.dialect.CallIDPrefix
	}
	sum := sha256.Sum256([]byte(native))
	return prefix + hex.EncodeToString(sum[:])
}

func (t *acpTurn) unregister() {
	t.mu.Lock()
	unreg := t.unregisterHook
	t.unregisterHook = nil
	t.mu.Unlock()
	if unreg != nil {
		unreg()
	}
}

func (t *acpTurn) triggerWake() {
	select {
	case t.wakeCh <- struct{}{}:
	default:
	}
}

func (t *acpTurn) takeSteersLocked() []*acpSteer {
	if len(t.steers) == 0 {
		return nil
	}
	steers := t.steers
	for _, s := range steers {
		s.claimed = true
	}
	t.steers = nil
	return steers
}

func (t *acpTurn) rejectSteersLocked() {
	name := t.displayName()
	for _, s := range t.steers {
		s.resolve(&SteerError{
			Effect:         "definitely_not_applied",
			Reason:         "no_active_turn",
			ExpectedTurnID: t.turnID,
			ActualTurnID:   "",
			Message:        name + " turn ended before applying the steered input",
		})
	}
	t.steers = nil
}

func (t *acpTurn) snapshotToolsLocked() []BackgroundTool {
	if len(t.tools) == 0 {
		return nil
	}
	tools := make([]BackgroundTool, 0, len(t.tools))
	for _, tool := range t.tools {
		tools = append(tools, tool)
	}
	sort.Slice(tools, func(i, j int) bool {
		if !tools[i].StartedAt.Equal(tools[j].StartedAt) {
			return tools[i].StartedAt.Before(tools[j].StartedAt)
		}
		return tools[i].CallID < tools[j].CallID
	})
	return tools
}

func (t *acpTurn) emit(event Event) {
	if t.compaction {
		return
	}
	t.emitMu.RLock()
	defer t.emitMu.RUnlock()
	if t.eventsClosed || t.runCtx.Err() != nil {
		return
	}
	select {
	case t.events <- event:
	case <-t.runCtx.Done():
	}
}

func (t *acpTurn) finish(outcome Outcome) {
	t.mu.Lock()
	t.ended = true
	t.rejectSteersLocked()
	t.mu.Unlock()
	t.unregister()
	close(t.done)
	t.cancel()
	t.emitMu.Lock()
	t.eventsClosed = true
	close(t.events)
	t.emitMu.Unlock()
	t.outcome <- outcome
	close(t.outcome)
}

func (t *acpTurn) steer(ctx context.Context, request SteerRequest) (SteerAck, error) {
	if err := ctx.Err(); err != nil {
		return SteerAck{}, err
	}
	name := t.displayName()
	t.mu.Lock()
	if t.ended || t.runCtx.Err() != nil || request.ExpectedTurnID != t.turnID {
		ended := t.ended
		actual := t.turnID
		if ended {
			actual = ""
		}
		t.mu.Unlock()
		reason := "no_active_turn"
		if !ended && request.ExpectedTurnID != actual {
			reason = "target_mismatch"
		}
		return SteerAck{}, &SteerError{
			Effect:         "definitely_not_applied",
			Reason:         reason,
			ExpectedTurnID: request.ExpectedTurnID,
			ActualTurnID:   actual,
			Message:        name + " has no matching active turn",
		}
	}
	if t.providerID() == "acp" && t.phase != "waiting_background" {
		actual := t.turnID
		t.mu.Unlock()
		return SteerAck{}, &SteerError{
			Effect:         "definitely_not_applied",
			Reason:         "rejected",
			ExpectedTurnID: request.ExpectedTurnID,
			ActualTurnID:   actual,
			Message:        name + " does not support mid-turn steering",
		}
	}
	steer := &acpSteer{text: request.Input, done: make(chan error, 1)}
	t.steers = append(t.steers, steer)
	wake := t.phase == "waiting_background"
	t.mu.Unlock()
	if fn := antigravityOnSteerQueued; fn != nil {
		fn()
	}
	if wake {
		t.triggerWake()
	}
	select {
	case err := <-steer.done:
		if err != nil {
			return SteerAck{}, err
		}
		return SteerAck{TurnID: t.turnID}, nil
	case <-t.done:
		select {
		case err := <-steer.done:
			if err != nil {
				return SteerAck{}, err
			}
			return SteerAck{TurnID: t.turnID}, nil
		default:
		}
		return SteerAck{}, &SteerError{
			Effect:         "definitely_not_applied",
			Reason:         "no_active_turn",
			ExpectedTurnID: request.ExpectedTurnID,
			ActualTurnID:   "",
			Message:        name + " turn ended before applying the steered input",
		}
	case <-ctx.Done():
		t.mu.Lock()
		withdrawn := false
		if !steer.claimed {
			if idx := slices.Index(t.steers, steer); idx >= 0 {
				t.steers = slices.Delete(t.steers, idx, idx+1)
				withdrawn = true
			}
		}
		t.mu.Unlock()
		if withdrawn {
			return SteerAck{}, &SteerError{
				Effect:         "definitely_not_applied",
				Reason:         "no_active_turn",
				ExpectedTurnID: request.ExpectedTurnID,
				ActualTurnID:   t.turnID,
				Message:        name + " steer request was cancelled before delivery",
			}
		}
		select {
		case err := <-steer.done:
			if err != nil {
				return SteerAck{}, err
			}
			return SteerAck{TurnID: t.turnID}, nil
		case <-t.done:
			select {
			case err := <-steer.done:
				if err != nil {
					return SteerAck{}, err
				}
				return SteerAck{TurnID: t.turnID}, nil
			default:
			}
			return SteerAck{}, &SteerError{
				Effect:         "uncertain",
				Reason:         "transport",
				ExpectedTurnID: request.ExpectedTurnID,
				ActualTurnID:   "",
				Message:        name + " steer delivery could not be confirmed",
			}
		}
	}
}

func (t *acpTurn) park(outcome Outcome) bool {
	residents := t.dialect.Residents
	p := t.proc
	t.mu.Lock()
	clean := !t.background && len(t.tools) == 0 && t.sessionID != ""
	t.mu.Unlock()
	if outcome.Status != statusCompleted || t.runCtx.Err() != nil || !clean ||
		residents == nil || p.shape == nil || !p.caps.supportsResidency() || !p.alive() ||
		!residents.enabled() {
		return false
	}
	p.mu.Lock()
	if t.runCtx.Err() != nil || p.res.isStopping() || p.turn != t {
		p.mu.Unlock()
		return false
	}
	p.turn = nil
	p.mu.Unlock()
	p.front.Unbind()
	if !residents.park(p, t.fence, false, t.profile.Logger, t.spec.Readiness) {
		return false
	}
	t.finish(outcome)
	return true
}

func (t *acpTurn) drive(prompt string, servers []any) {
	outcome := t.exchange(prompt, servers)
	if status := interruptedStatus(t.runCtx); status != "" && outcome.Status != statusCompleted {
		outcome.Status, outcome.FailureCode, outcome.Diagnostics = status, "", RuntimeFailureDiagnostics{}
		if outcome.Error == "" {
			outcome.Error = t.displayName() + " turn was " + status
		}
		if outcome.PublicDetail == "" {
			outcome.PublicDetail = outcome.Error
		}
	}
	t.mu.Lock()
	outcome.SessionID = t.sessionID
	t.mu.Unlock()
	if t.park(outcome) {
		return
	}
	t.proc.unbind(t)
	if outcome.Status != statusAborted && t.proc.caps.SessionClose && outcome.SessionID != "" && t.proc.alive() {
		closeCtx, closeCancel := context.WithTimeout(context.Background(), time.Second)
		_, _ = t.proc.conn.call(closeCtx, "session/close", map[string]any{"sessionId": outcome.SessionID})
		closeCancel()
	}
	exitedBeforeStop := !t.proc.alive()
	confirmed := t.proc.stop()
	outcome.ExitConfirmed = confirmed
	outcome.ExitUnconfirmed = !confirmed
	if residents := t.dialect.Residents; residents != nil {
		if confirmed {
			residents.forget(t.proc)
		} else {
			residents.hold(t.proc)
		}
	}
	if outcome.Status == statusFailed && exitedBeforeStop && t.proc.cmd != nil && t.proc.cmd.ProcessState != nil {
		mergeProcessExitDiagnostics(&outcome.Diagnostics, t.proc.cmd.ProcessState)
	}
	t.finish(outcome)
}

// exchange opens or updates the session, applies model and thinking options,
// and runs the prompt to its stop reason.
func (t *acpTurn) exchange(prompt string, servers []any) Outcome {
	started := time.Now()
	name := t.displayName()
	conn, spec := t.proc.conn, t.spec
	// Only a managed PreToolUse hook can resolve relative paths for agy.
	if t.hookEP != nil {
		if spec.SystemPrompt != "" {
			spec.SystemPrompt += "\n\n"
		}
		spec.SystemPrompt += antigravityWriteGuide
	}

	failed := func(code, message string) Outcome {
		return Outcome{Status: statusFailed, FailureCode: code, Error: message, PublicDetail: message, ElapsedMs: time.Since(started).Milliseconds()}
	}
	resumed := spec.ResumeID != ""
	startedEarly := resumed && spec.ExposeTurnStarted
	if startedEarly {
		t.started(spec.ResumeID, started)
	}

	var sessionID string
	if !t.reused || t.adopted {
		var caps acpCapabilities
		if !t.reused {
			var err error
			if caps, err = acpInitializeNamed(t.runCtx, conn, name); err != nil {
				if acpNeedsAuth(err) {
					return failed("authentication_required", name+" sign-in is required")
				}
				return failed("protocol_incompatible", name+" ACP handshake failed: "+err.Error())
			}
			t.proc.caps = caps
			if caps.supportsResidency() && t.parkShape != nil {
				t.proc.shape = t.parkShape
			}
		} else {
			caps = t.proc.caps
			spec.Readiness.session(resumed)
		}
		method := "session/new"
		if resumed {
			switch {
			case caps.SessionResume:
				method = "session/resume"
			case caps.LoadSession:
				method = "session/load"
			default:
				method = "session/load"
			}
		}
		params := map[string]any{"cwd": spec.Dir, "mcpServers": servers}
		if t.dialect != nil && t.dialect.PrepareSessionParams != nil {
			t.dialect.PrepareSessionParams(params, spec.SystemPrompt, false)
		}
		if resumed {
			params["sessionId"] = spec.ResumeID
		}
		raw, err := t.dialect.openCall(t.runCtx, conn, t.profile.Env, func() (json.RawMessage, error) {
			return conn.call(t.runCtx, method, params)
		})
		if acpNeedsAuth(err) {
			return failed("authentication_required", name+" sign-in is required")
		}
		refusal := ""
		var refused *acpError
		switch {
		case resumed && errors.As(err, &refused):
			refusal = name + " could not load session " + spec.ResumeID + ": " + err.Error()
		case err != nil:
			return failed("", name+" "+method+" failed: "+err.Error())
		case method == "session/load":
			t.mu.Lock()
			replayed := t.replayedPrompts
			t.mu.Unlock()
			if replayed == 0 {
				refusal = name + " has no stored session " + spec.ResumeID
			}
		}
		if refusal != "" {
			return t.resumeRefused(failed("session_not_found", refusal))
		}
		session := t.dialect.runtimeSession(raw)
		if session.SessionID == "" {
			if !resumed {
				return failed("", name+" "+method+" returned no session")
			}
			session.SessionID = spec.ResumeID
		}
		sessionID = session.SessionID
		if t.adopted {
			t.proc.shape = t.parkShape
		}
		defaultModel := session.currentModel()
		defaultEffort := acpConfigValue(session.ConfigOptions, "thought_level")
		t.mu.Lock()
		t.sessionID = sessionID
		t.mu.Unlock()
		t.proc.mu.Lock()
		t.proc.sessionID = sessionID
		t.proc.sessionConfig = session
		t.proc.systemPromptHash = acpPromptHash(spec.SystemPrompt)
		t.proc.defaultModel = defaultModel
		t.proc.defaultEffort = defaultEffort
		t.proc.appliedModel = defaultModel
		t.proc.appliedEffort = defaultEffort
		t.proc.explicitModelSet = false
		t.proc.explicitEffortSet = false
		t.proc.mu.Unlock()

		appliedEffort := defaultEffort
		if !t.dialect.isDefaultModel(spec.Model) && spec.Model != defaultModel {
			options, err := t.configure(sessionID, "model", spec.Model)
			if err != nil {
				return failed(acpOptionFailure(err), name+" model "+spec.Model+" could not be selected: "+err.Error())
			}
			appliedEffort = acpConfigValue(options, "thought_level")
			t.proc.mu.Lock()
			t.proc.appliedModel = spec.Model
			t.proc.explicitModelSet = true
			t.proc.appliedEffort = appliedEffort
			t.proc.mu.Unlock()
		}
		if spec.Effort != "" && spec.Effort != appliedEffort {
			if _, err := t.configure(sessionID, "thought_level", spec.Effort); err != nil {
				return failed(acpOptionFailure(err), name+" thinking level "+spec.Effort+" could not be selected: "+err.Error())
			}
			t.proc.mu.Lock()
			t.proc.appliedEffort = spec.Effort
			t.proc.explicitEffortSet = true
			t.proc.mu.Unlock()
		}
	} else {
		t.proc.mu.Lock()
		sessionID = t.proc.sessionID
		currentPromptHash := t.proc.systemPromptHash
		defaultModel := t.proc.defaultModel
		defaultEffort := t.proc.defaultEffort
		appliedModel := t.proc.appliedModel
		appliedEffort := t.proc.appliedEffort
		explicitModelSet := t.proc.explicitModelSet
		explicitEffortSet := t.proc.explicitEffortSet
		t.proc.mu.Unlock()

		wantPromptHash := acpPromptHash(spec.SystemPrompt)
		if wantPromptHash != currentPromptHash && t.dialect != nil && t.dialect.PrepareSessionParams != nil {
			params := map[string]any{
				"sessionId":  sessionID,
				"cwd":        spec.Dir,
				"mcpServers": []any{},
			}
			t.dialect.PrepareSessionParams(params, spec.SystemPrompt, true)
			raw, err := t.dialect.openCall(t.runCtx, conn, t.profile.Env, func() (json.RawMessage, error) {
				return conn.call(t.runCtx, "session/resume", params)
			})
			if acpNeedsAuth(err) {
				return failed("authentication_required", name+" sign-in is required")
			}
			var refused *acpError
			if errors.As(err, &refused) {
				return t.resumeRefused(failed("session_not_found", name+" could not resume session "+sessionID+": "+err.Error()))
			}
			if err != nil {
				return failed("", name+" session/resume failed: "+err.Error())
			}
			session := t.dialect.runtimeSession(raw)
			if len(session.ConfigOptions) > 0 || session.Models != nil {
				appliedModel = session.currentModel()
				appliedEffort = acpConfigValue(session.ConfigOptions, "thought_level")
				t.proc.mu.Lock()
				t.proc.sessionConfig = session
				t.proc.mu.Unlock()
			}
			t.proc.mu.Lock()
			t.proc.systemPromptHash = wantPromptHash
			t.proc.appliedModel = appliedModel
			t.proc.appliedEffort = appliedEffort
			t.proc.mu.Unlock()
		}
		t.mu.Lock()
		t.sessionID = sessionID
		t.mu.Unlock()

		modelRequested := !t.dialect.isDefaultModel(spec.Model)
		targetModel := ""
		if modelRequested {
			targetModel = spec.Model
		} else if explicitModelSet {
			targetModel = defaultModel
		}
		modelChanged := false
		if targetModel != "" && targetModel != appliedModel {
			options, err := t.configure(sessionID, "model", targetModel)
			if err != nil {
				return failed(acpOptionFailure(err), name+" model "+targetModel+" could not be selected: "+err.Error())
			}
			appliedModel = targetModel
			explicitModelSet = modelRequested
			modelChanged = true
			appliedEffort = acpConfigValue(options, "thought_level")
			t.proc.mu.Lock()
			t.proc.appliedModel = appliedModel
			t.proc.appliedEffort = appliedEffort
			t.proc.explicitModelSet = explicitModelSet
			t.proc.mu.Unlock()
		} else if !modelRequested && explicitModelSet {
			t.proc.mu.Lock()
			t.proc.explicitModelSet = false
			t.proc.mu.Unlock()
		}

		effortRequested := spec.Effort != ""
		targetEffort := ""
		if effortRequested {
			targetEffort = spec.Effort
		} else if explicitEffortSet {
			targetEffort = defaultEffort
		}
		if targetEffort != "" && (targetEffort != appliedEffort || modelChanged) {
			if _, err := t.configure(sessionID, "thought_level", targetEffort); err != nil {
				return failed(acpOptionFailure(err), name+" thinking level "+targetEffort+" could not be selected: "+err.Error())
			}
			t.proc.mu.Lock()
			t.proc.appliedEffort = targetEffort
			t.proc.explicitEffortSet = effortRequested
			t.proc.mu.Unlock()
		} else if !effortRequested && explicitEffortSet {
			t.proc.mu.Lock()
			t.proc.explicitEffortSet = false
			t.proc.mu.Unlock()
		}
	}

	if t.hookEP != nil {
		unreg := t.hookEP.Register(sessionID, t.proc.hookID, t.onHook)
		t.mu.Lock()
		t.unregisterHook = unreg
		t.mu.Unlock()
	}
	defer t.unregister()

	if t.dialect != nil && t.dialect.FormatPrompt != nil {
		prompt = t.dialect.FormatPrompt(prompt, spec, resumed || (t.reused && !t.adopted))
	}

	t.mu.Lock()
	t.prompting = true
	t.mu.Unlock()
	dispatched := time.Now()
	if !startedEarly {
		t.started(sessionID, dispatched)
	}
	modelName := spec.Model
	if modelName == "" {
		if t.dialect != nil && t.dialect.DefaultModel != "" {
			modelName = t.dialect.DefaultModel
		} else {
			t.proc.mu.Lock()
			modelName = t.proc.appliedModel
			t.proc.mu.Unlock()
			if modelName == "" {
				modelName = "acp"
			}
		}
	}
	totalUsage := map[string]TokenCount{}
	lastUsage := map[string]TokenCount{}
	hasUsage := false
	hasNonzeroUsage := false
	var countCompactions func() *int64
	if t.dialect != nil && t.dialect.BeginCompactionWatch != nil {
		countCompactions = t.dialect.BeginCompactionWatch(t, sessionID)
	}
	promptFailed := func(code, message string, diagnostics RuntimeFailureDiagnostics) Outcome {
		t.recordTurnLink(true)
		outcome := failed(code, message)
		outcome.Diagnostics = diagnostics
		if countCompactions != nil {
			outcome.CompactionCount = countCompactions()
		}
		if hasUsage {
			outcome.Usage = totalUsage
			outcome.LastUsage = lastUsage
		}
		return outcome
	}
	promptErrOutcome := func(err error) Outcome {
		if errors.Is(err, errACPClosed) {
			return promptFailed("", name+" exited before the turn finished", RuntimeFailureDiagnostics{})
		}
		code, diag := acpErrorFailure(err)
		return promptFailed(code, name+" session/prompt failed: "+err.Error(), diag)
	}
	queue := newACPPromptQueue()
	var releases []func()
	defer func() {
		for _, release := range releases {
			release()
		}
	}()
	var activeGen uint64 = 1
	release, err := t.launchPrompt(sessionID, prompt, activeGen, queue)
	if err != nil {
		return promptErrOutcome(err)
	}
	releases = append(releases, release)

	var stopReason string
	for {
		res, ok := queue.pop()
		if !ok {
			select {
			case <-queue.ready:
				continue
			case <-t.wakeCh:
				_, wakeRelease, wakeErr := t.sendWakePrompt(sessionID, &activeGen, queue)
				if wakeRelease != nil {
					releases = append(releases, wakeRelease)
				}
				if wakeErr != nil {
					return promptErrOutcome(wakeErr)
				}
				continue
			case <-t.runCtx.Done():
				_, _ = t.cancelPrompt(sessionID)
				return promptFailed("", name+" session/prompt failed: "+t.runCtx.Err().Error(), RuntimeFailureDiagnostics{})
			case <-t.proc.conn.closed:
				res, ok = queue.pop()
				if !ok {
					return promptFailed("", name+" exited before the turn finished", RuntimeFailureDiagnostics{})
				}
			}
		}
		if res.err != nil {
			if res.gen < activeGen {
				continue
			}
			if t.runCtx.Err() != nil {
				_, _ = t.cancelPrompt(sessionID)
			}
			return promptErrOutcome(res.err)
		}
		reason, gotUsage, nonzeroUsage := t.recordPromptUsage(modelName, res.raw, totalUsage, lastUsage)
		if gotUsage {
			hasUsage = true
		}
		if nonzeroUsage {
			hasNonzeroUsage = true
		}
		if res.gen < activeGen {
			continue
		}
		stopReason = reason
		if stopReason != "end_turn" {
			break
		}
		sentWakePrompt := false
		for !sentWakePrompt {
			t.mu.Lock()
			openTools := t.snapshotToolsLocked()
			hasSteers := len(t.steers) > 0
			wasWaiting := t.phase == "waiting_background"
			if len(openTools) == 0 {
				if wasWaiting {
					t.phase = "running"
				}
				t.mu.Unlock()
				if wasWaiting {
					t.emit(Event{Kind: EventBackgroundResumed, ObservedAt: time.Now(), BackgroundTrigger: "background_continuation"})
				}
				break
			}
			if hasSteers {
				t.mu.Unlock()
				sent, wakeRelease, wakeErr := t.sendWakePrompt(sessionID, &activeGen, queue)
				if wakeRelease != nil {
					releases = append(releases, wakeRelease)
				}
				if wakeErr != nil {
					return promptErrOutcome(wakeErr)
				}
				if sent {
					sentWakePrompt = true
					break
				}
				continue
			}
			emitWaiting := !wasWaiting
			t.phase = "waiting_background"
			t.background = true
			// The continuation's text is a new message.
			t.textID = ""
			t.mu.Unlock()
			if emitWaiting {
				t.emit(Event{Kind: EventBackgroundWaiting, ObservedAt: time.Now(), BackgroundTools: openTools})
			}
			bgErr := t.awaitBackgroundOrWake()
			if errors.Is(bgErr, errACPWake) {
				sent, wakeRelease, wakeErr := t.sendWakePrompt(sessionID, &activeGen, queue)
				if wakeRelease != nil {
					releases = append(releases, wakeRelease)
				}
				if wakeErr != nil {
					return promptErrOutcome(wakeErr)
				}
				if sent {
					sentWakePrompt = true
					break
				}
				continue
			}
			if errors.Is(bgErr, errACPClosed) {
				return promptFailed("", name+" exited before the turn finished", RuntimeFailureDiagnostics{})
			}
			if bgErr != nil {
				_, _ = t.cancelPrompt(sessionID)
				stopReason = "cancelled"
				break
			}
			t.mu.Lock()
			stillWaiting := t.phase == "waiting_background"
			if stillWaiting {
				t.phase = "running"
			}
			t.mu.Unlock()
			if stillWaiting {
				t.emit(Event{Kind: EventBackgroundResumed, ObservedAt: time.Now(), BackgroundTrigger: "background_continuation"})
			}
			break
		}
		if !sentWakePrompt {
			if t.hookEP == nil && t.spec.StopHook != nil && !t.compaction && t.runCtx.Err() == nil {
				t.mu.Lock()
				stopActive := t.stopHookBlocked
				t.mu.Unlock()
				decision := t.spec.StopHook(t.runCtx, StopHookRequest{
					Runtime:        t.providerID(),
					StopHookActive: stopActive,
				})
				if decision.Action == "block" {
					if reason := strings.TrimSpace(decision.Reason); reason != "" {
						t.mu.Lock()
						t.stopHookBlocked = true
						t.textID = ""
						t.mu.Unlock()
						activeGen++
						release, err := t.launchPrompt(sessionID, reason, activeGen, queue)
						if err != nil {
							return promptErrOutcome(err)
						}
						releases = append(releases, release)
						continue
					}
				}
			}
			break
		}
	}
	t.recordTurnLink(true)
	outcome := Outcome{ElapsedMs: time.Since(started).Milliseconds()}
	if countCompactions != nil {
		outcome.CompactionCount = countCompactions()
	}
	t.mu.Lock()
	outcome.Output = t.output.String()
	sawActivity := t.sawActivity
	t.mu.Unlock()
	if hasUsage {
		outcome.Usage = totalUsage
		outcome.LastUsage = lastUsage
	}
	switch stopReason {
	case "end_turn":
		if t.dialect != nil && t.dialect.RequireActivityOrUsage && !hasNonzeroUsage && !sawActivity {
			outcome.Status = statusFailed
			outcome.Error = strings.TrimSpace(outcome.Output)
			if outcome.Error == "" {
				outcome.Error = name + " ended the turn without a model response"
			}
			outcome.PublicDetail = outcome.Error
			outcome.Output = ""
		} else {
			outcome.Status = statusCompleted
		}
	case "cancelled":
		outcome.Status, outcome.Error = statusAborted, name+" turn was cancelled"
	default:
		outcome.Status, outcome.Error = statusFailed, name+" stopped the turn: "+stopReason
		outcome.PublicDetail = outcome.Error
	}
	return outcome
}

func (t *acpTurn) launchPrompt(sessionID, text string, gen uint64, queue *acpPromptQueue) (func(), error) {
	release, err := t.proc.conn.sendRequestCallback("session/prompt", map[string]any{
		"sessionId": sessionID,
		"prompt":    []any{map[string]any{"type": "text", "text": text}},
	}, func(frame acpFrame) {
		var rpcErr error
		if frame.Error != nil {
			rpcErr = frame.Error
		}
		queue.push(acpPromptResult{gen: gen, raw: frame.Result, err: rpcErr})
	})
	if err != nil {
		return nil, err
	}
	t.requests.begin("", time.Now())
	return release, nil
}

func (t *acpTurn) sendWakePrompt(sessionID string, activeGen *uint64, queue *acpPromptQueue) (bool, func(), error) {
	if fn := antigravityBeforeWakePrompt; fn != nil {
		fn()
	}
	t.mu.Lock()
	steers := t.takeSteersLocked()
	if len(steers) == 0 {
		t.mu.Unlock()
		return false, nil, nil
	}
	wasWaiting := t.phase == "waiting_background"
	t.phase = "running"
	t.wokenByUser = true
	t.textID = ""
	t.mu.Unlock()
	if wasWaiting {
		t.emit(Event{
			Kind:              EventBackgroundResumed,
			ObservedAt:        time.Now(),
			BackgroundTrigger: "user_input",
		})
	}
	parts := make([]string, 0, len(steers))
	for _, s := range steers {
		parts = append(parts, s.text)
	}
	*activeGen++
	release, err := t.launchPrompt(sessionID, strings.Join(parts, "\n\n"), *activeGen, queue)
	if err != nil {
		name := t.displayName()
		for _, s := range steers {
			s.resolve(&SteerError{
				Effect:         "definitely_not_applied",
				Reason:         "transport",
				ExpectedTurnID: t.turnID,
				ActualTurnID:   t.turnID,
				Message:        name + " prompt wake could not be sent: " + err.Error(),
			})
		}
		return false, nil, err
	}
	for _, s := range steers {
		s.resolve(nil)
	}
	return true, release, nil
}

func (t *acpTurn) recordPromptUsage(model string, raw json.RawMessage, total, last map[string]TokenCount) (string, bool, bool) {
	var result struct {
		StopReason string     `json:"stopReason"`
		Usage      *acpTokens `json:"usage"`
	}
	_ = json.Unmarshal(raw, &result)
	if result.Usage == nil {
		return result.StopReason, false, false
	}
	count := result.Usage.count()
	prev := total[model]
	total[model] = TokenCount{
		Input:      prev.Input + count.Input,
		Output:     prev.Output + count.Output,
		CacheRead:  prev.CacheRead + count.CacheRead,
		CacheWrite: prev.CacheWrite + count.CacheWrite,
		Reasoning:  prev.Reasoning + count.Reasoning,
	}
	last[model] = count
	now := time.Now()
	response := t.requests.respond(ModelResponse{Model: model, Usage: count}, now)
	t.emit(Event{Kind: EventModelResponse, ObservedAt: now, Response: &response})
	return result.StopReason, true, result.Usage.nonzero()
}

// awaitBackgroundOrWake holds a turn that ended while a tool call still runs,
// waiting until all open tools finish and the session goes quiet, or until
// new user input wakes the turn via wakeCh.
func (t *acpTurn) awaitBackgroundOrWake() error {
	t.mu.Lock()
	open := len(t.tools) > 0
	t.mu.Unlock()
	if !open {
		return nil
	}
	if t.profile.Logger != nil {
		t.profile.Logger.Info("runtime.turn.background_wait", "provider", t.providerID())
	}
	limit := time.NewTimer(antigravityBackgroundLimit)
	defer limit.Stop()
	tick := time.NewTicker(antigravityQuietWindow / 30)
	defer tick.Stop()
	for {
		select {
		case <-t.wakeCh:
			return errACPWake
		case <-t.runCtx.Done():
			return t.runCtx.Err()
		case <-t.proc.conn.closed:
			return errACPClosed
		case <-limit.C:
			if t.profile.Logger != nil {
				t.profile.Logger.Warn("runtime.turn.background_limit", "provider", t.providerID())
			}
			return nil
		case <-tick.C:
		}
		t.mu.Lock()
		settled := len(t.tools) == 0 && time.Since(t.lastUpdate) >= antigravityQuietWindow
		t.mu.Unlock()
		if settled {
			return nil
		}
	}
}

func (t *acpTurn) cancelPrompt(sessionID string) (json.RawMessage, error) {
	_ = t.proc.conn.notify("session/cancel", map[string]any{"sessionId": sessionID})
	return nil, t.runCtx.Err()
}

func (t *acpTurn) configure(sessionID, option, value string) ([]acpConfigOption, error) {
	t.proc.mu.Lock()
	session := t.proc.sessionConfig
	t.proc.mu.Unlock()
	knownOptions := session.ConfigOptions
	if option == "model" && session.Models != nil && acpModelConfigOption(session) == nil {
		_, err := t.proc.conn.call(t.runCtx, "session/set_model", map[string]string{"sessionId": sessionID, "modelId": value})
		return knownOptions, err
	}
	configID, wireValue := acpResolveConfigMutation(knownOptions, option, value)
	if option == "model" && wireValue == "" {
		return nil, errors.New("model route unavailable or ambiguous")
	}
	raw, err := t.proc.conn.call(t.runCtx, "session/set_config_option", map[string]any{
		"sessionId": sessionID,
		"configId":  configID,
		"value":     wireValue,
	})
	if err != nil {
		return nil, err
	}
	var result struct {
		ConfigOptions []acpConfigOption `json:"configOptions"`
	}
	_ = json.Unmarshal(raw, &result)
	if len(result.ConfigOptions) > 0 {
		t.proc.mu.Lock()
		t.proc.sessionConfig.ConfigOptions = result.ConfigOptions
		t.proc.mu.Unlock()
	}
	return result.ConfigOptions, nil
}

type acpTokens struct {
	InputTokens       int64 `json:"inputTokens"`
	OutputTokens      int64 `json:"outputTokens"`
	ThoughtTokens     int64 `json:"thoughtTokens"`
	CachedReadTokens  int64 `json:"cachedReadTokens"`
	CachedWriteTokens int64 `json:"cachedWriteTokens"`
}

func (u acpTokens) nonzero() bool {
	return u.InputTokens > 0 || u.OutputTokens > 0 || u.ThoughtTokens > 0 || u.CachedReadTokens > 0 || u.CachedWriteTokens > 0
}

// count maps ACP usage onto TokenCount. ACP inputTokens excludes
// cachedReadTokens and cachedWriteTokens, while thoughtTokens are reported
// separately from outputTokens and merged into Output.
func (u acpTokens) count() TokenCount {
	return TokenCount{
		Input:      max(u.InputTokens, 0),
		Output:     max(u.OutputTokens, 0) + max(u.ThoughtTokens, 0),
		CacheRead:  max(u.CachedReadTokens, 0),
		CacheWrite: max(u.CachedWriteTokens, 0),
		Reasoning:  max(u.ThoughtTokens, 0),
	}
}

// handle runs on the ACP reader for every notification and agent request.
func (t *acpTurn) handle(frame acpFrame) {
	switch frame.Method {
	case "session/update":
		t.update(frame.Params, time.Now())
	case "session/request_permission":
		go t.permission(frame)
	default:
		if len(frame.ID) > 0 {
			_ = t.proc.conn.respondError(frame.ID, -32601, "method not supported by Linger")
		}
	}
}

type acpUpdate struct {
	Locations []struct {
		Path string `json:"path"`
	} `json:"locations,omitempty"`
	SessionUpdate string            `json:"sessionUpdate"`
	Content       json.RawMessage   `json:"content"`
	Name          string            `json:"name"`
	MessageID     string            `json:"messageId"`
	ToolCallID    string            `json:"toolCallId"`
	Title         string            `json:"title"`
	Kind          string            `json:"kind"`
	Status        string            `json:"status"`
	RawInput      json.RawMessage   `json:"rawInput"`
	RawOutput     json.RawMessage   `json:"rawOutput"`
	Used          *int64            `json:"used,omitempty"`
	ConfigOptions []acpConfigOption `json:"configOptions,omitempty"`
	Entries       []struct {
		Content string `json:"content"`
		Status  string `json:"status"`
	} `json:"entries"`
}

// started reports the turn-started status carrying the session ID.
func (t *acpTurn) started(sessionID string, at time.Time) {
	if !t.spec.ExposeTurnStarted {
		return
	}
	reused := t.reused
	t.emit(Event{Kind: EventStatus, Status: "running", TurnID: t.turnID, SessionID: sessionID, ProcessReused: &reused, SentAt: at})
}

func (t *acpTurn) resumeRefused(outcome Outcome) Outcome {
	outcome.ResumeRefused = true
	return outcome
}

func (t *acpTurn) update(params json.RawMessage, observed time.Time) {
	var envelope struct {
		SessionID string    `json:"sessionId"`
		Update    acpUpdate `json:"update"`
	}
	if json.Unmarshal(params, &envelope) != nil {
		return
	}
	update := envelope.Update
	if update.SessionUpdate == "config_option_update" && len(update.ConfigOptions) > 0 && t.proc != nil {
		t.proc.mu.Lock()
		t.proc.sessionConfig.ConfigOptions = update.ConfigOptions
		t.proc.mu.Unlock()
	}
	t.mu.Lock()
	if envelope.SessionID != "" && t.sessionID != "" && envelope.SessionID != t.sessionID {
		t.mu.Unlock()
		return
	}
	prompting := t.prompting
	if !prompting && update.SessionUpdate == "user_message_chunk" {
		t.replayedPrompts++
	}
	resumedFromWait := false
	if prompting {
		t.lastUpdate = observed
		switch update.SessionUpdate {
		case "agent_message_chunk", "agent_thought_chunk", "tool_call", "plan":
			if t.phase == "waiting_background" {
				t.phase = "running"
				resumedFromWait = true
			}
		}
	}
	t.mu.Unlock()
	if !prompting {
		return
	}
	t.recordTurnLink(false)
	if resumedFromWait {
		t.emit(Event{Kind: EventBackgroundResumed, ObservedAt: observed, BackgroundTrigger: "background_continuation"})
	}
	switch update.SessionUpdate {
	case "agent_message_chunk":
		text := acpContentText(update.Content, "user")
		if text == "" {
			return
		}
		t.requests.item("", observed)
		t.mu.Lock()
		if t.textID == "" {
			t.textID = t.textPrefix() + piRandomHex(12)
			t.output.Reset()
		}
		id := t.textID
		t.output.WriteString(text)
		t.mu.Unlock()
		t.emit(Event{Kind: EventText, ObservedAt: observed, ID: id, ModelMessageID: update.MessageID, Body: text, StreamingText: true})
	case "agent_thought_chunk":
		if text := acpContentText(update.Content, ""); text != "" {
			t.mu.Lock()
			t.sawActivity = true
			t.mu.Unlock()
			t.requests.item("", observed)
			t.emit(Event{Kind: EventReasoning, ObservedAt: observed, ModelMessageID: update.MessageID, Body: text})
		}
	case "tool_call":
		toolName := acpToolName(update)
		callID := t.callID(update.ToolCallID)
		parsedInput := acpInput(update.RawInput)
		t.mu.Lock()
		if _, published := t.publishedTools[update.ToolCallID]; published {
			t.mu.Unlock()
			return
		}
		if t.publishedTools == nil {
			t.publishedTools = make(map[string]string)
		}
		t.publishedTools[update.ToolCallID] = ""
		t.sawActivity = true
		t.textID = ""
		t.tools[update.ToolCallID] = BackgroundTool{CallID: callID, ToolName: toolName, StartedAt: observed}
		t.mu.Unlock()
		t.emit(Event{
			Kind: EventToolCall, ObservedAt: observed, ToolName: toolName, InvocationID: callID,
			Input: parsedInput, ActivityKind: acpActivity(toolName, update.Kind, parsedInput),
		})
		t.toolResult(update, observed)
	case "tool_call_update":
		if _, terminal := acpTerminalStatus(update.Status); terminal {
			t.toolResult(update, observed)
		} else {
			t.toolProgress(update, observed)
		}
	case "usage_update":
		if t.compaction && update.Used != nil && *update.Used > 0 {
			used := *update.Used
			t.mu.Lock()
			if t.preTokens == nil {
				t.preTokens = &used
			}
			t.mu.Unlock()
		}
	case "plan":
		t.mu.Lock()
		t.sawActivity = true
		t.mu.Unlock()
		steps := make([]any, 0, len(update.Entries))
		for _, entry := range update.Entries {
			if entry.Content == "" {
				continue
			}
			status := entry.Status
			if status != "in_progress" && status != "completed" {
				status = "pending"
			}
			steps = append(steps, map[string]any{"content": entry.Content, "status": status})
		}
		t.emit(Event{Kind: EventPlan, Input: map[string]any{"steps": steps}})
	}
}

func (t *acpTurn) toolProgress(update acpUpdate, observed time.Time) {
	detail := strings.TrimSpace(update.Title)
	if detail == "" {
		detail = strings.TrimSpace(acpToolOutput(update.Content))
	}
	if detail == "" {
		return
	}
	detail = redact.Text(detail)
	const maxDetailRunes = 200
	if utf8.RuneCountInString(detail) > maxDetailRunes {
		detail = strings.TrimSpace(string([]rune(detail)[:maxDetailRunes]))
	}

	t.mu.Lock()
	tool, open := t.tools[update.ToolCallID]
	if !open || detail == t.publishedTools[update.ToolCallID] {
		t.mu.Unlock()
		return
	}
	t.publishedTools[update.ToolCallID] = detail
	t.mu.Unlock()
	t.emit(Event{Kind: EventToolProgress, ObservedAt: observed, InvocationID: tool.CallID, Body: detail})
}

// toolResult emits a tool call's result once, when it reaches a terminal
// status.
func (t *acpTurn) toolResult(update acpUpdate, observed time.Time) {
	if _, terminal := acpTerminalStatus(update.Status); !terminal {
		return
	}
	status := acpToolStatus(update)
	t.mu.Lock()
	_, open := t.tools[update.ToolCallID]
	if open {
		delete(t.tools, update.ToolCallID)
		t.publishedTools[update.ToolCallID] = ""
	}
	t.mu.Unlock()
	if !open {
		return
	}
	t.requests.ready("", observed)
	output := acpToolOutput(update.Content)
	if output == "" && len(update.RawOutput) > 0 && string(update.RawOutput) != "null" {
		output = piText(update.RawOutput)
	}
	t.emit(Event{Kind: EventToolOutput, ObservedAt: observed, Status: status, InvocationID: t.callID(update.ToolCallID), Output: output})
}

// acpInput normalizes Antigravity's PascalCase tool parameters into the
// canonical lowercase keys shared across runtimes while preserving the original
// fields.
func acpInput(raw json.RawMessage) map[string]any {
	var input map[string]any
	if json.Unmarshal(raw, &input) != nil {
		return nil
	}
	for _, alias := range []struct {
		from string
		to   string
	}{
		{"CommandLine", "command"},
		{"AbsolutePath", "file_path"},
		{"TargetFile", "file_path"},
		{"Path", "path"},
		{"DirectoryPath", "path"},
		{"SearchPath", "path"},
		{"SearchDirectory", "path"},
		{"Query", "query"},
		{"Pattern", "pattern"},
		{"Url", "url"},
	} {
		value, ok := input[alias.from].(string)
		if !ok || value == "" {
			continue
		}
		if _, named := input[alias.to]; !named {
			input[alias.to] = value
		}
	}
	return input
}

// acpTerminalStatus recognizes every ACP tool-call terminal status and
// normalizes cancellation spellings to "cancelled".
func acpTerminalStatus(status string) (string, bool) {
	switch status {
	case "completed", "failed", "declined":
		return status, true
	case "cancelled", "canceled":
		return "cancelled", true
	default:
		return "", false
	}
}

// acpToolStatus is a tool call's terminal status. run_command reports
// a command that exits non-zero as completed, with its exit code in the raw
// output.
func acpToolStatus(update acpUpdate) string {
	status, ok := acpTerminalStatus(update.Status)
	if !ok {
		status = update.Status
	}
	var output struct {
		ExitCode *int `json:"exit_code"`
	}
	if status == "completed" && json.Unmarshal(update.RawOutput, &output) == nil && output.ExitCode != nil && *output.ExitCode != 0 {
		return "failed"
	}
	return status
}

func (t *acpTurn) permission(frame acpFrame) {
	var request struct {
		ToolCall acpUpdate `json:"toolCall"`
		Options  []struct {
			OptionID string `json:"optionId"`
			Kind     string `json:"kind"`
		} `json:"options"`
	}
	if json.Unmarshal(frame.Params, &request) != nil {
		_ = t.proc.conn.respondError(frame.ID, -32602, "invalid permission request")
		return
	}
	allow := !t.compaction && (t.dialect == nil || t.dialect.CheckTool == nil || t.dialect.CheckTool(t, request.ToolCall))
	if allow {
		if reviewer := t.spec.PermissionReviewer; reviewer != nil {
			allow = reviewer.Review(t.runCtx, acpReview(t.providerID(), request.ToolCall, t.spec.Dir)).Decision == permission.Allow
		}
	}
	wanted := []string{"reject_once", "reject_always"}
	if allow {
		wanted = []string{"allow_once", "allow_always"}
	}
	for _, kind := range wanted {
		for _, option := range request.Options {
			if option.Kind == kind {
				_ = t.proc.conn.respond(frame.ID, map[string]any{"outcome": map[string]any{"outcome": "selected", "optionId": option.OptionID}})
				return
			}
		}
	}
	_ = t.proc.conn.respond(frame.ID, map[string]any{"outcome": map[string]any{"outcome": "cancelled"}})
}

func acpReview(runtime string, call acpUpdate, workspace string) permission.Request {
	input := acpInput(call.RawInput)
	_, hasCmd := input["command"].(string)
	isCommand := call.Kind == "execute" || (call.Kind == "other" && hasCmd)
	return toolReview(runtime, acpToolName(call), isCommand, input, workspace)
}

// toolReview builds the permission review of one call of a Runtime that hands
// the Daemon its tool calls. A command call is reviewed as a shell command,
// from its input's "command", so the shared shell rules apply.
func toolReview(runtime, tool string, isCommand bool, input map[string]any, workspace string) permission.Request {
	if input == nil {
		input = map[string]any{}
	}
	encoded, _ := json.Marshal(input)
	command := ""
	if isCommand {
		command, _ = input["command"].(string)
		if tool == "powershell" {
			tool = "PowerShell"
		} else {
			tool = "Bash"
		}
	}
	request := permission.Request{Action: permission.Action{
		Runtime: runtime, Surface: permission.Surface(tool, command), Tool: tool,
		Command: command, Input: string(encoded),
	}}
	if isCommand {
		request.Evidence = permission.ScriptEvidence(command, workspace)
	}
	return request
}

// acpToolName is the tool's own name, such as run_command, falling back
// to the ACP kind rather than update.Title, which can contain unredacted raw
// command lines or sensitive arguments.
func acpToolName(update acpUpdate) string {
	if update.Name != "" {
		return update.Name
	}
	if update.Kind != "" {
		return update.Kind
	}
	return "tool"
}

// antigravityToolActivities classifies known Antigravity built-in tools when
// ACP omits or generalizes the kind field.
var antigravityToolActivities = map[string]string{
	"view_file":         ActivityRead,
	"view_file_outline": ActivityRead,
	"view_code_item":    ActivityRead,
	"read_file":         ActivityRead,
	"grep_search":       ActivitySearch,
	"find_by_name":      ActivitySearch,
	"list_dir":          ActivitySearch,
	"search_web":        ActivitySearch,
	"read_url_content":  ActivityBrowse,
	"browser_subagent":  ActivityBrowse,
	"run_command":       ActivityCommand,
}

// acpActivity maps an ACP tool call to the Runtime-neutral class,
// checking qualified MCP tool names first so browser MCP calls classify as
// browse even when ACP reports a generic kind.
func acpActivity(toolName, kind string, input map[string]any) string {
	if mcpKind, ok := activityForMCPToolName(toolName); ok {
		return mcpKind
	}
	switch kind {
	case "read":
		return ActivityRead
	case "edit", "delete", "move":
		return ActivityFileChange
	case "search":
		return ActivitySearch
	case "execute":
		return ActivityCommand
	case "fetch":
		return ActivityBrowse
	case "other", "":
		if cmd, _ := input["command"].(string); strings.TrimSpace(cmd) != "" {
			return ActivityCommand
		}
	}
	if slices.Contains(antigravityFileTools, toolName) {
		return ActivityFileChange
	}
	if namedKind, ok := antigravityToolActivities[toolName]; ok {
		return namedKind
	}
	return ActivityTool
}

func acpBuildSystemInstructionsPrompt(prompt string, spec RunSpec, resumed bool) string {
	if resumed {
		return prompt
	}
	instructions := strings.TrimSpace(spec.SystemPrompt)
	if instructions == "" {
		var parts []string
		if spec.BaseInstructions != nil && strings.TrimSpace(*spec.BaseInstructions) != "" {
			parts = append(parts, strings.TrimSpace(*spec.BaseInstructions))
		}
		if spec.DeveloperInstructions != nil && strings.TrimSpace(*spec.DeveloperInstructions) != "" {
			parts = append(parts, strings.TrimSpace(*spec.DeveloperInstructions))
		}
		instructions = strings.Join(parts, "\n\n")
	}
	if instructions == "" {
		return prompt
	}
	return "<system_instructions>\n" + instructions + "\n</system_instructions>\n\n<user_message>\n" + prompt + "\n</user_message>"
}

// acpContentText is the text of one ACP content block.
func acpContentText(raw json.RawMessage, audience string) string {
	var block struct {
		Type        string `json:"type"`
		Text        string `json:"text"`
		Annotations struct {
			Audience []string `json:"audience"`
		} `json:"annotations"`
	}
	if json.Unmarshal(raw, &block) != nil || block.Type != "text" {
		return ""
	}
	if audience != "" && block.Annotations.Audience != nil && !slices.Contains(block.Annotations.Audience, audience) {
		return ""
	}
	return block.Text
}

// acpToolOutput joins the text of a tool call's content list.
func acpToolOutput(raw json.RawMessage) string {
	var items []struct {
		Type    string          `json:"type"`
		Content json.RawMessage `json:"content"`
	}
	if json.Unmarshal(raw, &items) != nil {
		return ""
	}
	var text strings.Builder
	for _, item := range items {
		if item.Type == "content" {
			text.WriteString(acpContentText(item.Content, ""))
		}
	}
	return text.String()
}

func acpServerNames(servers map[string]any) []string {
	names := make([]string, 0, len(servers))
	for name := range servers {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// acpMCPServers turns the Operation's {"mcpServers":{...}} document into
// ACP's server list: stdio servers with name/value environment pairs, and
// HTTP servers with name/value headers.
func acpMCPServers(config json.RawMessage) ([]any, error) {
	_, servers, ok := decodeMCPDocument(config)
	if !ok {
		return nil, errors.New("MCP configuration must be an object with an mcpServers object")
	}
	names := acpServerNames(servers)
	out := make([]any, 0, len(names))
	for _, name := range names {
		server, ok := servers[name].(map[string]any)
		if name == "" || !ok {
			return nil, errors.New("MCP server requires a name and object configuration")
		}
		kind, _ := server["type"].(string)
		url, _ := server["url"].(string)
		command, _ := server["command"].(string)
		switch {
		case command != "":
			args := []any{}
			if list, ok := server["args"].([]any); ok {
				args = list
			}
			out = append(out, map[string]any{"name": name, "command": command, "args": args, "env": acpPairs(server["env"])})
		case url != "":
			if kind == "" || strings.EqualFold(kind, "streamable-http") {
				kind = "http"
			}
			out = append(out, map[string]any{"type": strings.ToLower(kind), "name": name, "url": url, "headers": acpPairs(server["headers"])})
		default:
			return nil, fmt.Errorf("MCP server %s has neither a command nor a URL", name)
		}
	}
	return out, nil
}

func acpPairs(value any) []any {
	object, _ := value.(map[string]any)
	keys := make([]string, 0, len(object))
	for key := range object {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	pairs := make([]any, 0, len(keys))
	for _, key := range keys {
		pairs = append(pairs, map[string]any{"name": key, "value": fmt.Sprint(object[key])})
	}
	return pairs
}
