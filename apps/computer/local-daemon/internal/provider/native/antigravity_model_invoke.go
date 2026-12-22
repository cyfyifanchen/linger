package native

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	antigravityModelInvokeMaxBuffer = modelSessionMaxBuffer
	antigravityModelPartialBytes    = modelSessionPartialBytes
	antigravityModelBlankRun        = modelSessionBlankRun
	// antigravityMaxInternalAgentSteps allows one accidental denied tool call
	// on Turn 1 plus one clean recovery answer on Turn 2, aborting before a
	// third internal LLM turn can burn tokens.
	antigravityMaxInternalAgentSteps = 2
	// antigravityMaxInternalToolSteps caps denied tool steps within a single
	// turn, guarding against Turn-1 parallel tool storms and any CLI version
	// that omits or renames agent_response steps.
	antigravityMaxInternalToolSteps = 8
)

// AntigravityModelInvokeOptions configures one stateless headless Antigravity
// model invocation via `agy --input-format text --output-format stream-json`.
type AntigravityModelInvokeOptions struct {
	WorkDir        string
	ScratchDir     string
	Instructions   string
	Input          string
	Model          string
	Effort         string
	MaxOutputChars int
	// OnDelta, when non-nil, receives streamed reply text deltas as Antigravity
	// emits them.
	OnDelta func(string)
}

type antigravityPrintEvent struct {
	Event          string                  `json:"event"`
	ConversationID string                  `json:"conversation_id"`
	Init           *antigravityPrintInit   `json:"init"`
	StepUpdate     *antigravityPrintStep   `json:"step_update"`
	Result         *antigravityPrintResult `json:"result"`
}

type antigravityPrintInit struct {
	Model string `json:"model"`
}

type antigravityPrintUsage struct {
	InputTokens      int64 `json:"input_tokens"`
	OutputTokens     int64 `json:"output_tokens"`
	ThinkingTokens   int64 `json:"thinking_tokens"`
	CacheReadTokens  int64 `json:"cache_read_tokens"`
	CacheWriteTokens int64 `json:"cache_write_tokens"`
	TotalTokens      int64 `json:"total_tokens"`
}

func (u antigravityPrintUsage) nonzero() bool {
	return u.InputTokens > 0 || u.OutputTokens > 0 || u.ThinkingTokens > 0 || u.CacheReadTokens > 0 || u.CacheWriteTokens > 0
}

func (u antigravityPrintUsage) add(other antigravityPrintUsage) antigravityPrintUsage {
	return antigravityPrintUsage{
		InputTokens:      u.InputTokens + max(other.InputTokens, 0),
		OutputTokens:     u.OutputTokens + max(other.OutputTokens, 0),
		ThinkingTokens:   u.ThinkingTokens + max(other.ThinkingTokens, 0),
		CacheReadTokens:  u.CacheReadTokens + max(other.CacheReadTokens, 0),
		CacheWriteTokens: u.CacheWriteTokens + max(other.CacheWriteTokens, 0),
		TotalTokens:      u.TotalTokens + max(other.TotalTokens, 0),
	}
}

// count maps `agy --output-format stream-json` usage onto TokenCount.
// Unlike ACP, stream-json output_tokens already includes thinking_tokens,
// while input_tokens excludes cache_read_tokens and cache_write_tokens.
func (u antigravityPrintUsage) count() TokenCount {
	out := max(u.OutputTokens, 0)
	return TokenCount{
		Input:      max(u.InputTokens, 0),
		Output:     out,
		CacheRead:  max(u.CacheReadTokens, 0),
		CacheWrite: max(u.CacheWriteTokens, 0),
		Reasoning:  min(max(u.ThinkingTokens, 0), out),
	}
}

// totalInputTokens returns the full prompt size including cached tokens.
func (u antigravityPrintUsage) totalInputTokens() int64 {
	return max(u.InputTokens, 0) + max(u.CacheReadTokens, 0) + max(u.CacheWriteTokens, 0)
}

func (u antigravityPrintUsage) totalBilled() int64 {
	return u.totalInputTokens() + max(u.OutputTokens, 0)
}

