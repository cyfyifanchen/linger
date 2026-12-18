package localmodels

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type benchSupervisor struct {
	lib        *Library
	runState   *benchRun
	cmd        *exec.Cmd
	outputPath string
	stderrBuf  *limitedBuffer
	exitedCh   <-chan int
	ackCh      chan<- BenchStartResult

	reader              *bufio.Reader
	pending             []byte
	discardUntilNewline bool
	pendingEvents       []parsedBenchEvent

	answered          bool
	accepted          bool
	startAborted      bool
	terminalSeen      bool
	cancelReason      string
	cancelStarted     bool
	forceKilled       bool
	exited            bool
	exitCode          int
	preStartRefusal   *wire.LocalModelBenchRefusal
	inactivityTimer   *time.Timer
	startAckTimer     *time.Timer
	startAckCh        <-chan time.Time
	startCtxCh        <-chan struct{}
	graceTimer        *time.Timer
	graceTimerCh      <-chan time.Time
	preStartExitTimer *time.Timer
	preStartExitCh    <-chan time.Time
}

func newBenchSupervisor(
	lib *Library,
	runState *benchRun,
	cmd *exec.Cmd,
	outputPath string,
	stderrBuf *limitedBuffer,
	exitedCh <-chan int,
	ackCh chan<- BenchStartResult,
) *benchSupervisor {
	return &benchSupervisor{
		lib:           lib,
		runState:      runState,
		cmd:           cmd,
		outputPath:    outputPath,
		stderrBuf:     stderrBuf,
		exitedCh:      exitedCh,
		ackCh:         ackCh,
		pendingEvents: make([]parsedBenchEvent, 0, 4),
	}
}

func (s *benchSupervisor) run(startCtx context.Context, startWaitBudget time.Duration) {
	defer func() {
		_ = os.Remove(s.outputPath)
		close(s.runState.doneCh)
	}()

	hardCap := s.lib.bench.cfg.QuickHardCap
	if s.runState.preset == "thorough" {
		hardCap = s.lib.bench.cfg.ThoroughHardCap
	}
	hardTimer := time.NewTimer(hardCap)
	defer hardTimer.Stop()

	s.inactivityTimer = time.NewTimer(s.lib.bench.cfg.InactivityTimeout)
	defer s.inactivityTimer.Stop()

	s.startAckTimer = time.NewTimer(startWaitBudget)
	defer s.startAckTimer.Stop()
	s.startAckCh = s.startAckTimer.C
	s.startCtxCh = startCtx.Done()

	defer func() {
		if s.graceTimer != nil {
			s.graceTimer.Stop()
		}
		if s.preStartExitTimer != nil {
			s.preStartExitTimer.Stop()
		}
	}()

	file, openErr := os.Open(s.outputPath)
	if openErr != nil {
		s.lib.forceTerminateBench(s.runState, s.cmd, s.exitedCh)
		s.lib.finishBenchRun(s.runState, false)
		s.ackCh <- BenchStartResult{Refusal: &wire.LocalModelBenchRefusal{Code: CodeBenchFailed, Detail: "could not open benchmark output stream"}}
		return
	}
	defer file.Close()
	s.reader = bufio.NewReader(file)

	ticker := time.NewTicker(tailPollInterval)
	defer ticker.Stop()
	libDone := s.lib.ctx.Done()

	for !s.exited {
		s.drainFile()
		s.flushParsed()

		select {
		case code := <-s.exitedCh:
			s.exited = true
			s.exitCode = code
		case reason := <-s.runState.cancelCh:
			s.abortStartupIfPending()
			s.initiateCancel(reason)
		case <-s.startAckCh:
			s.abortStartup("start_ack_timeout", &wire.LocalModelBenchRefusal{
				Code:   CodeBenchTimeout,
				Detail: "benchmark did not acknowledge startup in time",
			})
		case <-s.startCtxCh:
			s.abortStartup("start_ctx_cancelled", &wire.LocalModelBenchRefusal{
				Code:   CodeBenchTimeout,
				Detail: "benchmark start request was cancelled",
			})
		case <-s.inactivityTimer.C:
			slog.Warn("local_models.bench_inactivity_timeout", "model", s.runState.modelID, "run_id", s.runState.runID)
			s.abortStartupIfPending()
			s.initiateCancel("inactivity_timeout")
		case <-hardTimer.C:
			slog.Warn("local_models.bench_hard_timeout", "model", s.runState.modelID, "run_id", s.runState.runID, "preset", s.runState.preset)
			s.abortStartupIfPending()
			s.initiateCancel("hard_timeout")
		case <-s.graceTimerCh:
			s.graceTimerCh = nil
			s.forceKilled = true
			slog.Warn("local_models.bench_force_kill", "model", s.runState.modelID, "run_id", s.runState.runID, "reason", s.cancelReason)
			_ = process.Signal(s.cmd, syscall.SIGKILL)
		case <-s.preStartExitCh:
			s.preStartExitCh = nil
			s.initiateCancel("pre_start_refused")
		case <-libDone:
			libDone = nil
			s.abortStartupIfPending()
			s.initiateCancel("library_closed")
		case <-ticker.C:
		}
	}

	s.drainFinalAndCleanup()
	s.finalize()
}

