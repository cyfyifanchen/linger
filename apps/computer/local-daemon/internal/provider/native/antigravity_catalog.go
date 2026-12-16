package native

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

var (
	antigravityProbeUsageWait   = 250 * time.Millisecond
	antigravityProbeUsageSettle = 40 * time.Millisecond
	antigravityProbeCatalogWait = 500 * time.Millisecond
)

// ErrAntigravityProbePrepare marks failures preparing the isolated local
// temporary environment for an Antigravity probe before launching `agy acp`.
var ErrAntigravityProbePrepare = errors.New("Antigravity diagnostic environment could not be prepared")

func wrapAntigravityProbePrepareError(err error) error {
	return fmt.Errorf("%w: %w", ErrAntigravityProbePrepare, err)
}

// AntigravityProbe reports authentication and model availability. An explicit
// login requirement remains authoritative even when process cleanup fails.
type AntigravityProbe struct {
	// Stage identifies the last probe step for local failure diagnostics.
	Stage                  string
	AuthenticationRequired bool
	Models                 ModelList
}

// PrepareAntigravityProtocolProbe creates an empty isolated Gemini directory
// and ACP log path for `agy acp` protocol handshakes without copying any user
// credentials or settings.
func PrepareAntigravityProtocolProbe(tempBase string) ([]string, func(), error) {
	args, _, release, err := prepareAntigravityProbe(tempBase, nil, false)
	return args, release, err
}

func prepareAntigravityIsolatedDir(baseDir string, env map[string]string, seedCredentials bool) (string, string, error) {
	geminiDir := localworkspace.AntigravityGeminiDir(baseDir)
	appDataDir := localworkspace.AntigravityAppDataDir(baseDir)
	for _, dir := range []string{baseDir, geminiDir, appDataDir} {
		if err := privatefs.EnsureDir(dir); err != nil {
			return "", "", err
		}
	}
	if seedCredentials {
		if err := localworkspace.SeedAntigravityAppDataDir(appDataDir, env); err != nil {
			return "", "", err
		}
	}
	return geminiDir, localworkspace.AntigravityACPLogPath(baseDir), nil
}

func prepareAntigravityProbe(tempBase string, env map[string]string, seedCredentials bool) ([]string, string, func(), error) {
	root, removeRoot, err := localworkspace.PrivateTempRoot(tempBase, "linger-antigravity-probe-")
	if err != nil {
		return nil, "", nil, wrapAntigravityProbePrepareError(err)
	}
	release := func() { _ = removeRoot() }
	geminiDir, logFile, err := prepareAntigravityIsolatedDir(root, env, seedCredentials)
	if err != nil {
		release()
		return nil, "", nil, wrapAntigravityProbePrepareError(err)
	}
	workDir := filepath.Join(root, "workspace")
	if err := privatefs.EnsureDir(workDir); err != nil {
		release()
		return nil, "", nil, wrapAntigravityProbePrepareError(err)
	}
	args := []string{"--gemini-dir", geminiDir, "--log-file", logFile}
	return args, workDir, release, nil
}

// AntigravityProbeOptions controls how ProbeAntigravityWithOptions probes
// `agy acp`.
type AntigravityProbeOptions struct {
	// TempBase holds per-probe temporary directories inside the Daemon's
	// private state directory; empty falls back to the hardened OS temp dir.
	TempBase string
	// SkipModelCatalog stops after the first authenticated session/new.
	SkipModelCatalog bool
	// SkipContextWindows lets steady-state authentication refreshes carry
	// previously resolved windows forward.
	SkipContextWindows bool
}

// ProbeAntigravity opens an empty ACP session inside a temporary isolated
// Gemini directory and removes that directory after `agy acp` exits, so
// probing never persists 0-step conversations or ACP logs under the user's
// ~/.gemini/antigravity-cli store. When tempBase is non-empty, it allocates a
// lock-tracked private directory via localworkspace.PrivateTempRoot under
// tempBase; when empty, it falls back to the hardened OS temporary directory.
// Preparation failures wrap ErrAntigravityProbePrepare. HOME/USERPROFILE stays
// unchanged so OS keyring auth and GEMINI_API_KEY continue working alongside
// the copied file-based OAuth token and settings.
func ProbeAntigravity(ctx context.Context, inv Invocation, tempBase string) (AntigravityProbe, error) {
	return ProbeAntigravityWithOptions(ctx, inv, AntigravityProbeOptions{TempBase: tempBase})
}

