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
	"strings"
	"time"
	"unicode"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/runtimehistory"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const antigravityDefaultModel = "antigravity-default"

var (
	antigravityHookEndpointFunc = AntigravitySharedHookEndpoint
	antigravityBeforeWakePrompt func()
	antigravityOnSteerQueued    func()
)

// antigravityQuietWindow is how long a session with no open tool call must
// stay silent before a background continuation counts as finished. Tests lower it.
var antigravityQuietWindow = 15 * time.Second

// antigravityBackgroundLimit bounds background continuation wait. Tests lower it.
var antigravityBackgroundLimit = 30 * time.Minute

const (
	antigravityWriteGuide = "For workspace files, use write_file or edit_file with a Path relative to the current working directory. Linger resolves it before execution. Do not copy the workspace hash into the path."
	antigravityExitWait   = acpExitWait
	antigravityTermWait   = acpTermWait
	antigravityGroupWait  = acpGroupWait
	antigravityPipeDrain  = acpPipeDrain
)

func antigravityTreeGone(cmd *exec.Cmd, budget time.Duration) bool {
	return acpTreeGone(cmd, budget)
}

// antigravityAPIKeyEnv are the variables Antigravity reads a Gemini API key
// from when the Google sign-in is absent.
var antigravityAPIKeyEnv = []string{"GEMINI_API_KEY", "GOOGLE_API_KEY"}

func antigravityHasAPIKey(env map[string]string) bool {
	for _, key := range antigravityAPIKeyEnv {
		if strings.TrimSpace(localworkspace.EnvLookup(env, key)) != "" {
			return true
		}
	}
	return false
}

// acpOpenSession runs open; when Antigravity reports that it needs
// authentication and the environment carries a Gemini API key, it selects the
// API-key method once and runs open again.
func acpOpenSession(ctx context.Context, conn *acpConn, env map[string]string, open func() (json.RawMessage, error)) (json.RawMessage, error) {
	raw, err := open()
	if !acpNeedsAuth(err) || !antigravityHasAPIKey(env) {
		return raw, err
	}
	if _, authErr := conn.call(ctx, "authenticate", map[string]any{"methodId": "gemini-api-key"}); authErr != nil {
		return nil, err
	}
	return open()
}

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

func antigravityResolveProgram(program string) (string, error) {
	if program == "" {
		program = "agy"
	}
	if filepath.IsAbs(program) {
		return program, nil
	}
	return exec.LookPath(program)
}

func startACP(inv Invocation, dir string, logger *slog.Logger, handle func(acpFrame), extraArgs ...string) (*acpProcess, error) {
	args := append([]string{"acp"}, extraArgs...)
	return startACPProcess(inv, args, dir, "antigravity", "Antigravity", logger, handle)
}

var antigravityACPDialect = &acpDialect{
	CheckTool: func(t *acpTurn, call acpUpdate) bool {
		// ACP may be the only check when native hooks are unavailable.
		return t.filePathHook(acpToolName(call), acpInput(call.RawInput), t.spec.Dir, &call).Decision != "deny"
	},
	ID:                     "antigravity",
	DisplayName:            "Antigravity",
	DefaultModel:           antigravityDefaultModel,
	TurnIDPrefix:           "antigravity-turn-",
	TextIDPrefix:           "antigravity-text-",
	CallIDPrefix:           "antigravity-call-",
	RequireActivityOrUsage: true,
	Residents:              antigravityResidents,
	ResidentKey:            antigravityResidentKey,
	ResolveProgram: func(profile Profile) (string, error) {
		return antigravityResolveProgram(profile.Program)
	},
	PrepareLaunch: func(spec RunSpec, profile Profile) ([]string, *AntigravityHookEndpoint, string, string, string, error) {
		hookEP, hookArgs := antigravityHookConfig(profile.Logger)
		extraArgs, err := antigravityLaunchArgs(spec.RuntimeHome, hookArgs)
		if err != nil {
			return nil, nil, "", "", "", err
		}
		hookDir := ""
		if hookEP != nil {
			hookDir = hookEP.Dir()
		}
		cleanHome := cleanAntigravityRuntimeHome(spec.RuntimeHome)
		storeRoot := antigravityAppDataDir(spec.RuntimeHome, profile.Env)
		return append([]string{"acp"}, extraArgs...), hookEP, hookDir, cleanHome, storeRoot, nil
	},
	AuthFingerprint: localworkspace.AntigravityAuthFingerprint,
	OpenCall:        acpOpenSession,
	WarmPrestart: func(ctx context.Context, proc *acpProcess, env map[string]string, dir string) error {
		_, err := acpOpenSession(ctx, proc.conn, env, func() (json.RawMessage, error) {
			return proc.conn.call(ctx, "session/list", map[string]any{"cwd": dir})
		})
		if err != nil {
			if acpNeedsAuth(err) {
				return errors.New("Antigravity sign-in is required")
			}
			return fmt.Errorf("warm Antigravity pre-start: %w", err)
		}
		return nil
	},
	PrepareSessionParams: func(params map[string]any, systemPrompt string, force bool) {
		if force || systemPrompt != "" {
			params["_meta"] = map[string]any{
				"antigravity": map[string]any{
					"systemPrompt": map[string]any{"append": systemPrompt},
				},
			}
		}
	},
	BeginCompactionWatch: func(t *acpTurn, sessionID string) func() *int64 {
		appDataDir := antigravityAppDataDir(t.spec.RuntimeHome, t.profile.Env)
		startOffset := antigravityTranscriptOffset(appDataDir, sessionID)
		t.mu.Lock()
		t.appDataDir = appDataDir
		t.transcriptOffset = startOffset
		t.transcriptSizeChecked = startOffset
		t.turnLinked = false
		t.mu.Unlock()
		return func() *int64 {
			c := countAntigravityTurnCheckpoints(appDataDir, sessionID, startOffset)
			return &c
		}
	},
}

func newAntigravityRuntime(profile Profile) Runtime {
	return newACPRuntime(profile, antigravityACPDialect)
}

// recordTurnLink persists the mapping from native Antigravity turn keys
// written at or after this turn's transcript offset to t.turnID.
func (t *acpTurn) recordTurnLink(force bool) {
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

type antigravitySteer = acpSteer
type antigravityTurn = acpTurn

func antigravityActivity(toolName, kind string) string { return acpActivity(toolName, kind, nil) }

type antigravityTokens = acpTokens

func antigravityPromptHash(prompt string) string { return acpPromptHash(prompt) }

func antigravityInput(raw json.RawMessage) map[string]any { return acpInput(raw) }

func antigravityToolStatus(update acpUpdate) string { return acpToolStatus(update) }

func antigravityInvocationID(native string) string {
	sum := sha256.Sum256([]byte(native))
	return "antigravity-call-" + hex.EncodeToString(sum[:])
}

func newAntigravityTurn(
	runCtx context.Context, cancel context.CancelFunc, profile Profile, spec RunSpec, proc *acpProcess,
	reused, adopted bool, fence releaseFence, parkShape *acpShape,
) *acpTurn {
	return newACPTurn(runCtx, cancel, profile, spec, proc, antigravityACPDialect, reused, adopted, fence, parkShape)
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

func (t *acpTurn) filePathHook(tool string, args map[string]any, dir string, acp *acpUpdate) AntigravityHookResponse {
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

func (t *acpTurn) onHook(hookCtx context.Context, req AntigravityHookRequest) AntigravityHookResponse {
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