func (s *benchSupervisor) disarmStartupTimers() {
	s.startAckTimer.Stop()
	s.startAckCh = nil
	s.startCtxCh = nil
}

func (s *benchSupervisor) abortStartupIfPending() {
	if !s.answered {
		s.disarmStartupTimers()
		s.startAborted = true
	}
}

func (s *benchSupervisor) abortStartup(reason string, refusal *wire.LocalModelBenchRefusal) {
	s.disarmStartupTimers()
	s.startAborted = true
	if s.preStartRefusal == nil {
		s.preStartRefusal = refusal
	}
	s.initiateCancel(reason)
}

func (s *benchSupervisor) resetInactivity() {
	if !s.inactivityTimer.Stop() {
		select {
		case <-s.inactivityTimer.C:
		default:
		}
	}
	s.inactivityTimer.Reset(s.lib.bench.cfg.InactivityTimeout)
}

func (s *benchSupervisor) replyOnce(res BenchStartResult) {
	if s.answered {
		return
	}
	s.answered = true
	s.accepted = res.Refusal == nil
	s.ackCh <- res
}

func (s *benchSupervisor) initiateCancel(reason string) {
	if s.cancelStarted {
		return
	}
	s.cancelStarted = true
	s.cancelReason = reason
	s.runState.requestCancel(reason)
	writeBenchCancelFile(s.runState.stateDir, s.runState.modelID, s.runState.runID)
	if runtime.GOOS != "windows" {
		_ = process.Signal(s.cmd, syscall.SIGTERM)
	}
	s.graceTimer = time.NewTimer(s.lib.bench.cfg.CancelGrace)
	s.graceTimerCh = s.graceTimer.C
}

func (s *benchSupervisor) drainFile() {
	for {
		chunk, err := s.reader.ReadBytes('\n')
		if s.discardUntilNewline {
			if err == nil {
				s.discardUntilNewline = false
				continue
			}
			return
		}
		s.pending = append(s.pending, chunk...)
		if len(s.pending) > maxEventLine {
			s.pending = nil
			if err != nil {
				s.discardUntilNewline = true
				return
			}
			continue
		}
		if err != nil {
			return
		}
		s.processLine(s.pending)
		s.pending = nil
	}
}

func (s *benchSupervisor) processLine(raw []byte) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return
	}
	parsed, ok := parseBenchEventLine(trimmed, s.lib.bench.cfg.MaxResultBytes)
	if !ok {
		slog.Debug("local_models.bench_ignored_stdout", "model", s.runState.modelID, "line", clip(redact.Text(string(trimmed)), 200))
		return
	}
	s.resetInactivity()
	s.pendingEvents = append(s.pendingEvents, parsed)
}

func (s *benchSupervisor) flushParsed() {
	for _, parsed := range s.pendingEvents {
		if !s.answered {
			s.handlePreStartEvent(parsed)
			continue
		}
		if !s.accepted {
			continue
		}
		s.handleAcceptedEvent(parsed)
	}
	s.pendingEvents = s.pendingEvents[:0]
}

func (s *benchSupervisor) handlePreStartEvent(parsed parsedBenchEvent) {
	if s.startAborted {
		// Never accept or emit a late start event after startup timed out or
		// was cancelled.
		return
	}
	switch parsed.EventType {
	case "start":
		runID := normalizeBenchRunID(parsed.RunID)
		if runID == "" {
			runID = newFallbackRunID()
		}
		s.disarmStartupTimers()
		s.lib.bench.mu.Lock()
		s.runState.runID = runID
		s.lib.bench.runs[s.runState.modelID] = s.runState
		rec := s.lib.bench.appendEventLocked(s.runState, parsed.EventType, parsed.RawEvent)
		s.lib.bench.mu.Unlock()
		s.replyOnce(BenchStartResult{RunID: runID})
		s.lib.bench.onEvent(rec)
	case "error":
		s.recordPreStartRefusal(&wire.LocalModelBenchRefusal{
			Code:   normalizeBenchRefusalCode(parsed.Code),
			Detail: clip(redact.Text(parsed.Detail), benchDetailLimit),
		})
	case "cancelled":
		s.recordPreStartRefusal(&wire.LocalModelBenchRefusal{
			Code:   "INVALID_STATE",
			Detail: clip(redact.Text(parsed.Detail), benchDetailLimit),
		})
	}
}

func (s *benchSupervisor) recordPreStartRefusal(refusal *wire.LocalModelBenchRefusal) {
	if s.preStartRefusal == nil {
		s.disarmStartupTimers()
		s.startAborted = true
		s.preStartRefusal = refusal
		s.preStartExitTimer = time.NewTimer(2 * time.Second)
		s.preStartExitCh = s.preStartExitTimer.C
	}
	s.terminalSeen = true
}