// ProbeAntigravityWithOptions is ProbeAntigravity with explicit probe options.
func ProbeAntigravityWithOptions(ctx context.Context, inv Invocation, opts AntigravityProbeOptions) (AntigravityProbe, error) {
	result := AntigravityProbe{Stage: "prepare"}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	env := invocationEnvironment(inv)
	if localworkspace.AntigravityUserAppDataDir(env) == "" {
		return result, errors.New("Antigravity probe requires HOME")
	}
	probeArgs, workDir, release, err := prepareAntigravityProbe(opts.TempBase, env, true)
	if err != nil {
		return result, err
	}
	defer release()
	result.Stage = "start"
	if err := ctx.Err(); err != nil {
		return result, err
	}
	observer := newACPUsageObserver(hasAntigravityModelOptions)
	proc, err := startACPProcess(inv, append([]string{"acp"}, probeArgs...), workDir, "antigravity", "Antigravity", nil, observer.handle)
	if err != nil {
		return result, err
	}
	exchange := func(conn *acpConn) error {
		result.Stage = "initialize"
		if _, err := acpInitialize(ctx, conn); err != nil {
			return err
		}
		openSession := func() (acpSession, bool, error) {
			raw, err := acpOpenSession(ctx, conn, env, func() (json.RawMessage, error) {
				return conn.call(ctx, "session/new", map[string]any{"cwd": workDir, "mcpServers": []any{}})
			})
			if acpNeedsAuth(err) {
				return acpSession{}, true, nil
			}
			if err != nil {
				return acpSession{}, false, err
			}
			var session acpSession
			if json.Unmarshal(raw, &session) != nil || session.SessionID == "" {
				return acpSession{}, false, errors.New("Antigravity session/new returned no session")
			}
			return session, false, nil
		}
		result.Stage = "session_new"
		session, needsAuth, err := openSession()
		if err != nil || needsAuth || opts.SkipModelCatalog {
			result.AuthenticationRequired = needsAuth
			return err
		}
		if !antigravitySessionHasModels(session) {
			result.Stage = "catalog"
			session = observer.waitConfigOptions(ctx, session)
		}
		hasModels := antigravitySessionHasModels(session)
		if (!hasModels || !antigravitySessionHasAvailableModels(session)) && ctx.Err() == nil {
			// An isolated CLI may publish families late. One retry can
			// recover both families and availableModels (reasoning efforts).
			result.Stage = "session_retry"
			retry, retryNeedsAuth, retryErr := openSession()
			retryHasModels := antigravitySessionHasModels(retry)
			switch {
			case retryNeedsAuth:
				result.AuthenticationRequired = true
				return nil
			case retryErr != nil && !hasModels:
				// Updates preceding the retry error have already been delivered.
				if err := ctx.Err(); err != nil {
					return err
				}
				updated, ok := observer.updatedSession(session)
				if !ok {
					return retryErr
				}
				session = updated
			case !hasModels && !retryHasModels:
				// Either session can publish its catalog while the retry is in flight.
				result.Stage = "catalog_retry"
				session = observer.waitConfigOptions(ctx, retry, session)
			case retryHasModels && (!hasModels || antigravitySessionHasAvailableModels(retry)):
				session = retry
			case antigravitySessionHasAvailableModels(retry):
				session.Models = retry.Models
			}
		}
		if !antigravitySessionHasModels(session) {
			return ctx.Err()
		}
		var windows map[string]int
		if !opts.SkipContextWindows {
			windowCtx, windowCancel := antigravityContextWindowContext(ctx)
			windows = probeAntigravityContextWindows(windowCtx, conn, env, workDir, observer, session)
			windowCancel()
		}
		result.Models = antigravityCatalog(session, windows)
		return nil
	}
	err = exchange(proc.conn)
	if !proc.stop() && err == nil {
		result.Stage = "shutdown"
		err = errors.New("Antigravity probe process did not exit")
	}
	return result, err
}

// DiscoverAntigravityModels lists the models of the signed-in account. When
// tempBase is non-empty, it allocates a lock-tracked private directory via
// localworkspace.PrivateTempRoot under tempBase; when empty, it falls back to
// the hardened OS temporary directory. Preparation failures wrap
// ErrAntigravityProbePrepare.
func DiscoverAntigravityModels(ctx context.Context, inv Invocation, tempBase string) (ModelList, error) {
	probe, err := ProbeAntigravity(ctx, inv, tempBase)
	if probe.AuthenticationRequired {
		return ModelList{}, errors.Join(errors.New("Antigravity sign-in is required to list models"), err)
	}
	if err != nil {
		return ModelList{}, err
	}
	if len(probe.Models.Models) == 0 {
		return ModelList{}, errors.New("Antigravity returned no selectable models")
	}
	return probe.Models, nil
}

func antigravitySessionHasModels(session acpSession) bool {
	return len(antigravityCatalog(session, nil).Models) > 0
}

func antigravitySessionHasAvailableModels(session acpSession) bool {
	return session.Models != nil && len(session.Models.AvailableModels) > 0
}

