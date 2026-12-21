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
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// antigravityModelSessionMaxInput retires a resident conversation once a
// turn's total input reaches it, so accumulated history stays bounded.
const antigravityModelSessionMaxInput int64 = defaultModelSessionMaxInput

// ErrAntigravityModelSessionBusy reports that the session's resident process
// is answering another call or the session pool is full. The caller runs this
// call on its own.
var ErrAntigravityModelSessionBusy = errors.New("Antigravity model session is busy")

// ErrAntigravityModelOutputLimit means the session turn exceeded its call's
// MaxOutputChars or output buffer limit and was stopped; the answer carries
// what it streamed.
var ErrAntigravityModelOutputLimit = errors.New("Antigravity model reply exceeded its output limit")

// AntigravityModelFailureError carries the classified failure code and
// structured diagnostics reported on a failed Antigravity session turn.
type AntigravityModelFailureError struct {
	FailureCode string
	Message     string
	Diagnostics RuntimeFailureDiagnostics
}

func (e *AntigravityModelFailureError) Error() string { return e.Message }

// AntigravityModelRuntime describes the installed Antigravity runtime for
// resident structured model sessions.
type AntigravityModelRuntime struct {
	Executable      string
	Version         string
	Model           string
	Environment     map[string]string
	Dir             string
	Root            string
	AuthFingerprint string
	Logger          *slog.Logger
}

// AntigravityModelCall is one structured turn in a resident Antigravity
// session.
type AntigravityModelCall struct {
	Session                   string
	ExpectedSessionInstanceID string
	Instructions              string
	Input                     string
	OutputSchema              json.RawMessage
	Effort                    string
	MaxOutputChars            int
	// OnDelta, when non-nil, receives streamed reply text deltas as Antigravity
	// emits them.
	OnDelta func(string)
}

// AntigravityModelAnswer is the final message of a session turn and the
// per-turn delta token usage.
type AntigravityModelAnswer struct {
	Text              string
	Model             string
	Input             int64
	CachedInput       int64
	CacheWrite        int64
	Output            int64
	Reasoning         int64
	SessionRetained   bool
	SessionInstanceID string
}

// AntigravityModelSessions manages resident headless `agy` processes
// (`--input-format stream-json --output-format stream-json --json-schema`) for
// structured calls that share a Session key. Turn 1 sends instructions and
// input; later turns send only the new input on the same conversation so the
// provider serves the unchanged prompt and schema prefix from cache.
type AntigravityModelSessions struct {
	// Idle stops an unused session after this long without a call; zero uses
	// ten minutes.
	Idle time.Duration
	// MaxInputTokens retires a session once a turn's total input reaches it;
	// zero uses 150,000.
	MaxInputTokens int64
	// MaxProcs caps concurrent resident sessions. Zero selects the host RAM
	// default of 2 at <= 20 GiB, 4 below 44 GiB (or if RAM detection fails),
	// or 12 at 44 GiB and above.
	MaxProcs int

	pool modelSessionPool[*antigravityModelSession]
}

type antigravityModelSession struct {
	structured     bool
	apiKeyFallback bool
	opTemp         *localworkspace.OperationTemp
	proc           *antigravityPrintProcess
	reader         *bufio.Reader
	model          string
	turns          int
	prevUsage      antigravityPrintUsage
	stopOnce       sync.Once
	stopConfirmed  bool
}

func antigravityModelSessionSignature(runtime AntigravityModelRuntime, call AntigravityModelCall) string {
	digest := sha256.New()
	modePart := "text"
	if len(bytes.TrimSpace(call.OutputSchema)) > 0 {
		modePart = "structured"
	}
	parts := []string{
		runtime.Executable,
		runtime.Version,
		runtime.Model,
		runtime.Dir,
		runtime.AuthFingerprint,
		localworkspace.EnvLookup(runtime.Environment, "GEMINI_API_KEY"),
		localworkspace.EnvLookup(runtime.Environment, "GOOGLE_API_KEY"),
		modePart,
		call.Instructions,
		string(call.OutputSchema),
		antigravityPrintEffort(call.Effort),
	}
	for _, part := range parts {
		_, _ = fmt.Fprintf(digest, "%d:%s", len(part), part)
	}
	return hex.EncodeToString(digest.Sum(nil))
}

func (s *AntigravityModelSessions) maxInput() int64 {
	if s.MaxInputTokens > 0 {
		return s.MaxInputTokens
	}
	return antigravityModelSessionMaxInput
}