func (s *benchSupervisor) handleAcceptedEvent(parsed parsedBenchEvent) {
	if parsed.EventType == "done" || parsed.EventType == "cancelled" || parsed.EventType == "error" {
		if s.terminalSeen {
			return
		}
		s.terminalSeen = true
		if parsed.EventType == "cancelled" && (s.cancelReason == "inactivity_timeout" || s.cancelReason == "hard_timeout") {
			eventType, synthPayload := synthesizeTerminalBenchEvent(s.runState.runID, s.runState.modelID, s.cancelReason, s.exitCode, "")
			s.lib.bench.mu.Lock()
			rec := s.lib.bench.appendEventLocked(s.runState, eventType, synthPayload)
			s.lib.bench.mu.Unlock()
			s.lib.bench.onEvent(rec)
			return
		}
	}
	s.lib.bench.mu.Lock()
	rec := s.lib.bench.appendEventLocked(s.runState, parsed.EventType, parsed.RawEvent)
	s.lib.bench.mu.Unlock()
	s.lib.bench.onEvent(rec)
}

func (s *benchSupervisor) drainFinalAndCleanup() {
	s.drainFile()
	if len(s.pending) > 0 && !s.discardUntilNewline {
		s.processLine(s.pending)
		s.pending = nil
	}
	s.flushParsed()

	// Remove stale lock/cancel files only after the process has fully exited so
	// Windows file handles are already closed before os.Remove runs.
	if s.forceKilled && s.cmd.Process != nil {
		cleanupStaleBenchFiles(s.runState.stateDir, s.runState.modelID, s.cmd.Process.Pid)
	}
	if s.cancelStarted {
		removeBenchCancelFile(s.runState.stateDir, s.runState.modelID)
	}
}

func (s *benchSupervisor) finalize() {
	stderrText := clip(redact.Text(strings.TrimSpace(s.stderrBuf.String())), benchDetailLimit)

	if !s.answered {
		refusal := s.preStartRefusal
		if refusal == nil {
			code := CodeBenchFailed
			detail := stderrText
			switch s.cancelReason {
			case "inactivity_timeout", "hard_timeout", "start_ack_timeout":
				code = CodeBenchTimeout
				if detail == "" {
					detail = "benchmark timed out before startup"
				}
			default:
				if detail == "" {
					detail = fmt.Sprintf("localmodels bench exited with status %d before emitting start event", s.exitCode)
				}
			}
			refusal = &wire.LocalModelBenchRefusal{Code: code, Detail: detail}
		}
		// Release activeRun before returning a pre-start refusal so an immediate
		// retry cannot observe a spurious BENCH_ALREADY_RUNNING race.
		s.lib.finishBenchRun(s.runState, false)
		s.replyOnce(BenchStartResult{Refusal: refusal})
		return
	}

	if !s.accepted {
		s.lib.finishBenchRun(s.runState, false)
		return
	}

	if !s.terminalSeen {
		eventType, synthPayload := synthesizeTerminalBenchEvent(s.runState.runID, s.runState.modelID, s.cancelReason, s.exitCode, stderrText)
		s.lib.bench.mu.Lock()
		rec := s.lib.bench.appendEventLocked(s.runState, eventType, synthPayload)
		s.lib.bench.mu.Unlock()
		s.lib.bench.onEvent(rec)
	}
	s.lib.finishBenchRun(s.runState, true)
}

func (l *Library) forceTerminateBench(run *benchRun, cmd *exec.Cmd, exitedCh <-chan int) {
	writeBenchCancelFile(run.stateDir, run.modelID, run.runID)
	_ = process.Signal(cmd, syscall.SIGKILL)
	select {
	case <-exitedCh:
	case <-time.After(2 * time.Second):
	}
	if cmd.Process != nil {
		cleanupStaleBenchFiles(run.stateDir, run.modelID, cmd.Process.Pid)
	}
	removeBenchCancelFile(run.stateDir, run.modelID)
}

func buildBenchCLIArgs(modelID string, tests []string, preset, baseDir string, noHistory bool) []string {
	args := []string{
		"-P", "-s", "-m", "localmodels", "library", "bench", modelID,
		"--tests", strings.Join(tests, ","),
		"--preset", preset,
	}
	if strings.TrimSpace(baseDir) != "" {
		args = append(args, "--base-dir", baseDir)
	}
	if noHistory {
		args = append(args, "--no-history")
	}
	args = append(args, "--jsonl")
	return args
}

type limitedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
	max int
}

func newLimitedBuffer(limit int) *limitedBuffer {
	return &limitedBuffer{max: limit}
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	remaining := b.max - b.buf.Len()
	if remaining > 0 {
		if len(p) > remaining {
			_, _ = b.buf.Write(p[:remaining])
		} else {
			_, _ = b.buf.Write(p)
		}
	}
	return len(p), nil
}

func (b *limitedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

var _ io.Writer = (*limitedBuffer)(nil)