func hasAntigravityModelOptions(options []acpConfigOption) bool {
	return len(antigravityCatalog(acpSession{ConfigOptions: options}, nil).Models) > 0
}

func antigravityContextWindowContext(ctx context.Context) (context.Context, context.CancelFunc) {
	deadline, ok := ctx.Deadline()
	if !ok {
		return ctx, func() {}
	}
	remaining := time.Until(deadline)
	if remaining <= 2*time.Second {
		return ctx, func() {}
	}
	return context.WithTimeout(ctx, remaining-time.Second)
}

type antigravityWindowProber struct {
	conn         *acpConn
	env          map[string]string
	workDir      string
	observer     *acpUsageObserver
	seenSessions map[string]struct{}
}

type antigravitySweepResult struct {
	windows       map[string]int
	unresolved    []string
	altAnchor     string
	altAnchorSize int
	candidateAlt  string
}

func probeAntigravityContextWindows(
	ctx context.Context,
	conn *acpConn,
	env map[string]string,
	workDir string,
	observer *acpUsageObserver,
	session acpSession,
) map[string]int {
	initialSize, gotNew, _ := observer.wait(ctx, session.SessionID, 0, 0, antigravityProbeUsageWait, 0)
	if !gotNew || initialSize <= 0 {
		return nil
	}
	families := acpModelConfigOption(session)
	if families == nil {
		return map[string]int{}
	}
	prober := &antigravityWindowProber{
		conn:         conn,
		env:          env,
		workDir:      workDir,
		observer:     observer,
		seenSessions: map[string]struct{}{session.SessionID: {}},
	}
	sweep := prober.sweepInitialSession(ctx, session.SessionID, families, initialSize)
	if len(sweep.unresolved) > 0 && ctx.Err() == nil {
		prober.resolveDeferred(ctx, initialSize, &sweep)
	}
	return sweep.windows
}

func (p *antigravityWindowProber) switchModel(
	ctx context.Context,
	sessionID, model string,
	settle time.Duration,
) (size int, gotUsage, ok bool) {
	uSeq, cSeq := p.observer.snapshot(sessionID)
	if _, err := p.conn.call(ctx, "session/set_config_option", map[string]any{
		"sessionId": sessionID,
		"configId":  "model",
		"value":     model,
	}); err != nil {
		return 0, false, false
	}
	size, gotUsage, _ = p.observer.wait(ctx, sessionID, uSeq, cSeq, antigravityProbeUsageWait, settle)
	return size, gotUsage, true
}

func (p *antigravityWindowProber) openFreshSession(ctx context.Context) (sessionID string, initialSize int, ok bool) {
	if ctx.Err() != nil {
		return "", 0, false
	}
	raw, err := acpOpenSession(ctx, p.conn, p.env, func() (json.RawMessage, error) {
		return p.conn.call(ctx, "session/new", map[string]any{"cwd": p.workDir, "mcpServers": []any{}})
	})
	if err != nil {
		return "", 0, false
	}
	var fresh acpSession
	if json.Unmarshal(raw, &fresh) != nil || fresh.SessionID == "" {
		return "", 0, false
	}
	if _, seen := p.seenSessions[fresh.SessionID]; seen {
		return "", 0, false
	}
	p.seenSessions[fresh.SessionID] = struct{}{}
	size, gotUsage, _ := p.observer.wait(ctx, fresh.SessionID, 0, 0, antigravityProbeUsageWait, 0)
	if !gotUsage || size <= 0 {
		return "", 0, false
	}
	return fresh.SessionID, size, true
}

func (p *antigravityWindowProber) probeModelOnFreshSession(
	ctx context.Context,
	anchor string,
	anchorSize int,
	model string,
) (size int, gotUsage, sessionOK bool) {
	sid, freshSize, ok := p.openFreshSession(ctx)
	if !ok {
		return 0, false, false
	}
	if anchor != "" && freshSize != anchorSize {
		anchorGotSize, anchorGotUsage, switched := p.switchModel(ctx, sid, anchor, 0)
		if !switched || !anchorGotUsage || anchorGotSize != anchorSize {
			return 0, false, false
		}
	}
	size, gotUsage, switched := p.switchModel(ctx, sid, model, 0)
	if !switched {
		return 0, false, true
	}
	return size, gotUsage, true
}