func (s *AntigravityModelSessions) poolConfig() modelSessionPoolConfig[*antigravityModelSession] {
	return modelSessionPoolConfig[*antigravityModelSession]{
		idle:     s.Idle,
		maxProcs: s.MaxProcs,
		busyErr:  ErrAntigravityModelSessionBusy,
		alive: func(sess *antigravityModelSession) bool {
			return sess != nil && sess.proc != nil && sess.proc.alive()
		},
		stop: func(sess *antigravityModelSession) {
			sess.stop()
		},
	}
}

// Run answers one structured call on its session's resident Antigravity
// process, starting one when needed. Any failure, limit breach, or input-size
// threshold retires the process so the next call starts fresh.
func (s *AntigravityModelSessions) Run(
	ctx context.Context,
	runtime AntigravityModelRuntime,
	call AntigravityModelCall,
) (AntigravityModelAnswer, error) {
	sig := antigravityModelSessionSignature(runtime, call)
	if runtime.Logger == nil {
		runtime.Logger = slog.Default()
	}
	cfg := s.poolConfig()
	entry, err := s.pool.acquire(
		cfg,
		call.Session,
		call.ExpectedSessionInstanceID,
		sig,
		runtime.Root,
		runtime.Logger,
		func() (*antigravityModelSession, error) {
			return startAntigravityModelSession(ctx, runtime, call, false)
		},
	)
	if err != nil {
		return AntigravityModelAnswer{}, err
	}

	sess := entry.session
	answer, totalInput, cancelTriggered, err := sess.runTurn(ctx, call, runtime.Logger)
	if err != nil && !cancelTriggered && !sess.apiKeyFallback && sess.turns == 0 &&
		antigravitySessionNeedsAuth(err, sess.proc.stderr.sawAuthPrompt()) &&
		ctx.Err() == nil && antigravityHasAPIKey(runtime.Environment) && sess.stop() {
		if retrySess, retryStartErr := startAntigravityModelSession(ctx, runtime, call, true); retryStartErr == nil {
			if s.pool.replace(entry, retrySess) {
				sess = retrySess
				answer, totalInput, cancelTriggered, err = sess.runTurn(ctx, call, runtime.Logger)
			} else {
				retrySess.stop()
				return AntigravityModelAnswer{}, context.Canceled
			}
		}
	}

	shouldRetire := err != nil ||
		cancelTriggered ||
		strings.TrimSpace(answer.Text) == "" ||
		totalInput >= s.maxInput()
	answer.SessionRetained, answer.SessionInstanceID = s.pool.release(cfg, entry, shouldRetire, nil)
	return answer, err
}

// Close stops every resident Antigravity session and cleans up its temporary
// directories.
func (s *AntigravityModelSessions) Close() {
	s.pool.close(func(sess *antigravityModelSession) {
		sess.stop()
	})
}