// reconcileAntigravityUsage selects between a reported result usage and the
// deduplicated sum of per-step usages, preferring stepSum when result.usage is
// absent, under-reports multi-step token consumption, or drops thinking tokens
// on a billed-total tie.
func reconcileAntigravityUsage(reported *antigravityPrintUsage, stepSum antigravityPrintUsage) antigravityPrintUsage {
	if reported == nil || !reported.nonzero() {
		return stepSum
	}
	if stepSum.nonzero() {
		stepBilled := stepSum.totalBilled()
		reportedBilled := reported.totalBilled()
		if stepBilled > reportedBilled || (stepBilled == reportedBilled && stepSum.ThinkingTokens > reported.ThinkingTokens) {
			return stepSum
		}
	}
	return *reported
}

type antigravityPrintStep struct {
	StepIndex *int                   `json:"step_index"`
	State     string                 `json:"state"`
	StepType  string                 `json:"step_type"`
	TextDelta string                 `json:"text_delta"`
	ToolName  string                 `json:"tool_name"`
	Usage     *antigravityPrintUsage `json:"usage"`
}

type antigravityPrintResult struct {
	ConversationID string                 `json:"conversation_id"`
	Status         string                 `json:"status"`
	Response       string                 `json:"response"`
	Error          string                 `json:"error"`
	FinishedReason string                 `json:"finished_reason"`
	Usage          *antigravityPrintUsage `json:"usage"`
}

// antigravityPrintEffort maps a requested reasoning effort onto the flag values
// accepted by `agy --effort` (low|medium|high|xhigh|max).
func antigravityPrintEffort(effort string) string {
	switch strings.ToLower(strings.TrimSpace(effort)) {
	case "":
		return ""
	case "none", "minimal", "low":
		return "low"
	case "medium":
		return "medium"
	case "high":
		return "high"
	case "xhigh":
		return "xhigh"
	case "max":
		return "max"
	default:
		return ""
	}
}

func antigravityModelPrompt(instructions, input string) string {
	if instructions == "" {
		return input
	}
	return instructions + "\n\n<input>\n" + input + "\n</input>\n"
}

const antigravityGeminiProviderSettings = `{"modelProvider":"gemini"}`

// antigravityAPIKeyEnvMap returns a shallow copy of env with GEMINI_API_KEY
// populated from GOOGLE_API_KEY when GEMINI_API_KEY is unset, matching
// headless `agy --settings '{"modelProvider":"gemini"}'` requirements.
func antigravityAPIKeyEnvMap(env map[string]string) map[string]string {
	cloned := maps.Clone(env)
	if cloned == nil {
		cloned = map[string]string{}
	}
	key := strings.TrimSpace(localworkspace.EnvLookup(cloned, "GEMINI_API_KEY"))
	if key == "" {
		key = strings.TrimSpace(localworkspace.EnvLookup(cloned, "GOOGLE_API_KEY"))
	}
	if key != "" {
		maps.DeleteFunc(cloned, func(k, _ string) bool {
			return strings.EqualFold(k, "GEMINI_API_KEY")
		})
		cloned["GEMINI_API_KEY"] = key
	}
	return cloned
}

func antigravityPrintArgs(geminiDir, logFile, hooksDir, inputFormat, model, effort string, apiKeyFallback bool) []string {
	args := []string{
		"--gemini_dir", geminiDir,
		"--log-file", logFile,
		"--add-dir", hooksDir,
		"--input-format", inputFormat,
		"--output-format", "stream-json",
		"--disable-slash-commands",
	}
	if apiKeyFallback {
		args = append(args, "--settings", antigravityGeminiProviderSettings)
	}
	if model != "" && model != antigravityDefaultModel {
		args = append(args, "--model", model)
	}
	if cliEffort := antigravityPrintEffort(effort); cliEffort != "" {
		args = append(args, "--effort", cliEffort)
	}
	return args
}

func writeAntigravityModelInvokeHooks(hooksDir, daemonExecutable string) error {
	agentsDir := filepath.Join(hooksDir, ".agents")
	if err := privatefs.EnsureDir(hooksDir); err != nil {
		return err
	}
	if err := privatefs.EnsureDir(agentsDir); err != nil {
		return err
	}
	hooksFile := filepath.Join(agentsDir, "hooks.json")
	doc := map[string]any{
		"linger-model-invoke": map[string]any{
			"PreToolUse": []any{
				map[string]any{
					"matcher": "*",
					"hooks": []any{map[string]any{
						"type":    "command",
						"command": antigravityHookCommand(daemonExecutable, antigravityHookDenyToolsArg),
						"timeout": 10,
					}},
				},
			},
		},
	}
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	if err := privatefs.WriteFile(hooksFile, append(encoded, '\n'), true); err != nil {
		return err
	}
	return sealAntigravityHookDir(hooksDir, agentsDir, hooksFile)
}