func (p *antigravityWindowProber) sweepInitialSession(
	ctx context.Context,
	sessionID string,
	families *acpConfigOption,
	initialSize int,
) antigravitySweepResult {
	res := antigravitySweepResult{windows: map[string]int{}}
	seen := map[string]bool{}
	if families.CurrentValue != "" {
		seen[families.CurrentValue] = true
		res.windows[families.CurrentValue] = initialSize
	}
	dirty := false
	for _, opt := range families.Options {
		if opt.Value == "" || seen[opt.Value] {
			continue
		}
		if ctx.Err() != nil {
			break
		}
		seen[opt.Value] = true
		size, gotUsage, ok := p.switchModel(ctx, sessionID, opt.Value, antigravityProbeUsageSettle)
		if !ok {
			continue
		}
		if !gotUsage {
			dirty = true
			res.unresolved = append(res.unresolved, opt.Value)
			continue
		}
		if dirty {
			res.unresolved = append(res.unresolved, opt.Value)
			if size > 0 && size != initialSize && res.candidateAlt == "" {
				res.candidateAlt = opt.Value
			}
			continue
		}
		if size > 0 {
			res.windows[opt.Value] = size
			if res.altAnchor == "" && size != initialSize {
				res.altAnchor = opt.Value
				res.altAnchorSize = size
			}
		}
	}
	return res
}

func (p *antigravityWindowProber) findAlternateAnchor(
	ctx context.Context,
	initialSize int,
	sweep *antigravitySweepResult,
) (probedFromDefault, confirmedInvalid map[string]bool, sessionOK bool) {
	probedFromDefault = map[string]bool{}
	confirmedInvalid = map[string]bool{}
	if sweep.altAnchor != "" {
		return probedFromDefault, confirmedInvalid, true
	}
	candidates := sweep.unresolved
	if sweep.candidateAlt != "" {
		candidates = make([]string, 0, len(sweep.unresolved)+1)
		candidates = append(candidates, sweep.candidateAlt)
		candidates = append(candidates, sweep.unresolved...)
	}
	for _, model := range candidates {
		if ctx.Err() != nil {
			return probedFromDefault, confirmedInvalid, false
		}
		if sweep.windows[model] > 0 || confirmedInvalid[model] || probedFromDefault[model] {
			continue
		}
		probedFromDefault[model] = true
		size, gotUsage, ok := p.probeModelOnFreshSession(ctx, "", 0, model)
		if !ok {
			return probedFromDefault, confirmedInvalid, false
		}
		if !gotUsage {
			continue
		}
		if size <= 0 {
			confirmedInvalid[model] = true
			continue
		}
		sweep.windows[model] = size
		if size != initialSize {
			sweep.altAnchor = model
			sweep.altAnchorSize = size
			break
		}
	}
	return probedFromDefault, confirmedInvalid, true
}

func (p *antigravityWindowProber) resolveDeferred(
	ctx context.Context,
	initialSize int,
	sweep *antigravitySweepResult,
) {
	probedFromDefault, confirmedInvalid, ok := p.findAlternateAnchor(ctx, initialSize, sweep)
	if !ok {
		return
	}
	for _, model := range sweep.unresolved {
		if ctx.Err() != nil {
			break
		}
		if sweep.windows[model] > 0 || confirmedInvalid[model] {
			continue
		}
		if !probedFromDefault[model] {
			size, gotUsage, ok := p.probeModelOnFreshSession(ctx, "", 0, model)
			if !ok {
				break
			}
			if gotUsage {
				if size > 0 {
					sweep.windows[model] = size
				}
				continue
			}
		}
		if sweep.altAnchor == "" {
			continue
		}
		size, gotUsage, ok := p.probeModelOnFreshSession(ctx, sweep.altAnchor, sweep.altAnchorSize, model)
		if !ok {
			break
		}
		if gotUsage && size > 0 {
			sweep.windows[model] = size
		}
	}
}

// antigravityCatalog turns a session's model selector into the catalog.
// Antigravity selects a model family and a thinking level separately, and
// names each family-and-level pair "<family>-<level>" in availableModels;
// the levels a family offers are the suffixes of its pairs.
func antigravityCatalog(session acpSession, windows map[string]int) ModelList {
	families := acpModelConfigOption(session)
	var catalog catalogModels
	if families == nil {
		return catalog.list()
	}
	var pairs []string
	current := ""
	if session.Models != nil {
		for _, model := range session.Models.AvailableModels {
			pairs = append(pairs, model.ModelID)
		}
		current = session.Models.CurrentModelID
	}
	for _, family := range families.Options {
		var efforts effortCatalog
		for _, level := range antigravityLevels {
			if slices.Contains(pairs, family.Value+"-"+level) {
				efforts.add(level, "")
			}
		}
		defaultEffort := ""
		if family.Value == families.CurrentValue {
			defaultEffort, _ = strings.CutPrefix(current, family.Value+"-")
		}
		catalog.add(ModelOption{
			ID: family.Value, Label: family.Name, Provider: "antigravity",
			Default: family.Value == families.CurrentValue, Effort: efforts.support(defaultEffort),
			ContextWindow: windows[family.Value],
		})
	}
	return catalog.list()
}

var antigravityLevels = []string{"none", "low", "medium", "high", "xhigh", "max"}