func startAntigravityModelSession(
	ctx context.Context,
	runtime AntigravityModelRuntime,
	call AntigravityModelCall,
	apiKeyFallback bool,
) (*antigravityModelSession, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	program, err := antigravityResolveProgram(runtime.Executable)
	if err != nil {
		return nil, err
	}
	if localworkspace.AntigravityUserAppDataDir(runtime.Environment) == "" && !antigravityHasAPIKey(runtime.Environment) {
		return nil, errors.New("Antigravity background call requires HOME or Gemini API key")
	}
	childEnv := runtime.Environment
	if apiKeyFallback {
		childEnv = antigravityAPIKeyEnvMap(runtime.Environment)
	}
	opTemp, err := localworkspace.PreparePrivateTemp(runtime.Root, "linger-agy-session-")
	if err != nil {
		return nil, err
	}
	sessionDir := opTemp.Path
	cleanupEarly := func(hooksDir string) {
		if hooksDir != "" {
			unlockAntigravityHookDir(hooksDir)
		}
		_ = opTemp.Close()
	}
	homeBase := filepath.Join(sessionDir, "antigravity-home")
	geminiDir, logFile, err := prepareAntigravityIsolatedDir(homeBase, childEnv, true)
	if err != nil {
		cleanupEarly("")
		return nil, err
	}
	daemonExe, err := os.Executable()
	if err != nil {
		cleanupEarly("")
		return nil, fmt.Errorf("locate Daemon executable for Antigravity model session hooks: %w", err)
	}
	structured := len(bytes.TrimSpace(call.OutputSchema)) > 0
	hooksDir := filepath.Join(sessionDir, "antigravity-hooks")
	if err := writeAntigravityModelInvokeHooks(hooksDir, daemonExe, structured); err != nil {
		cleanupEarly(hooksDir)
		return nil, err
	}
	if resolved, evalErr := filepath.EvalSymlinks(hooksDir); evalErr == nil && resolved != "" {
		hooksDir = resolved
	}
	retainTemp, err := opTemp.Retain()
	if err != nil {
		cleanupEarly(hooksDir)
		return nil, err
	}
	var releaseOnce sync.Once
	releaseResources := func() error {
		var releaseErr error
		releaseOnce.Do(func() {
			unlockAntigravityHookDir(hooksDir)
			releaseErr = retainTemp()
		})
		return releaseErr
	}
	schemaPath := ""
	if structured {
		schemaPath = filepath.Join(sessionDir, "schema.json")
		if err := privatefs.WriteFile(schemaPath, call.OutputSchema, true); err != nil {
			_ = releaseResources()
			_ = opTemp.Close()
			return nil, fmt.Errorf("write Antigravity session schema: %w", err)
		}
	}
	args := antigravityPrintArgs(geminiDir, logFile, hooksDir, "stream-json", runtime.Model, call.Effort, schemaPath, apiKeyFallback)
	proc, err := startAntigravityPrintProcess(profileInvocation(program, nil, childEnv), runtime.Dir, runtime.Logger, args, nil)
	if err != nil {
		_ = releaseResources()
		_ = opTemp.Close()
		return nil, err
	}
	proc.releaseTemp = releaseResources
	proc.res.bind(sessionDir, Profile{Program: program, Env: childEnv, Logger: runtime.Logger})
	reportedModel := ""
	if runtime.Model != "" && runtime.Model != antigravityDefaultModel {
		reportedModel = runtime.Model
	}
	return &antigravityModelSession{
		structured:     structured,
		apiKeyFallback: apiKeyFallback,
		opTemp:         opTemp,
		proc:           proc,
		reader:         bufio.NewReaderSize(proc.stdout, 64<<10),
		model:          reportedModel,
	}, nil
}

func (s *antigravityModelSession) stop() bool {
	if s == nil {
		return true
	}
	s.stopOnce.Do(func() {
		s.stopConfirmed = true
		if s.proc != nil {
			s.stopConfirmed = s.proc.stop()
			if s.stopConfirmed {
				antigravityPrintResidents.forget(s.proc)
			} else {
				antigravityPrintResidents.hold(s.proc)
			}
		}
		if s.opTemp != nil {
			_ = s.opTemp.Close()
		}
	})
	return s.stopConfirmed
}

func (s *antigravityModelSession) runTurn(ctx context.Context, call AntigravityModelCall, logger *slog.Logger) (answer AntigravityModelAnswer, totalInput int64, cancelTriggered bool, err error) {
	watcher := watchSessionCancel(ctx, func() {
		s.stop()
	})
	defer func() {
		if watcher.disarm() {
			cancelTriggered = true
		}
	}()

	content := call.Input
	if s.turns == 0 {
		content = antigravityModelPrompt(call.Instructions, call.Input)
	}
	wireMessage, err := json.Marshal(map[string]any{
		"event":   "user",
		"message": map[string]any{"content": content},
	})
	if err != nil {
		return AntigravityModelAnswer{}, 0, watcher.disarm(), err
	}
	if _, err := s.proc.stdin.Write(append(wireMessage, '\n')); err != nil {
		return AntigravityModelAnswer{}, 0, watcher.disarm(), s.failureError(ctx, "", err)
	}

	turnStream := readAntigravityTurnStream(s.reader, logger, call.MaxOutputChars, true, call.OnDelta, func() {
		s.stop()
	})
	cancelTriggered = watcher.disarm()
	if turnStream.model != "" {
		s.model = turnStream.model
	}
	streamed := turnStream.streamed
	overflowed := turnStream.overflowed
	stepUsage := turnStream.stepUsage
	finalResult := turnStream.finalResult

	deltaUsage := antigravitySessionTurnUsage(finalResult, s.prevUsage, stepUsage)
	answer = antigravityAnswerFromUsage(s.model, deltaUsage)
	totalInput = deltaUsage.totalInputTokens()

	if s.proc.stderr.sawAuthPrompt() {
		return answer, totalInput, cancelTriggered, &AntigravityModelFailureError{
			FailureCode: "authentication_required",
			Message:     "Antigravity sign-in is required",
		}
	}
	if ctx.Err() != nil || cancelTriggered {
		answer.Text = truncateBytes(streamed, antigravityModelPartialBytes)
		cause := context.Cause(ctx)
		if cause == nil {
			cause = context.Canceled
		}
		return answer, totalInput, true, cause
	}
	if overflowed {
		answer.Text = truncateBytes(streamed, antigravityModelPartialBytes)
		return answer, totalInput, false, ErrAntigravityModelOutputLimit
	}
	if finalResult == nil {
		acpWait(s.proc.exited, antigravityExitWait)
		answer.Text = truncateBytes(streamed, antigravityModelPartialBytes)
		return answer, totalInput, false, s.failureError(ctx, "", s.proc.exitError())
	}
	if finalResult.Usage != nil && finalResult.Usage.nonzero() {
		s.prevUsage = *finalResult.Usage
	}
	if !strings.EqualFold(finalResult.Status, "SUCCESS") {
		return answer, totalInput, false, s.failureError(ctx, finalResult.Error, nil)
	}
	output, extractErr := extractAntigravityResultOutput(finalResult, s.structured, streamed)
	if extractErr != nil {
		return answer, totalInput, false, &AntigravityModelFailureError{Message: extractErr.Error()}
	}
	if antigravityResultTooLarge(logger, output, call.MaxOutputChars) {
		answer.Text = truncateBytes(output, antigravityModelPartialBytes)
		return answer, totalInput, false, ErrAntigravityModelOutputLimit
	}
	s.turns++
	answer.Text = output
	return answer, totalInput, false, nil
}