// antigravityStderrMonitor keeps a bounded stderr tail and triggers onAuth
// immediately if headless `agy` attempts an interactive OAuth login flow.
type antigravityStderrMonitor struct {
	tail          *errorTail
	mu            sync.Mutex
	line          []byte
	authTriggered bool
	onAuth        func()
}

func newAntigravityStderrMonitor(onAuth func()) *antigravityStderrMonitor {
	return &antigravityStderrMonitor{
		tail:   newErrorTail(nil, defaultStderrTail),
		onAuth: onAuth,
	}
}

func (m *antigravityStderrMonitor) Write(p []byte) (int, error) {
	_, _ = m.tail.Write(p)
	var trigger func()
	m.mu.Lock()
	if !m.authTriggered {
		for _, b := range p {
			if b == '\n' {
				if antigravityLooksLikeAuthPrompt(string(m.line)) {
					m.authTriggered = true
					trigger = m.onAuth
					m.line = m.line[:0]
					break
				}
				m.line = m.line[:0]
				continue
			}
			if len(m.line) < 1024 {
				m.line = append(m.line, b)
			}
		}
		if !m.authTriggered && antigravityLooksLikeAuthPrompt(string(m.line)) {
			m.authTriggered = true
			trigger = m.onAuth
		}
	}
	m.mu.Unlock()
	if trigger != nil {
		trigger()
	}
	return len(p), nil
}

func (m *antigravityStderrMonitor) sawAuthPrompt() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.authTriggered
}

func (m *antigravityStderrMonitor) text() string {
	return strings.TrimSpace(m.tail.Tail())
}

func antigravityLooksLikeAuthPrompt(text string) bool {
	lower := strings.ToLower(text)
	return strings.Contains(lower, "authentication required") ||
		strings.Contains(lower, "please visit the url to log in") ||
		strings.Contains(lower, "accounts.google.com/o/oauth2/auth")
}

var antigravityPrintResidents = newResidentTable[*antigravityPrintProcess]("antigravity_print")

type antigravityPrintProcess struct {
	res    residency
	pid    int
	cmd    *exec.Cmd
	stdin  *os.File
	stdout *os.File
	stderr *antigravityStderrMonitor
	exited chan struct{}
	cancel context.CancelFunc

	terminateOnce sync.Once
	terminateCh   chan struct{}

	waitMu  sync.Mutex
	waitErr error

	releaseOnce sync.Once
	releaseTemp func() error
}

func startAntigravityPrintProcess(
	inv Invocation,
	dir string,
	logger *slog.Logger,
	args []string,
	onAuth func(),
) (*antigravityPrintProcess, error) {
	stdinRead, stdinWrite, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	stdoutRead, stdoutWrite, err := os.Pipe()
	if err != nil {
		_ = stdinRead.Close()
		_ = stdinWrite.Close()
		return nil, err
	}
	procCtx, cancel := context.WithCancel(context.Background())
	stderr := newAntigravityStderrMonitor(func() {
		cancel()
		if onAuth != nil {
			onAuth()
		}
	})
	cmd := ownedCommand(procCtx, inv, args...)
	cmd.Dir = dir
	cmd.WaitDelay = antigravityPipeDrain
	cmd.Stdin, cmd.Stdout, cmd.Stderr = stdinRead, stdoutWrite, stderr
	startErr := process.Start(cmd)
	_ = stdinRead.Close()
	_ = stdoutWrite.Close()
	if startErr != nil {
		cancel()
		_ = stdinWrite.Close()
		_ = stdoutRead.Close()
		return nil, fmt.Errorf("Antigravity could not be started: %w", ExplainExecError(startErr))
	}
	if logger != nil {
		logRuntimeLaunch(logger, "antigravity", "print", cmd)
	}
	pid := 0
	if cmd.Process != nil {
		pid = cmd.Process.Pid
	}
	p := &antigravityPrintProcess{
		pid:         pid,
		cmd:         cmd,
		stdin:       stdinWrite,
		stdout:      stdoutRead,
		stderr:      stderr,
		exited:      make(chan struct{}),
		cancel:      cancel,
		terminateCh: make(chan struct{}),
	}
	go func() {
		waitErr := cmd.Wait()
		p.waitMu.Lock()
		p.waitErr = waitErr
		p.waitMu.Unlock()
		close(p.exited)
	}()
	return p, nil
}

