package native

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/runtimehistory"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	// antigravityDefaultModel keeps the model the account already selects.
	antigravityDefaultModel = "antigravity-default"
	antigravityEventBuffer  = 256
	antigravityWriteGuide   = "For workspace files, use write_file or edit_file with a Path relative to the current working directory. Linger resolves it before execution. Do not copy the workspace hash into the path."
)

var (
	errAntigravityWake          = errors.New("Antigravity woken by user input")
	antigravityHookEndpointFunc = AntigravitySharedHookEndpoint
	antigravityBeforeWakePrompt func()
	antigravityOnSteerQueued    func()
)

func antigravityHookConfig(logger *slog.Logger) (*AntigravityHookEndpoint, []string) {
	ep, err := antigravityHookEndpointFunc()
	if err != nil {
		if logger != nil {
			logger.Warn("antigravity.hook_endpoint_unavailable", "error", err)
		}
		return nil, nil
	}
	return ep, []string{"--add-dir", ep.Dir()}
}

func antigravityLaunchArgs(runtimeHome string, hookArgs []string) ([]string, error) {
	clean := cleanAntigravityRuntimeHome(runtimeHome)
	if clean == "" {
		return hookArgs, nil
	}
	if !filepath.IsAbs(clean) {
		return nil, errors.New("Antigravity Runtime home must be absolute")
	}
	args := make([]string, 0, 4+len(hookArgs))
	args = append(args,
		"--gemini-dir", localworkspace.AntigravityGeminiDir(clean),
		"--log-file", localworkspace.AntigravityACPLogPath(clean),
	)
	args = append(args, hookArgs...)
	return args, nil
}

// antigravityQuietWindow is how long a session with no open tool call must
// stay silent before a background continuation counts as finished.
// Antigravity starts the continuation about four seconds after the command
// finishes. Tests lower it.
var antigravityQuietWindow = 15 * time.Second

// antigravityBackgroundLimit bounds that wait, since a production Run has no
// budget and a background command, such as a server, may never finish.
// Tests lower it.
var antigravityBackgroundLimit = 30 * time.Minute

// antigravityRuntime manages `agy acp` processes. Residency-capable servers
// park in antigravityResidents for Room-presence pre-starts and cross-turn
// reuse; legacy servers run one-shot per Operation.
type antigravityRuntime struct{ profile Profile }

func newAntigravityRuntime(profile Profile) Runtime { return &antigravityRuntime{profile: profile} }

func antigravityResolveProgram(program string) (string, error) {
	if program == "" {
		program = "agy"
	}
	if filepath.IsAbs(program) {
		return program, nil
	}
	return exec.LookPath(program)
}

func antigravityPromptHash(prompt string) string {
	sum := sha256.Sum256([]byte(prompt))
	return hex.EncodeToString(sum[:])
}

func (r *antigravityRuntime) Start(ctx context.Context, prompt string, spec RunSpec) (*Run, error) {
	if spec.AssignSessionID != "" {
		return nil, errors.New("Antigravity names its own sessions")
	}
	if len(spec.ComputerArgs) > 0 || len(spec.AgentArgs) > 0 {
		return nil, errors.New("Antigravity accepts no custom launch arguments")
	}
	if spec.Dir == "" || !filepath.IsAbs(spec.Dir) {
		return nil, errors.New("Antigravity requires an absolute working directory")
	}
	if spec.PrepareOnly {
		if spec.WarmMCP {
			return nil, errors.New("Antigravity has no MCP prepare")
		}
		program, err := antigravityResolveProgram(r.profile.Program)
		if err != nil {
			return nil, err
		}
		return r.prestart(ctx, spec, program, antigravityResidentKey(r.profile))
	}
	if strings.TrimSpace(prompt) == "" {
		return nil, errors.New("Antigravity requires a non-empty prompt")
	}
	mcpConfig := mcpNamespace(spec.MCPServers)
	directServers, err := acpMCPServers(mcpConfig)
	if err != nil {
		return nil, err
	}
	mcpShape, targets, mcpEligible := residentMCPShape(mcpConfig)
	program, err := antigravityResolveProgram(r.profile.Program)
	if err != nil {
		return nil, err
	}
	key := antigravityResidentKey(r.profile)
	fence := captureReleaseFence(r.profile)
	epoch := antigravityResidents.currentEpoch()
	hookEP, hookArgs := antigravityHookConfig(r.profile.Logger)
	launchArgs, err := antigravityLaunchArgs(spec.RuntimeHome, hookArgs)
	if err != nil {
		return nil, err
	}
	hookDir := ""
	if hookEP != nil {
		hookDir = hookEP.Dir()
	}
	wantShape := antigravityShapeFor(program, r.profile, spec, hookDir, mcpShape, mcpEligible)

	if key != "" && antigravityResidents.enabled() {
		proc, adopted, err := antigravityResidents.take(key, antigravityMismatch(wantShape, spec), r.profile.Logger, spec.Readiness)
		if err != nil {
			return nil, err
		}
		if proc != nil {
			run, stale, err := r.reuse(ctx, proc, prompt, spec, mcpConfig, directServers, targets, mcpEligible, wantShape, fence, adopted)
			if err != nil || !stale {
				return run, err
			}
		}
	}

	if err := antigravityResidents.stopKey(key, r.profile.Logger, spec.Readiness); err != nil {
		return nil, err
	}
	parkEligible := key != "" && mcpEligible && antigravityResidents.enabled()
	var front *mcpFront
	servers := directServers
	if parkEligible && len(targets) > 0 {
		if front, err = newMCPFront(); err != nil {
			return nil, fmt.Errorf("Antigravity MCP front could not start: %w", err)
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
			return nil, fmt.Errorf("Antigravity process temp directory could not be retained: %w", err)
		}
	}
	runCtx, cancel := budgetContext(ctx, spec.Budget)
	proc, err := startACP(profileInvocation(program, nil, r.profile.Env), spec.Dir, r.profile.Logger, nil, launchArgs...)
	if err != nil {
		cancel()
		front.Close()
		if releaseTemp != nil {
			_ = releaseTemp()
		}
		return nil, err
	}
	proc.res.bind(key, r.profile)
	proc.res.bindEpoch(epoch)
	proc.runtimeHome = cleanAntigravityRuntimeHome(spec.RuntimeHome)
	proc.front = front
	proc.hookEP = hookEP
	proc.storeRoot = antigravityAppDataDir(spec.RuntimeHome, r.profile.Env)
	proc.releaseTemp = releaseTemp
	var parkShape *antigravityShape
	if parkEligible {
		parkShape = wantShape
	}
	turn := newAntigravityTurn(runCtx, cancel, r.profile, spec, proc, false, false, fence, parkShape)
	if err := proc.bind(turn); err != nil {
		cancel()
		antigravityResidents.retire(proc)
		return nil, err
	}
	spec.Readiness.spawned()
	spec.Readiness.session(spec.ResumeID != "")
	go turn.drive(prompt, servers)
	return &Run{Events: turn.events, Outcome: turn.outcome, Steer: turn.steer}, nil
}