func antigravitySessionNeedsAuth(err error, sawAuthPrompt bool) bool {
	if sawAuthPrompt {
		return true
	}
	var failErr *AntigravityModelFailureError
	return errors.As(err, &failErr) && failErr.FailureCode == "authentication_required"
}

func (s *antigravityModelSession) failureError(ctx context.Context, resultErr string, ioErr error) error {
	if ctx.Err() != nil {
		return context.Cause(ctx)
	}
	code, message, diag := antigravityPrintErrorFailure(resultErr, s.proc.stderr.text(), s.proc.stderr.sawAuthPrompt())
	if message == "" {
		if ioErr != nil {
			message = "Antigravity session failed: " + ioErr.Error()
		} else {
			message = "Antigravity exited before the turn finished"
		}
	}
	return &AntigravityModelFailureError{
		FailureCode: code,
		Message:     message,
		Diagnostics: diag,
	}
}

// antigravitySessionTurnUsage computes per-turn token usage. In stream-json
// multi-turn mode, result.usage is cumulative across turns; subtracting prev
// recovers this turn's delta, falling back to the turn's step_update sum when
// result.usage is absent or non-monotonic.
func antigravitySessionTurnUsage(
	finalResult *antigravityPrintResult,
	prev, stepSum antigravityPrintUsage,
) antigravityPrintUsage {
	if finalResult != nil && finalResult.Usage != nil && finalResult.Usage.nonzero() {
		cur := *finalResult.Usage
		if !prev.nonzero() {
			return cur
		}
		if cur.InputTokens >= prev.InputTokens &&
			cur.OutputTokens >= prev.OutputTokens &&
			cur.CacheReadTokens >= prev.CacheReadTokens &&
			cur.CacheWriteTokens >= prev.CacheWriteTokens &&
			cur.ThinkingTokens >= prev.ThinkingTokens {
			delta := antigravityPrintUsage{
				InputTokens:      cur.InputTokens - prev.InputTokens,
				OutputTokens:     cur.OutputTokens - prev.OutputTokens,
				ThinkingTokens:   cur.ThinkingTokens - prev.ThinkingTokens,
				CacheReadTokens:  cur.CacheReadTokens - prev.CacheReadTokens,
				CacheWriteTokens: cur.CacheWriteTokens - prev.CacheWriteTokens,
				TotalTokens:      max(cur.TotalTokens-prev.TotalTokens, 0),
			}
			if delta.nonzero() || !stepSum.nonzero() {
				return delta
			}
		}
	}
	return stepSum
}

func antigravityAnswerFromUsage(model string, u antigravityPrintUsage) AntigravityModelAnswer {
	count := u.count()
	return AntigravityModelAnswer{
		Model:       model,
		Input:       count.Input + count.CacheRead + count.CacheWrite,
		CachedInput: count.CacheRead,
		CacheWrite:  count.CacheWrite,
		Output:      count.Output,
		Reasoning:   count.Reasoning,
	}
}