func (p *antigravityPrintProcess) residency() *residency { return &p.res }

func (p *antigravityPrintProcess) residentAttrs() []any { return []any{"pid", p.pid} }

func (p *antigravityPrintProcess) alive() bool {
	return !p.res.isStopping() && !p.gone()
}

func (p *antigravityPrintProcess) exitError() error {
	p.waitMu.Lock()
	defer p.waitMu.Unlock()
	return p.waitErr
}

func (p *antigravityPrintProcess) gone() bool {
	select {
	case <-p.exited:
		return true
	default:
		return false
	}
}

func (p *antigravityPrintProcess) escalateTerminate() {
	p.terminateOnce.Do(func() {
		if p.terminateCh != nil {
			close(p.terminateCh)
		}
		go func() { _ = p.stdin.Close() }()
		go func() { _ = p.stdout.Close() }()
		_ = process.Signal(p.cmd, syscall.SIGTERM)
	})
}

func (p *antigravityPrintProcess) stop() bool {
	return p.res.stop(p.stopTree)
}

func (p *antigravityPrintProcess) terminate() bool {
	p.escalateTerminate()
	return p.res.stop(p.terminateTree)
}

func (p *antigravityPrintProcess) stopTree() bool {
	go func() { _ = p.stdin.Close() }()
	if !waitDoneOrChannel(p.exited, p.terminateCh, antigravityExitWait) {
		_ = process.Signal(p.cmd, syscall.SIGTERM)
		if !acpWait(p.exited, antigravityTermWait) {
			_ = process.Signal(p.cmd, syscall.SIGKILL)
			go func() { _ = p.stdout.Close() }()
			<-p.exited
		}
	}
	if !antigravityTreeGone(p.cmd, 100*time.Millisecond) {
		_ = process.Signal(p.cmd, syscall.SIGKILL)
	}
	confirmed := antigravityTreeGone(p.cmd, antigravityGroupWait)
	_ = p.stdout.Close()
	if !confirmed {
		return false
	}
	p.release()
	return true
}

// terminateTree ends an active-turn Antigravity print process immediately on
// cancellation, output overflow, or tool-loop abort: it closes stdin and
// stdout and sends SIGTERM right away instead of waiting on stdin EOF.
func (p *antigravityPrintProcess) terminateTree() bool {
	p.escalateTerminate()
	if !acpWait(p.exited, antigravityTermWait) {
		_ = process.Signal(p.cmd, syscall.SIGKILL)
		<-p.exited
	}
	if !antigravityTreeGone(p.cmd, 100*time.Millisecond) {
		_ = process.Signal(p.cmd, syscall.SIGKILL)
	}
	confirmed := antigravityTreeGone(p.cmd, antigravityGroupWait)
	_ = p.stdout.Close()
	if !confirmed {
		return false
	}
	p.release()
	return true
}

func (p *antigravityPrintProcess) release() {
	p.releaseOnce.Do(func() {
		if p.cancel != nil {
			p.cancel()
		}
		process.Release(p.cmd)
		if p.releaseTemp != nil {
			_ = p.releaseTemp()
		}
	})
}