// reuse runs a turn on a taken resident process. stale reports that the
// process could not be reused and the caller should fall back to a cold spawn.
func (r *antigravityRuntime) reuse(
	ctx context.Context, proc *acpProcess, prompt string, spec RunSpec,
	mcpConfig json.RawMessage, directServers []any, targets map[string]string, mcpEligible bool,
	wantShape *antigravityShape, fence releaseFence, adopted bool,
) (run *Run, stale bool, err error) {
	retireStale := func() (*Run, bool, error) {
		antigravityResidents.note(proc.res.loggerOr(r.profile.Logger), proc, "recycled", "stale", nil, false)
		spec.Readiness.recycled("stale", nil)
		if !antigravityResidents.retire(proc) {
			return nil, false, errResidentRecycleUnconfirmed
		}
		return nil, true, nil
	}
	if !proc.alive() {
		return retireStale()
	}
	var servers []any
	var parkShape *antigravityShape
	if mcpEligible {
		parkShape = wantShape
	}
	if adopted {
		switch {
		case mcpEligible && len(targets) > 0:
			front, frontErr := newMCPFront()
			if frontErr != nil {
				antigravityResidents.retire(proc)
				return nil, false, fmt.Errorf("Antigravity MCP front could not start: %w", frontErr)
			}
			if bindErr := front.Bind(targets); bindErr != nil {
				front.Close()
				antigravityResidents.retire(proc)
				return nil, false, bindErr
			}
			rewritten, rewriteErr := front.Rewrite(mcpConfig)
			if rewriteErr != nil {
				front.Close()
				antigravityResidents.retire(proc)
				return nil, false, rewriteErr
			}
			servers, err = acpMCPServers(rewritten)
			if err != nil {
				front.Close()
				antigravityResidents.retire(proc)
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
				antigravityResidents.retire(proc)
				return nil, false, err
			}
		}
		servers = nil
	}
	runCtx, cancel := budgetContext(ctx, spec.Budget)
	turn := newAntigravityTurn(runCtx, cancel, r.profile, spec, proc, true, adopted, fence, parkShape)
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

func newAntigravityTurn(
	runCtx context.Context, cancel context.CancelFunc, profile Profile, spec RunSpec, proc *acpProcess,
	reused, adopted bool, fence releaseFence, parkShape *antigravityShape,
) *antigravityTurn {
	return &antigravityTurn{
		profile: profile, spec: spec, proc: proc, runCtx: runCtx, cancel: cancel,
		reused: reused, adopted: adopted, fence: fence, parkShape: parkShape,
		turnID: "antigravity-turn-" + piRandomHex(12),
		hookEP: proc.hookEP,
		events: make(chan Event, antigravityEventBuffer), outcome: make(chan Outcome, 1),
		wakeCh: make(chan struct{}, 1), done: make(chan struct{}),
		tools: map[string]BackgroundTool{}, phase: "running",
		requests: newModelRequestClock(GranularityDelta),
	}
}

type antigravitySteer struct {
	text    string
	done    chan error
	claimed bool
	once    sync.Once
}

func (s *antigravitySteer) resolve(err error) {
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

// antigravityTurn is the one prompt of an Operation.
type antigravityTurn struct {
	profile    Profile
	spec       RunSpec
	proc       *acpProcess
	runCtx     context.Context
	cancel     context.CancelFunc
	reused     bool
	adopted    bool
	compaction bool
	fence      releaseFence
	parkShape  *antigravityShape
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
	steers                []*antigravitySteer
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

func (t *antigravityTurn) unregister() {
	t.mu.Lock()
	unreg := t.unregisterHook
	t.unregisterHook = nil
	t.mu.Unlock()
	if unreg != nil {
		unreg()
	}
}

func (t *antigravityTurn) triggerWake() {
	select {
	case t.wakeCh <- struct{}{}:
	default:
	}
}

func (t *antigravityTurn) takeSteersLocked() []*antigravitySteer {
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

func (t *antigravityTurn) rejectSteersLocked() {
	actual := ""
	for _, s := range t.steers {
		s.resolve(&SteerError{
			Effect:         "definitely_not_applied",
			Reason:         "no_active_turn",
			ExpectedTurnID: t.turnID,
			ActualTurnID:   actual,
			Message:        "Antigravity turn ended before applying the steered input",
		})
	}
	t.steers = nil
}

func (t *antigravityTurn) snapshotToolsLocked() []BackgroundTool {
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

func (t *antigravityTurn) emit(event Event) {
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

func (t *antigravityTurn) finish(outcome Outcome) {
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

func (t *antigravityTurn) steer(ctx context.Context, request SteerRequest) (SteerAck, error) {
	if err := ctx.Err(); err != nil {
		return SteerAck{}, err
	}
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
			Message:        "Antigravity has no matching active turn",
		}
	}
	steer := &antigravitySteer{text: request.Input, done: make(chan error, 1)}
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
			Message:        "Antigravity turn ended before applying the steered input",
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
				Message:        "Antigravity steer request was cancelled before delivery",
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
				Message:        "Antigravity steer delivery could not be confirmed",
			}
		}
	}
}

var antigravityFileTools = []string{"write_file", "write_to_file", "edit_file", "replace_file_content", "multi_replace_file_content"}
var antigravityPathKeys = []string{"Path", "TargetFile", "AbsolutePath", "path", "file_path"}

// The process identifies the active turn, not the child's working directory.
// Older CLIs lack a root ID, which the endpoint fills from the active registration.
func (req AntigravityHookRequest) fileDir(runDir string) string {
	if req.RootConversationID == "" || req.RootConversationID == req.ConversationID {
		return runDir
	}
	if len(req.WorkspacePaths) == 0 || permission.OtherContextView(runDir, req.CWD) {
		return ""
	}
	return permission.ResolveWorkspaceDir(req.WorkspacePaths[0], req.CWD)
}

func (t *antigravityTurn) filePathHook(tool string, args map[string]any, dir string, acp *acpUpdate) AntigravityHookResponse {
	tool = strings.ToLower(strings.TrimSpace(tool))
	source := "hook"
	keys := antigravityPathKeys
	if acp != nil {
		source = "acp"
		kind := strings.ToLower(strings.TrimSpace(acp.Kind))
		if !slices.Contains(antigravityFileTools, tool) && antigravityActivity(tool, kind) != ActivityFileChange {
			return AntigravityHookResponse{}
		}
		if kind == "move" {
			keys = slices.Concat(keys, []string{"Destination", "DestinationPath", "NewPath", "to", "destination", "destination_path", "new_path"})
		}
	}
	deny := func(reason string) AntigravityHookResponse {
		if logger := t.profile.Logger; logger != nil {
			if acp != nil {
				// Arbitrary input keys can themselves contain paths or user data.
				logger = logger.With("input_key_count", len(args), "has_locations", len(acp.Locations) != 0)
			}
			logger.Warn("antigravity.file_path_denied", "source", source, "tool_name", tool, "reason", reason)
		}
		message := "Invalid file path. Use a path relative to the current workspace: " + dir + ". Use an absolute path for external files."
		if dir == "" {
			message = "Cannot verify the working directory. Retry with an absolute path in your own workspace."
		}
		return AntigravityHookResponse{Decision: "deny", Reason: message}
	}
	// Validate every target before returning any overwrite. ACP can only reject.
	var overwrite map[string]string
	found := false
	check := func(key, target string) string {
		found = true
		if target == "" || strings.TrimLeftFunc(target, unicode.IsSpace) != target {
			return "invalid_path"
		}
		if !filepath.IsAbs(target) {
			if dir == "" {
				return "unknown_working_directory"
			}
			if !filepath.IsLocal(target) {
				return "nonlocal_path"
			}
			// Preserve the original parent components for both path checks.
			target = strings.TrimSuffix(dir, string(filepath.Separator)) + string(filepath.Separator) + target
			if acp == nil {
				if overwrite == nil {
					overwrite = make(map[string]string)
				}
				overwrite[key] = filepath.Clean(target)
			}
		}
		if permission.OtherContextView(t.spec.Dir, target) {
			return "outside_context_workspace"
		}
		return ""
	}
	for _, key := range keys {
		if args[key] == nil {
			continue
		}
		path, _ := args[key].(string)
		if reason := check(key, path); reason != "" {
			return deny(reason)
		}
	}
	if acp != nil {
		for _, location := range acp.Locations {
			if reason := check("", location.Path); reason != "" {
				return deny(reason)
			}
		}
	}
	if !found {
		return deny("missing_path")
	}
	return AntigravityHookResponse{Decision: "allow", Overwrite: overwrite}
}

func (t *antigravityTurn) onHook(hookCtx context.Context, req AntigravityHookRequest) AntigravityHookResponse {
	t.proc.noteTranscriptPath(req)
	switch req.HookEventName {
	case "PreInvocation":
		if t.compaction {
			return AntigravityHookResponse{}
		}
		t.mu.Lock()
		if t.ended || t.runCtx.Err() != nil {
			t.mu.Unlock()
			return AntigravityHookResponse{}
		}
		emitResumed := false
		trigger := "background_continuation"
		if t.phase == "waiting_background" {
			t.phase = "running"
			if t.wokenByUser {
				trigger = "user_input"
				t.wokenByUser = false
			}
			emitResumed = true
		} else if t.wokenByUser {
			t.wokenByUser = false
		}
		steers := t.takeSteersLocked()
		t.mu.Unlock()
		if emitResumed {
			if t.profile.Logger != nil {
				t.profile.Logger.Info("antigravity.hook.background_resumed", "session_id", req.ConversationID, "trigger", trigger)
			}
			t.emit(Event{
				Kind:              EventBackgroundResumed,
				ObservedAt:        time.Now(),
				BackgroundTrigger: trigger,
			})
		}
		if len(steers) == 0 {
			return AntigravityHookResponse{}
		}
		if t.profile.Logger != nil {
			t.profile.Logger.Info("antigravity.hook.steer_injected", "session_id", req.ConversationID, "invocation_num", req.InvocationNum, "count", len(steers))
		}
		steps := make([]AntigravityInjectStep, 0, len(steers))
		for _, s := range steers {
			steps = append(steps, AntigravityInjectStep{UserMessage: s.text})
			s.resolve(nil)
		}
		return AntigravityHookResponse{InjectSteps: steps}

	case "PreToolUse":
		if t.compaction {
			return AntigravityHookResponse{Decision: "deny", Reason: "Tools are disabled during compaction."}
		}
		if req.fileChange() {
			return t.filePathHook(req.ToolCall.Name, req.ToolCall.Args, req.fileDir(t.spec.Dir), nil)
		}
		if t.spec.ShellTextHook != "" && runtime.GOOS != "windows" && req.ToolCall != nil {
			toolName := strings.ToLower(strings.TrimSpace(req.ToolCall.Name))
			if toolName == "" || toolName == "run_command" {
				cmd, _ := req.ToolCall.Args["CommandLine"].(string)
				if cmd == "" {
					cmd, _ = req.ToolCall.Args["command"].(string)
				}
				if cmd != "" && permission.ShellTextRewritten(cmd) {
					if t.profile.Logger != nil {
						t.profile.Logger.Info("antigravity.hook.shell_text_denied", "session_id", req.ConversationID, "tool_name", req.ToolCall.Name)
					}
					return AntigravityHookResponse{Decision: "deny", Reason: permission.ShellTextMessage}
				}
			}
		}
		return AntigravityHookResponse{Decision: "allow"}

	case "Stop":
		if t.compaction {
			return AntigravityHookResponse{}
		}
		stopCtx, stopCancel := context.WithCancel(hookCtx)
		defer stopCancel()
		stopWatcher := context.AfterFunc(t.runCtx, stopCancel)
		defer stopWatcher()
		// Drain ACP stdout notifications written before this out-of-band HTTP
		// hook so tool state and text message boundaries reflect prior frames.
		t.proc.drainStdout(stopCtx)
		if req.FullyIdle != nil && !*req.FullyIdle {
			t.mu.Lock()
			if t.ended || t.runCtx.Err() != nil {
				t.mu.Unlock()
				return AntigravityHookResponse{}
			}
			tools := t.snapshotToolsLocked()
			hasSteers := len(t.steers) > 0
			emitWaiting := false
			if len(tools) > 0 {
				if hasSteers {
					// Wake immediately rather than advertising background idle wait when
					// a steer is already waiting.
				} else if t.phase != "waiting_background" {
					t.phase = "waiting_background"
					t.background = true
					emitWaiting = true
				}
			}
			t.mu.Unlock()
			if len(tools) > 0 && hasSteers {
				t.triggerWake()
			} else if emitWaiting {
				if t.profile.Logger != nil {
					t.profile.Logger.Info("antigravity.hook.background_waiting", "session_id", req.ConversationID, "tool_count", len(tools))
				}
				t.emit(Event{
					Kind:            EventBackgroundWaiting,
					ObservedAt:      time.Now(),
					BackgroundTools: tools,
				})
			}
			return AntigravityHookResponse{}
		}
		t.mu.Lock()
		eligible := t.spec.StopHook != nil && !t.ended && t.runCtx.Err() == nil && len(t.tools) == 0 && len(t.steers) == 0 &&
			(req.TerminationReason == "" || req.TerminationReason == "NO_TOOL_CALL") &&
			strings.TrimSpace(req.Error) == ""
		// agy emits continuationActive: false even on re-entry, so guard
		// against repeat blocking with executionNum and local turn state too.
		stopHookActive := req.ContinuationActive || req.ExecutionNum > 0 || t.stopHookBlocked
		stopHook := t.spec.StopHook
		t.mu.Unlock()
		if !eligible {
			return AntigravityHookResponse{}
		}
		decision := stopHook(stopCtx, StopHookRequest{
			Runtime:        "antigravity",
			StopHookActive: stopHookActive,
		})
		if decision.Action == "block" {
			reason := strings.TrimSpace(decision.Reason)
			if reason != "" {
				t.proc.drainStdout(stopCtx)
				t.mu.Lock()
				if t.ended || t.runCtx.Err() != nil {
					t.mu.Unlock()
					return AntigravityHookResponse{}
				}
				t.stopHookBlocked = true
				t.textID = ""
				t.mu.Unlock()
				if t.profile.Logger != nil {
					t.profile.Logger.Info("antigravity.hook.stop_blocked",
						"session_id", req.ConversationID,
						"execution_num", req.ExecutionNum,
						"stop_hook_active", stopHookActive,
					)
				}
				return AntigravityHookResponse{Decision: "continue", Reason: reason}
			}
		}
		return AntigravityHookResponse{}
	}
	return AntigravityHookResponse{}
}

func (t *antigravityTurn) park(outcome Outcome) bool {
	p := t.proc
	t.mu.Lock()
	clean := !t.background && len(t.tools) == 0 && t.sessionID != ""
	t.mu.Unlock()
	if outcome.Status != statusCompleted || t.runCtx.Err() != nil || !clean ||
		p.shape == nil || !p.caps.supportsResidency() || !p.alive() ||
		!antigravityResidents.enabled() {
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
	if !antigravityResidents.park(p, t.fence, false, t.profile.Logger, t.spec.Readiness) {
		return false
	}
	t.finish(outcome)
	return true
}

func (t *antigravityTurn) drive(prompt string, servers []any) {
	outcome := t.exchange(prompt, servers)
	if status := interruptedStatus(t.runCtx); status != "" && outcome.Status != statusCompleted {
		outcome.Status, outcome.FailureCode, outcome.Diagnostics = status, "", RuntimeFailureDiagnostics{}
		if outcome.Error == "" {
			outcome.Error = "Antigravity turn was " + status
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
	exitedBeforeStop := !t.proc.alive()
	confirmed := t.proc.stop()
	outcome.ExitConfirmed = confirmed
	outcome.ExitUnconfirmed = !confirmed
	if confirmed {
		antigravityResidents.forget(t.proc)
	} else {
		antigravityResidents.hold(t.proc)
	}
	if outcome.Status == statusFailed && exitedBeforeStop && t.proc.cmd.ProcessState != nil {
		mergeProcessExitDiagnostics(&outcome.Diagnostics, t.proc.cmd.ProcessState)
	}
	t.finish(outcome)
}

// exchange opens or updates the session, applies model and thinking options,
// and runs the prompt to its stop reason.
func (t *antigravityTurn) exchange(prompt string, servers []any) Outcome {
	started := time.Now()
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
	// A resumed session is known before agy loads it, which takes seconds,
	// so the Run starts now; a new session reports its id once agy names it.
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
			if caps, err = acpInitialize(t.runCtx, conn); err != nil {
				return failed("protocol_incompatible", "Antigravity ACP handshake failed: "+err.Error())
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
			if caps.SessionResume {
				method = "session/resume"
			} else {
				method = "session/load"
			}
		}
		params := map[string]any{"cwd": spec.Dir, "mcpServers": servers}
		if spec.SystemPrompt != "" {
			params["_meta"] = map[string]any{"antigravity": map[string]any{"systemPrompt": map[string]any{"append": spec.SystemPrompt}}}
		}
		if resumed {
			params["sessionId"] = spec.ResumeID
		}
		raw, err := acpOpenSession(t.runCtx, conn, t.profile.Env, func() (json.RawMessage, error) {
			return conn.call(t.runCtx, method, params)
		})
		if acpNeedsAuth(err) {
			return failed("authentication_required", "Antigravity sign-in is required")
		}
		refusal := ""
		var refused *acpError
		switch {
		case resumed && errors.As(err, &refused):
			refusal = "Antigravity could not load session " + spec.ResumeID + ": " + err.Error()
		case err != nil:
			return failed("", "Antigravity "+method+" failed: "+err.Error())
		case method == "session/load":
			t.mu.Lock()
			replayed := t.replayedPrompts
			t.mu.Unlock()
			// session/load accepts an id Antigravity never stored and only the
			// prompt fails. A stored session holds at least the prompt of the
			// turn that made it, so a load that replays no prompt found no
			// session.
			if replayed == 0 {
				refusal = "Antigravity has no stored session " + spec.ResumeID
			}
		}
		if refusal != "" {
			return t.resumeRefused(failed("session_not_found", refusal))
		}
		var session acpSession
		if json.Unmarshal(raw, &session) != nil || session.SessionID == "" {
			if !resumed {
				return failed("", "Antigravity "+method+" returned no session")
			}
			session.SessionID = spec.ResumeID
		}
		sessionID = session.SessionID
		if t.adopted {
			t.proc.shape = t.parkShape
		}
		defaultModel := acpConfigValue(session.ConfigOptions, "model")
		defaultEffort := acpConfigValue(session.ConfigOptions, "thought_level")
		t.mu.Lock()
		t.sessionID = sessionID
		t.mu.Unlock()
		t.proc.mu.Lock()
		t.proc.sessionID = sessionID
		t.proc.systemPromptHash = antigravityPromptHash(spec.SystemPrompt)
		t.proc.defaultModel = defaultModel
		t.proc.defaultEffort = defaultEffort
		t.proc.appliedModel = defaultModel
		t.proc.appliedEffort = defaultEffort
		t.proc.explicitModelSet = false
		t.proc.explicitEffortSet = false
		t.proc.mu.Unlock()

		appliedEffort := defaultEffort
		if spec.Model != "" && spec.Model != antigravityDefaultModel && spec.Model != defaultModel {
			options, err := t.configure(sessionID, "model", spec.Model)
			if err != nil {
				return failed(acpOptionFailure(err), "Antigravity model "+spec.Model+" could not be selected: "+err.Error())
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
				return failed(acpOptionFailure(err), "Antigravity thinking level "+spec.Effort+" could not be selected: "+err.Error())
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

		wantPromptHash := antigravityPromptHash(spec.SystemPrompt)
		if wantPromptHash != currentPromptHash {
			// Passing an empty mcpServers list keeps the already-attached MCP
			// connections intact without opening duplicates.
			params := map[string]any{
				"sessionId":  sessionID,
				"cwd":        spec.Dir,
				"mcpServers": []any{},
				"_meta": map[string]any{
					"antigravity": map[string]any{
						"systemPrompt": map[string]any{"append": spec.SystemPrompt},
					},
				},
			}
			raw, err := acpOpenSession(t.runCtx, conn, t.profile.Env, func() (json.RawMessage, error) {
				return conn.call(t.runCtx, "session/resume", params)
			})
			if acpNeedsAuth(err) {
				return failed("authentication_required", "Antigravity sign-in is required")
			}
			var refused *acpError
			if errors.As(err, &refused) {
				return t.resumeRefused(failed("session_not_found", "Antigravity could not resume session "+sessionID+": "+err.Error()))
			}
			if err != nil {
				return failed("", "Antigravity session/resume failed: "+err.Error())
			}
			var session acpSession
			if json.Unmarshal(raw, &session) == nil && len(session.ConfigOptions) > 0 {
				appliedModel = acpConfigValue(session.ConfigOptions, "model")
				appliedEffort = acpConfigValue(session.ConfigOptions, "thought_level")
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

		modelRequested := spec.Model != "" && spec.Model != antigravityDefaultModel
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
				return failed(acpOptionFailure(err), "Antigravity model "+targetModel+" could not be selected: "+err.Error())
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
				return failed(acpOptionFailure(err), "Antigravity thinking level "+targetEffort+" could not be selected: "+err.Error())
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

	t.mu.Lock()
	t.prompting = true
	t.mu.Unlock()
	dispatched := time.Now()
	if !startedEarly {
		t.started(sessionID, dispatched)
	}
	modelName := spec.Model
	if modelName == "" {
		modelName = antigravityDefaultModel
	}
	totalUsage := map[string]TokenCount{}
	lastUsage := map[string]TokenCount{}
	hasUsage := false
	hasNonzeroUsage := false
	appDataDir := antigravityAppDataDir(spec.RuntimeHome, t.profile.Env)
	transcriptOffset := antigravityTranscriptOffset(appDataDir, sessionID)
	t.mu.Lock()
	t.appDataDir = appDataDir
	t.transcriptOffset = transcriptOffset
	t.transcriptSizeChecked = transcriptOffset
	t.turnLinked = false
	t.mu.Unlock()
	promptFailed := func(code, message string, diagnostics RuntimeFailureDiagnostics) Outcome {
		t.recordTurnLink(true)
		outcome := failed(code, message)
		outcome.Diagnostics = diagnostics
		compactions := countAntigravityTurnCheckpoints(appDataDir, sessionID, transcriptOffset)
		outcome.CompactionCount = &compactions
		if hasUsage {
			outcome.Usage = totalUsage
			outcome.LastUsage = lastUsage
		}
		return outcome
	}
	promptErrOutcome := func(err error) Outcome {
		if errors.Is(err, errACPClosed) {
			return promptFailed("", "Antigravity exited before the turn finished", RuntimeFailureDiagnostics{})
		}
		code, diag := acpErrorFailure(err)
		return promptFailed(code, "Antigravity session/prompt failed: "+err.Error(), diag)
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
				return promptFailed("", "Antigravity session/prompt failed: "+t.runCtx.Err().Error(), RuntimeFailureDiagnostics{})
			case <-t.proc.conn.closed:
				res, ok = queue.pop()
				if !ok {
					return promptFailed("", "Antigravity exited before the turn finished", RuntimeFailureDiagnostics{})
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
			if errors.Is(bgErr, errAntigravityWake) {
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
				return promptFailed("", "Antigravity exited before the turn finished", RuntimeFailureDiagnostics{})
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
			break
		}
	}
	t.recordTurnLink(true)
	outcome := Outcome{ElapsedMs: time.Since(started).Milliseconds()}
	compactions := countAntigravityTurnCheckpoints(appDataDir, sessionID, transcriptOffset)
	outcome.CompactionCount = &compactions
	t.mu.Lock()
	// Untrimmed, as the reply Agent Service reads from the stream.
	outcome.Output = t.output.String()
	sawActivity := t.sawActivity
	t.mu.Unlock()
	if hasUsage {
		outcome.Usage = totalUsage
		outcome.LastUsage = lastUsage
	}
	switch stopReason {
	case "end_turn":
		if !hasNonzeroUsage && !sawActivity {
			outcome.Status = statusFailed
			outcome.Error = strings.TrimSpace(outcome.Output)
			if outcome.Error == "" {
				outcome.Error = "Antigravity ended the turn without a model response"
			}
			outcome.PublicDetail = outcome.Error
			outcome.Output = ""
		} else {
			outcome.Status = statusCompleted
		}
	case "cancelled":
		outcome.Status, outcome.Error = statusAborted, "Antigravity turn was cancelled"
	default:
		outcome.Status, outcome.Error = statusFailed, "Antigravity stopped the turn: "+stopReason
		outcome.PublicDetail = outcome.Error
	}
	return outcome
}

func (t *antigravityTurn) launchPrompt(sessionID, text string, gen uint64, queue *acpPromptQueue) (func(), error) {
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

func (t *antigravityTurn) sendWakePrompt(sessionID string, activeGen *uint64, queue *acpPromptQueue) (bool, func(), error) {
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
		for _, s := range steers {
			s.resolve(&SteerError{
				Effect:         "definitely_not_applied",
				Reason:         "transport",
				ExpectedTurnID: t.turnID,
				ActualTurnID:   t.turnID,
				Message:        "Antigravity prompt wake could not be sent: " + err.Error(),
			})
		}
		return false, nil, err
	}
	for _, s := range steers {
		s.resolve(nil)
	}
	return true, release, nil
}

func (t *antigravityTurn) recordPromptUsage(model string, raw json.RawMessage, total, last map[string]TokenCount) (string, bool, bool) {
	var result struct {
		StopReason string             `json:"stopReason"`
		Usage      *antigravityTokens `json:"usage"`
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
func (t *antigravityTurn) awaitBackgroundOrWake() error {
	t.mu.Lock()
	open := len(t.tools) > 0
	t.mu.Unlock()
	if !open {
		return nil
	}
	if t.profile.Logger != nil {
		t.profile.Logger.Info("runtime.turn.background_wait", "provider", "antigravity")
	}
	limit := time.NewTimer(antigravityBackgroundLimit)
	defer limit.Stop()
	tick := time.NewTicker(antigravityQuietWindow / 30)
	defer tick.Stop()
	for {
		select {
		case <-t.wakeCh:
			return errAntigravityWake
		case <-t.runCtx.Done():
			return t.runCtx.Err()
		case <-t.proc.conn.closed:
			return errACPClosed
		case <-limit.C:
			if t.profile.Logger != nil {
				t.profile.Logger.Warn("runtime.turn.background_limit", "provider", "antigravity")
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

// cancelPrompt asks Antigravity to end the running prompt. The process is
// stopped right after, so the cancelled stop reason is not awaited.
func (t *antigravityTurn) cancelPrompt(sessionID string) (json.RawMessage, error) {
	_ = t.proc.conn.notify("session/cancel", map[string]any{"sessionId": sessionID})
	return nil, t.runCtx.Err()
}

func (t *antigravityTurn) configure(sessionID, option, value string) ([]acpConfigOption, error) {
	raw, err := t.proc.conn.call(t.runCtx, "session/set_config_option", map[string]any{"sessionId": sessionID, "configId": option, "value": value})
	if err != nil {
		return nil, err
	}
	var result struct {
		ConfigOptions []acpConfigOption `json:"configOptions"`
	}
	_ = json.Unmarshal(raw, &result)
	return result.ConfigOptions, nil
}

// acpOptionFailure classifies a refused model or level: Antigravity answers
// an unknown value with invalid params.
func acpOptionFailure(err error) string {
	var rpc *acpError
	if errors.As(err, &rpc) && rpc.Code == -32602 {
		return "model_not_offered"
	}
	return ""
}

type antigravityTokens struct {
	InputTokens       int64 `json:"inputTokens"`
	OutputTokens      int64 `json:"outputTokens"`
	ThoughtTokens     int64 `json:"thoughtTokens"`
	CachedReadTokens  int64 `json:"cachedReadTokens"`
	CachedWriteTokens int64 `json:"cachedWriteTokens"`
}

func (u antigravityTokens) nonzero() bool {
	return u.InputTokens > 0 || u.OutputTokens > 0 || u.ThoughtTokens > 0 || u.CachedReadTokens > 0 || u.CachedWriteTokens > 0
}

// count maps ACP usage onto TokenCount. Antigravity ACP inputTokens already
// excludes cachedReadTokens and cachedWriteTokens, while thoughtTokens are
// reported separately from outputTokens and merged into Output.
func (u antigravityTokens) count() TokenCount {
	return TokenCount{
		Input:      max(u.InputTokens, 0),
		Output:     max(u.OutputTokens, 0) + max(u.ThoughtTokens, 0),
		CacheRead:  max(u.CachedReadTokens, 0),
		CacheWrite: max(u.CachedWriteTokens, 0),
		Reasoning:  max(u.ThoughtTokens, 0),
	}
}

// handle runs on the ACP reader for every notification and agent request.
func (t *antigravityTurn) handle(frame acpFrame) {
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
	SessionUpdate string          `json:"sessionUpdate"`
	Content       json.RawMessage `json:"content"`
	Name          string          `json:"name"`
	MessageID     string          `json:"messageId"`
	ToolCallID    string          `json:"toolCallId"`
	Title         string          `json:"title"`
	Kind          string          `json:"kind"`
	Status        string          `json:"status"`
	RawInput      json.RawMessage `json:"rawInput"`
	RawOutput     json.RawMessage `json:"rawOutput"`
	Used          *int64          `json:"used,omitempty"`
	Entries       []struct {
		Content string `json:"content"`
		Status  string `json:"status"`
	} `json:"entries"`
}

// started reports the turn-started status, which carries the session: the
// checkpoint a first Run reports for its new session.
func (t *antigravityTurn) started(sessionID string, at time.Time) {
	if !t.spec.ExposeTurnStarted {
		return
	}
	reused := t.reused
	t.emit(Event{Kind: EventStatus, Status: "running", TurnID: t.turnID, SessionID: sessionID, ProcessReused: &reused, SentAt: at})
}

// resumeRefused marks an outcome whose retained session Antigravity does
// not hold.
func (t *antigravityTurn) resumeRefused(outcome Outcome) Outcome {
	outcome.ResumeRefused = true
	return outcome
}

func (t *antigravityTurn) update(params json.RawMessage, observed time.Time) {
	var envelope struct {
		SessionID string    `json:"sessionId"`
		Update    acpUpdate `json:"update"`
	}
	if json.Unmarshal(params, &envelope) != nil {
		return
	}
	update := envelope.Update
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
			// The reply is the last message, as Agent Service reads the
			// stream, so a new message replaces the output.
			t.textID = "antigravity-text-" + piRandomHex(12)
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
		toolName := antigravityToolName(update)
		callID := antigravityInvocationID(update.ToolCallID)
		// Text after a tool call is a new message.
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
			Input: antigravityInput(update.RawInput), ActivityKind: antigravityActivity(toolName, update.Kind),
		})
		t.toolResult(update, observed)
	case "tool_call_update":
		if _, terminal := antigravityTerminalStatus(update.Status); terminal {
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

func (t *antigravityTurn) toolProgress(update acpUpdate, observed time.Time) {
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
func (t *antigravityTurn) toolResult(update acpUpdate, observed time.Time) {
	if _, terminal := antigravityTerminalStatus(update.Status); !terminal {
		return
	}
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
	t.emit(Event{Kind: EventToolOutput, ObservedAt: observed, Status: antigravityToolStatus(update), InvocationID: antigravityInvocationID(update.ToolCallID), Output: output})
}

// antigravityInput normalizes Antigravity's PascalCase tool parameters into the
// canonical lowercase keys shared across runtimes while preserving the original
// fields.
func antigravityInput(raw json.RawMessage) map[string]any {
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

// antigravityTerminalStatus recognizes every ACP tool-call terminal status and
// normalizes cancellation spellings to "cancelled".
func antigravityTerminalStatus(status string) (string, bool) {
	switch status {
	case "completed", "failed", "declined":
		return status, true
	case "cancelled", "canceled":
		return "cancelled", true
	default:
		return "", false
	}
}

// antigravityToolStatus is a tool call's terminal status. run_command reports
// a command that exits non-zero as completed, with its exit code in the raw
// output.
func antigravityToolStatus(update acpUpdate) string {
	status, ok := antigravityTerminalStatus(update.Status)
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

// permission answers session/request_permission: through the Run's
// permission review when it has one, otherwise with the allow option, as
// the Runtime runs with the Agent's full local authority.
func (t *antigravityTurn) permission(frame acpFrame) {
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
	// ACP can omit the tool name and may be the only check when hooks
	// are unavailable. Check the target before any automatic approval.
	call := request.ToolCall
	tool, input := antigravityToolName(call), antigravityInput(call.RawInput)
	allow := !t.compaction && t.filePathHook(tool, input, t.spec.Dir, &call).Decision != "deny"
	if reviewer := t.spec.PermissionReviewer; allow && reviewer != nil {
		review := toolReview("antigravity", tool, call.Kind == "execute", input, t.spec.Dir)
		allow = reviewer.Review(t.runCtx, review).Decision == permission.Allow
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

// toolReview builds the permission review of one call of a Runtime that
// hands the Daemon its tool calls. A command call is reviewed as a shell
// command, from its input's "command", so the shared shell rules apply.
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

// recordTurnLink persists the mapping from native Antigravity turn keys
// written at or after this turn's transcript offset to t.turnID.
func (t *antigravityTurn) recordTurnLink(force bool) {
	t.mu.Lock()
	if !force && t.turnLinked {
		t.mu.Unlock()
		return
	}
	appDataDir := t.appDataDir
	sessionID := t.sessionID
	offset := t.transcriptOffset
	turnID := t.turnID
	t.mu.Unlock()
	if appDataDir == "" || sessionID == "" || turnID == "" {
		return
	}
	if !force {
		// ACP can stream many chunks between transcript writes.
		size := antigravityTranscriptOffset(appDataDir, sessionID)
		t.mu.Lock()
		if t.turnLinked || t.sessionID != sessionID || t.turnID != turnID || size == t.transcriptSizeChecked {
			t.mu.Unlock()
			return
		}
		t.transcriptSizeChecked = size
		t.mu.Unlock()
	}
	if recorded, err := runtimehistory.RecordAntigravityTurn(appDataDir, sessionID, turnID, offset); err == nil && recorded {
		t.mu.Lock()
		t.turnLinked = true
		t.mu.Unlock()
	}
}

// antigravityToolName is the tool's own name, such as run_command, falling back
// to the ACP kind rather than update.Title, which can contain unredacted raw
// command lines or sensitive arguments.
func antigravityToolName(update acpUpdate) string {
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

// antigravityActivity maps an ACP tool call to the Runtime-neutral class,
// checking qualified MCP tool names first so browser MCP calls classify as
// browse even when ACP reports a generic kind.
func antigravityActivity(toolName, kind string) string {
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
	}
	if slices.Contains(antigravityFileTools, toolName) {
		return ActivityFileChange
	}
	if namedKind, ok := antigravityToolActivities[toolName]; ok {
		return namedKind
	}
	return ActivityTool
}

func antigravityInvocationID(native string) string {
	sum := sha256.Sum256([]byte(native))
	return "antigravity-call-" + hex.EncodeToString(sum[:])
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

// acpMCPServers turns the Operation's {"mcpServers":{...}} document into
// ACP's server list: stdio servers with name/value environment pairs, and
// HTTP servers with name/value headers.
func acpMCPServers(config json.RawMessage) ([]any, error) {
	_, servers, ok := decodeMCPDocument(config)
	if !ok {
		return nil, errors.New("MCP configuration must be an object with an mcpServers object")
	}
	names := make([]string, 0, len(servers))
	for name := range servers {
		names = append(names, name)
	}
	sort.Strings(names)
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

const antigravityTranscriptMaxScanBytes = 64 << 20

func antigravityAppDataDir(runtimeHome string, env map[string]string) string {
	if clean := cleanAntigravityRuntimeHome(runtimeHome); clean != "" {
		return localworkspace.AntigravityAppDataDir(clean)
	}
	return localworkspace.AntigravityUserAppDataDir(env)
}

func antigravityTranscriptOffset(appDataDir, sessionID string) int64 {
	file, info, err := runtimehistory.OpenAntigravityTranscript(appDataDir, sessionID)
	if err != nil {
		return 0
	}
	_ = file.Close()
	if info.Size() < 0 {
		return 0
	}
	return info.Size()
}

func countAntigravityTurnCheckpoints(appDataDir, sessionID string, startOffset int64) int64 {
	file, info, err := runtimehistory.OpenAntigravityTranscript(appDataDir, sessionID)
	if err != nil {
		return 0
	}
	defer file.Close()
	size := info.Size()
	if size <= 0 {
		return 0
	}
	if startOffset < 0 || size < startOffset {
		startOffset = 0
	}
	remaining := size - startOffset
	if remaining <= 0 {
		return 0
	}
	if remaining > antigravityTranscriptMaxScanBytes {
		remaining = antigravityTranscriptMaxScanBytes
	}
	if startOffset > 0 {
		if _, err := file.Seek(startOffset, io.SeekStart); err != nil {
			return 0
		}
	}
	reader := bufio.NewReader(io.LimitReader(file, remaining))
	var count int64
	for {
		line, readErr := reader.ReadBytes('\n')
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			var entry struct {
				Type   string `json:"type"`
				Status string `json:"status"`
			}
			if json.Unmarshal(trimmed, &entry) == nil && entry.Type == "CHECKPOINT" &&
				(entry.Status == "" || entry.Status == "DONE" || entry.Status == "CORTEX_STEP_STATUS_DONE") {
				count++
			}
		}
		if readErr != nil {
			break
		}
	}
	return count
}