func antigravityPrintErrorFailure(errText, stderrText string, sawAuthPrompt bool) (code, message string, diag RuntimeFailureDiagnostics) {
	if sawAuthPrompt || antigravityLooksLikeAuthPrompt(errText) || antigravityLooksLikeAuthPrompt(stderrText) {
		return "authentication_required", "Antigravity sign-in is required", RuntimeFailureDiagnostics{}
	}
	primary := strings.TrimSpace(errText)
	if primary == "" {
		primary = strings.TrimSpace(stderrText)
	}
	if apiErr, ok := decodeAPIErrorData([]byte(primary)); ok {
		code, diag = ClassifyStructuredAPIError(apiErr)
		return code, primary, diag
	}
	if apiErr, ok := ParseStructuredAPIError(primary); ok {
		code, diag = ClassifyStructuredAPIError(apiErr)
		return code, primary, diag
	}
	if stderrText != "" && stderrText != primary {
		if apiErr, ok := decodeAPIErrorData([]byte(stderrText)); ok {
			code, diag = ClassifyStructuredAPIError(apiErr)
			return code, primary, diag
		}
		if apiErr, ok := ParseStructuredAPIError(stderrText); ok {
			code, diag = ClassifyStructuredAPIError(apiErr)
			return code, primary, diag
		}
	}
	evidence := strings.ToLower(primary + "\n" + stderrText)
	switch {
	case strings.Contains(evidence, "invalid model selection"),
		strings.Contains(evidence, "not recognized as a known model"),
		strings.Contains(evidence, "unknown model"):
		return "model_not_offered", primary, RuntimeFailureDiagnostics{}
	case strings.Contains(evidence, "authentication failed"),
		strings.Contains(evidence, "unauthenticated"),
		strings.Contains(evidence, "please sign in"),
		strings.Contains(evidence, "not logged in"):
		return "authentication_required", "Antigravity sign-in is required", RuntimeFailureDiagnostics{}
	case strings.Contains(evidence, "context length"),
		strings.Contains(evidence, "prompt is too long"),
		strings.Contains(evidence, "token limit"):
		return "context_too_long", primary, RuntimeFailureDiagnostics{}
	case strings.Contains(evidence, "flag provided but not defined"),
		strings.Contains(evidence, "unknown flag"),
		strings.Contains(evidence, "unrecognized option"):
		return "protocol_incompatible", primary, RuntimeFailureDiagnostics{}
	}
	return "", primary, RuntimeFailureDiagnostics{}
}

func extractAntigravityResultOutput(result *antigravityPrintResult, streamed string) (string, error) {
	if strings.TrimSpace(result.Response) != "" {
		return result.Response, nil
	}
	if strings.TrimSpace(streamed) != "" {
		return streamed, nil
	}
	return "", errors.New("Antigravity ended the turn without a model response")
}

type antigravityTurnStream struct {
	model            string
	streamed         string
	overflowed       bool
	toolLoopExceeded bool
	agentSteps       int
	toolSteps        int
	stepUsage        antigravityPrintUsage
	finalResult      *antigravityPrintResult
}

func readAntigravityTurnStream(
	reader *bufio.Reader,
	logger *slog.Logger,
	maxOutputChars int,
	stopOnResult bool,
	onDelta func(string),
	onStop func(),
) antigravityTurnStream {
	if logger == nil {
		logger = slog.Default()
	}
	var (
		out                antigravityTurnStream
		tracker            = newOutputLimitTracker(antigravityModelInvokeMaxBuffer, maxOutputChars, antigravityModelBlankRun)
		seenAgentSteps     = make(map[int]struct{})
		seenToolSteps      = make(map[int]struct{})
		stepUsageByIndex   = make(map[int]antigravityPrintUsage)
		stepUsageOrder     []int
		unindexedStepUsage antigravityPrintUsage
		unindexedAgentDone int
		unindexedAgentOpen bool
		unindexedToolSteps int
		unindexedToolOpen  bool
		lastTool           string
	)
	agentStepsCount := func() int {
		n := len(seenAgentSteps) + unindexedAgentDone
		if unindexedAgentOpen {
			n++
		}
		return n
	}
	for {
		line, oversized, readErr := readModelStreamLine(reader, modelStreamMaxLineBytes)
		if oversized {
			logger.Warn("antigravity.output_limited", "stage", "frame", "max_bytes", modelStreamMaxLineBytes)
			out.overflowed = true
			if onStop != nil {
				onStop()
			}
			break
		}
		if len(line) > 0 {
			var ev antigravityPrintEvent
			if json.Unmarshal(line, &ev) == nil {
				switch ev.Event {
				case "init":
					if ev.Init != nil && strings.TrimSpace(ev.Init.Model) != "" {
						out.model = strings.TrimSpace(ev.Init.Model)
					}
				case "step_update":
					if ev.StepUpdate != nil {
						if ev.StepUpdate.Usage != nil && ev.StepUpdate.Usage.nonzero() {
							if ev.StepUpdate.StepIndex != nil {
								stepIdx := *ev.StepUpdate.StepIndex
								if _, exists := stepUsageByIndex[stepIdx]; !exists {
									stepUsageOrder = append(stepUsageOrder, stepIdx)
								}
								stepUsageByIndex[stepIdx] = *ev.StepUpdate.Usage
							} else {
								unindexedStepUsage = unindexedStepUsage.add(*ev.StepUpdate.Usage)
							}
						}
						stepType := strings.TrimSpace(ev.StepUpdate.StepType)
						toolName := strings.TrimSpace(ev.StepUpdate.ToolName)
						state := strings.TrimSpace(ev.StepUpdate.State)
						if strings.EqualFold(stepType, "agent_response") {
							unindexedToolOpen = false
							if ev.StepUpdate.StepIndex != nil {
								seenAgentSteps[*ev.StepUpdate.StepIndex] = struct{}{}
							} else if strings.EqualFold(state, "DONE") || strings.EqualFold(state, "ERROR") {
								unindexedAgentDone++
								unindexedAgentOpen = false
							} else {
								unindexedAgentOpen = true
							}
						}
						addedToolStep := false
						if strings.EqualFold(stepType, "tool") ||
							strings.EqualFold(stepType, "tool_call") ||
							strings.EqualFold(stepType, "finish") ||
							toolName != "" {
							if unindexedAgentOpen {
								unindexedAgentDone++
								unindexedAgentOpen = false
							}
							if ev.StepUpdate.StepIndex != nil {
								stepIdx := *ev.StepUpdate.StepIndex
								if _, exists := seenToolSteps[stepIdx]; !exists {
									seenToolSteps[stepIdx] = struct{}{}
									addedToolStep = true
								}
							} else {
								isTerminal := strings.EqualFold(state, "DONE") || strings.EqualFold(state, "ERROR")
								if isTerminal {
									if !unindexedToolOpen {
										unindexedToolSteps++
										addedToolStep = true
									}
									unindexedToolOpen = false
								} else {
									if !unindexedToolOpen || (toolName != "" && toolName != lastTool) {
										unindexedToolSteps++
										addedToolStep = true
									}
									unindexedToolOpen = true
								}
							}
							if toolName != "" {
								lastTool = toolName
							} else {
								lastTool = stepType
							}
						}
						agentSteps := agentStepsCount()
						toolSteps := len(seenToolSteps) + unindexedToolSteps
						if agentSteps > antigravityMaxInternalAgentSteps ||
							(agentSteps >= antigravityMaxInternalAgentSteps && addedToolStep) ||
							toolSteps > antigravityMaxInternalToolSteps {
							logger.Warn(
								"antigravity.tool_loop_aborted",
								"agent_steps", agentSteps,
								"tool_steps", toolSteps,
								"last_tool", lastTool,
							)
							out.toolLoopExceeded = true
							if onStop != nil {
								onStop()
							}
							break
						}
						if delta := ev.StepUpdate.TextDelta; delta != "" {
							size := tracker.buf.Len() + len(delta)
							if tracker.observe(delta) {
								logger.Warn("antigravity.output_limited", "stage", "stream", "bytes", size, "chars", tracker.runes,
									"max_output_chars", maxOutputChars, "blank_limit_reached", tracker.blankStop)
								out.overflowed = true
								if onStop != nil {
									onStop()
								}
							} else if onDelta != nil {
								onDelta(delta)
							}
						}
					}
				case "result":
					if ev.Result != nil {
						out.finalResult = ev.Result
					}
				}
			}
		}
		if out.overflowed || out.toolLoopExceeded || (stopOnResult && out.finalResult != nil) || readErr != nil {
			break
		}
	}
	for _, idx := range stepUsageOrder {
		out.stepUsage = out.stepUsage.add(stepUsageByIndex[idx])
	}
	out.stepUsage = out.stepUsage.add(unindexedStepUsage)
	out.agentSteps = agentStepsCount()
	out.toolSteps = len(seenToolSteps) + unindexedToolSteps
	out.streamed = tracker.text()
	return out
}

func antigravityResultTooLarge(logger *slog.Logger, output string, maxChars int) bool {
	if len(output) <= antigravityModelInvokeMaxBuffer && (maxChars <= 0 || utf8.RuneCountInString(output) <= maxChars) {
		return false
	}
	logger.Warn("antigravity.output_limited", "stage", "result", "bytes", len(output),
		"chars", utf8.RuneCountInString(output), "max_output_chars", maxChars)
	return true
}

// InvokeAntigravityModel runs one stateless, tool-disabled headless Antigravity
// prompt against an isolated temporary Gemini directory without touching the
// user's ~/.gemini/antigravity-cli store. All tools are denied via a sealed
// PreToolUse hook and internal multi-step loops are bounded deterministically.
func InvokeAntigravityModel(
	ctx context.Context,
	profile Profile,
	opts AntigravityModelInvokeOptions,
) (outcome Outcome, reportedModel string, err error) {
	outcome, reportedModel, sawAuth, err := invokeAntigravityModelAttempt(ctx, profile, opts, false)
	if err == nil && sawAuth && ctx.Err() == nil && outcome.ExitConfirmed && antigravityHasAPIKey(profile.Env) {
		retryOpts := opts
		retryOpts.ScratchDir = filepath.Join(opts.ScratchDir, "api-key-retry")
		retryProfile := profile
		retryProfile.Env = antigravityAPIKeyEnvMap(profile.Env)
		outcome, reportedModel, _, err = invokeAntigravityModelAttempt(ctx, retryProfile, retryOpts, true)
	}
	return outcome, reportedModel, err
}

func invokeAntigravityModelAttempt(
	ctx context.Context,
	profile Profile,
	opts AntigravityModelInvokeOptions,
	apiKeyFallback bool,
) (outcome Outcome, reportedModel string, sawAuth bool, err error) {
	started := time.Now()
	program, err := antigravityResolveProgram(profile.Program)
	if err != nil {
		return Outcome{}, "", false, err
	}
	if localworkspace.AntigravityUserAppDataDir(profile.Env) == "" && !antigravityHasAPIKey(profile.Env) {
		return Outcome{}, "", false, errors.New("Antigravity background call requires HOME or Gemini API key")
	}
	homeBase := filepath.Join(opts.ScratchDir, "antigravity-home")
	geminiDir, logFile, err := prepareAntigravityIsolatedDir(homeBase, profile.Env, true)
	if err != nil {
		return Outcome{}, "", false, err
	}
	failed := func(code, message string) Outcome {
		return Outcome{
			Status:       statusFailed,
			FailureCode:  code,
			Error:        message,
			PublicDetail: message,
			ElapsedMs:    time.Since(started).Milliseconds(),
		}
	}

	daemonExe, err := os.Executable()
	if err != nil {
		return Outcome{}, "", false, fmt.Errorf("locate Daemon executable for Antigravity model invoke hooks: %w", err)
	}
	hooksDir := filepath.Join(opts.ScratchDir, "antigravity-hooks")
	if err := writeAntigravityModelInvokeHooks(hooksDir, daemonExe); err != nil {
		unlockAntigravityHookDir(hooksDir)
		return Outcome{}, "", false, err
	}
	if resolved, evalErr := filepath.EvalSymlinks(hooksDir); evalErr == nil && resolved != "" {
		hooksDir = resolved
	}
	var releaseTemp func() error
	if profile.RetainProcessTemp != nil {
		var retainErr error
		if releaseTemp, retainErr = profile.RetainProcessTemp(); retainErr != nil {
			unlockAntigravityHookDir(hooksDir)
			return Outcome{}, "", false, retainErr
		}
	}
	var releaseOnce sync.Once
	releaseResources := func() error {
		var releaseErr error
		releaseOnce.Do(func() {
			unlockAntigravityHookDir(hooksDir)
			if releaseTemp != nil {
				releaseErr = releaseTemp()
			}
		})
		return releaseErr
	}

	logger := profile.Logger
	if logger == nil {
		logger = slog.Default()
	}
	args := antigravityPrintArgs(geminiDir, logFile, hooksDir, "text", opts.Model, opts.Effort, apiKeyFallback)
	proc, err := startAntigravityPrintProcess(profileInvocation(program, nil, profile.Env), opts.WorkDir, logger, args, nil)
	if err != nil {
		_ = releaseResources()
		return Outcome{}, "", false, err
	}
	proc.releaseTemp = releaseResources
	residencyKey := opts.ScratchDir
	if residencyKey == "" {
		residencyKey = opts.WorkDir
	}
	proc.res.bind(residencyKey, profile)

	promptText := antigravityModelPrompt(opts.Instructions, opts.Input)
	go func() {
		_, _ = io.WriteString(proc.stdin, promptText)
		_ = proc.stdin.Close()
	}()

	watcher := watchSessionCancel(ctx, func() {
		proc.terminate()
	})
	defer func() {
		watcher.disarm()
		confirmed := proc.stop()
		if confirmed {
			antigravityPrintResidents.forget(proc)
		} else {
			antigravityPrintResidents.hold(proc)
		}
		outcome.ExitConfirmed = confirmed
		outcome.ExitUnconfirmed = !confirmed
	}()

	reader := bufio.NewReaderSize(proc.stdout, 64<<10)
	turnStream := readAntigravityTurnStream(reader, logger, opts.MaxOutputChars, false, opts.OnDelta, func() {
		proc.terminate()
	})
	if turnStream.model != "" {
		reportedModel = turnStream.model
	}
	streamed := turnStream.streamed
	overflowed := turnStream.overflowed
	stepUsage := turnStream.stepUsage
	finalResult := turnStream.finalResult

	if reportedModel == "" && opts.Model != "" && opts.Model != antigravityDefaultModel {
		reportedModel = opts.Model
	}
	usageModelKey := reportedModel
	if usageModelKey == "" {
		usageModelKey = antigravityDefaultModel
	}
	attachUsage := func(out *Outcome, u *antigravityPrintUsage) {
		chosen := reconcileAntigravityUsage(u, stepUsage)
		if chosen.nonzero() {
			count := chosen.count()
			out.Usage = map[string]TokenCount{usageModelKey: count}
			out.LastUsage = map[string]TokenCount{usageModelKey: count}
		}
	}

	if proc.stderr.sawAuthPrompt() {
		out := failed("authentication_required", "Antigravity sign-in is required")
		attachUsage(&out, nil)
		return out, reportedModel, true, nil
	}
	if status := interruptedStatus(ctx); status != "" {
		out := Outcome{
			Status:    status,
			Error:     "Antigravity model invocation failed: " + ctx.Err().Error(),
			Output:    truncateBytes(streamed, antigravityModelPartialBytes),
			ElapsedMs: time.Since(started).Milliseconds(),
		}
		attachUsage(&out, nil)
		return out, reportedModel, false, nil
	}
	if overflowed {
		out := failed("output_limited", "Antigravity background reply exceeds output limit")
		out.Output = truncateBytes(streamed, antigravityModelPartialBytes)
		attachUsage(&out, nil)
		return out, reportedModel, false, nil
	}
	if turnStream.toolLoopExceeded {
		out := failed("tool_loop", "Antigravity background call exceeded internal step limit")
		attachUsage(&out, nil)
		return out, reportedModel, false, nil
	}

	if finalResult == nil {
		// Wait briefly for process exit so stderr and exit code are populated.
		acpWait(proc.exited, antigravityExitWait)
		code, message, diag := antigravityPrintErrorFailure("", proc.stderr.text(), proc.stderr.sawAuthPrompt())
		if message == "" {
			if waitErr := proc.exitError(); waitErr != nil {
				message = "Antigravity exited before the turn finished: " + waitErr.Error()
			} else {
				message = "Antigravity exited before the turn finished"
			}
		}
		out := failed(code, message)
		out.Diagnostics = diag
		attachUsage(&out, nil)
		return out, reportedModel, code == "authentication_required", nil
	}

	if !strings.EqualFold(finalResult.Status, "SUCCESS") {
		code, message, diag := antigravityPrintErrorFailure(finalResult.Error, proc.stderr.text(), proc.stderr.sawAuthPrompt())
		if message == "" {
			message = "Antigravity model invocation failed: " + finalResult.Status
		}
		out := failed(code, message)
		out.Diagnostics = diag
		attachUsage(&out, finalResult.Usage)
		return out, reportedModel, code == "authentication_required", nil
	}

	output, extractErr := extractAntigravityResultOutput(finalResult, streamed)
	if extractErr != nil {
		out := failed("", extractErr.Error())
		attachUsage(&out, finalResult.Usage)
		return out, reportedModel, false, nil
	}
	if antigravityResultTooLarge(logger, output, opts.MaxOutputChars) {
		out := failed("output_limited", "Antigravity background reply exceeds output limit")
		out.Output = truncateBytes(output, antigravityModelPartialBytes)
		attachUsage(&out, finalResult.Usage)
		return out, reportedModel, false, nil
	}
	if turnStream.agentSteps > 1 || turnStream.toolSteps > 0 {
		logger.Warn(
			"antigravity.model_invoke.multi_step",
			"mode", "oneshot",
			"agent_steps", turnStream.agentSteps,
			"tool_steps", turnStream.toolSteps,
		)
	}

	outcome = Outcome{
		Status:    statusCompleted,
		Output:    output,
		ElapsedMs: time.Since(started).Milliseconds(),
	}
	attachUsage(&outcome, finalResult.Usage)
	return outcome, reportedModel, false, nil
}
