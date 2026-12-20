package native

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

var piExitWait = 3 * time.Second

const (
	piTermWait         = time.Second
	piGroupGrace       = 100 * time.Millisecond
	piGroupConfirmWait = 3 * time.Second
)

var (
	errPiRPCClosed     = errors.New("Pi RPC closed")
	errPiNotAdmitted   = errors.New("Pi turn no longer admits input")
	errPiProcessBusy   = errors.New("Pi process is not idle")
	errPiProbeMismatch = errors.New("Pi process is not idle for reuse")
)

// piTreeCheck replaces the process-tree emptiness check in tests.
var piTreeCheck atomic.Pointer[func(*exec.Cmd, time.Duration) bool]

func piTreeGone(cmd *exec.Cmd, budget time.Duration) bool {
	if check := piTreeCheck.Load(); check != nil {
		return (*check)(cmd, budget)
	}
	return process.WaitEmpty(cmd, budget)
}

// piProcess is one Pi RPC process. It owns the session lock, the MCP file,
// the resident front and the temp lease for its whole life, across parked
// turns. At most one turn is bound to it at a time.
type piProcess struct {
	res    residency
	cmd    *exec.Cmd
	pid    int
	stdin  *os.File
	stdout *os.File

	sessionID, sessionDir, contextDir string
	agentDir                          string
	compactionSettings                piCompactionSettings
	modelsDigest                      string
	shape                             *piShape
	lock                              *os.File
	mcp                               piMCPWiring
	front                             *mcpFront
	releaseTemp                       func() error
	// The Agent reserves this ID until the first completed Run. A stopped
	// first turn already has a transcript but still receives a create request.
	pendingCreate bool
	// canSyncMCP marks a process launched with the managed extension and MCP
	// tool allowlist, so attach can synchronize MCP servers before a Run.
	canSyncMCP bool

	// cancel ends the process context, which outlives every caller.
	cancel context.CancelFunc

	writeMu sync.Mutex

	syncMu sync.Mutex
	syncCh chan piMCPSyncVerdict

	closed      chan struct{} // the stdout reader ended
	exited      chan struct{}
	waitErr     error
	readErr     error // published by closing closed
	terminated  atomic.Bool
	releaseOnce sync.Once

	mu                sync.Mutex
	pending           map[string]chan piReply
	turn              *piTurn
	lastModel         string
	lastContextWindow int
	lastMaxTokens     int
}

type piReplyFrame struct {
	Type    string          `json:"type"`
	ID      string          `json:"id"`
	Command string          `json:"command"`
	Success bool            `json:"success"`
	Data    json.RawMessage `json:"data"`
	Error   json.RawMessage `json:"error"`
}

// piReply is a routed response plus the turn that was bound, and whether
// it was still live, when the reader saw the response.
type piReply struct {
	piReplyFrame
	turn     *piTurn
	turnLive bool
}

func piRandomHex(n int) string {
	raw := make([]byte, n)
	_, _ = rand.Read(raw)
	return hex.EncodeToString(raw)
}

// piLaunch starts Pi with private stdin and stdout pipes. Stderr is
// discarded entirely: Pi's native errors may carry credential URLs.
func piLaunch(profile Profile, cmd *exec.Cmd) (*piProcess, error) {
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
	cmd.Stdin, cmd.Stdout, cmd.Stderr = stdinRead, stdoutWrite, nil
	startErr := process.Start(cmd)
	_ = stdinRead.Close()
	_ = stdoutWrite.Close()
	if startErr != nil {
		_ = stdinWrite.Close()
		_ = stdoutRead.Close()
		return nil, fmt.Errorf("Pi could not be started: %w", ExplainExecError(startErr))
	}
	logRuntimeLaunch(profile.Logger, "pi", "rpc", cmd)
	return &piProcess{
		cmd: cmd, pid: cmd.Process.Pid, stdin: stdinWrite, stdout: stdoutRead,
		closed:  make(chan struct{}),
		exited:  make(chan struct{}),
		pending: map[string]chan piReply{},
	}, nil
}

// run starts the process waiter and the stdout reader.
func (p *piProcess) run() {
	go func() {
		p.waitErr = p.cmd.Wait()
		close(p.exited)
	}()
	go p.read()
}

func (p *piProcess) residency() *residency { return &p.res }

func (p *piProcess) residentAttrs() []any {
	return []any{"pid", p.pid, "session_id", p.sessionID}
}

// alive: no stop has started, the reader still runs, and Pi has not exited.
func (p *piProcess) alive() bool {
	return !p.res.isStopping() && !piDone(p.closed) && !piDone(p.exited)
}

func piDone(ch <-chan struct{}) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

// bind makes t the process's only turn.
func (p *piProcess) bind(t *piTurn) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.turn != nil || p.res.isStopping() {
		return errPiProcessBusy
	}
	p.turn = t
	return nil
}

func (p *piProcess) unbind(t *piTurn) {
	p.mu.Lock()
	if p.turn == t {
		p.turn = nil
	}
	p.mu.Unlock()
}

func (p *piProcess) boundTurn() *piTurn {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.turn
}

// setModel records an explicit provider model passed to Pi when not using Pi's default.
func (p *piProcess) setModel(model string) {
	model = strings.TrimSpace(model)
	if model == "" || model == piDefaultModel {
		return
	}
	p.mu.Lock()
	if p.lastModel != model {
		p.lastContextWindow = 0
		p.lastMaxTokens = 0
	}
	p.lastModel = model
	p.mu.Unlock()
}

// observeStateModel updates the last known model identifier from Pi's get_state response.
func (p *piProcess) observeStateModel(model piCatalogModel) {
	provider := strings.TrimSpace(model.Provider)
	qualified := piQualifiedModel(provider, model.ID)
	if qualified == "" {
		return
	}
	window := piModelPositiveInt(model.ContextWindow)
	maxTokens := piModelPositiveInt(model.MaxTokens)
	p.mu.Lock()
	defer p.mu.Unlock()
	if provider != "" {
		p.lastModel = qualified
	} else if p.lastModel == "" {
		p.lastModel = qualified
	}
	p.lastContextWindow = window
	p.lastMaxTokens = maxTokens
}

func (p *piProcess) modelID() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.lastModel
}

func (p *piProcess) modelContextWindow() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.lastContextWindow
}

func (p *piProcess) modelMaxTokens() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.lastMaxTokens
}

// read consumes stdout until end of stream. Responses go to their pending
// request; every other frame belongs to the bound turn and is dropped when
// none is bound.
func (p *piProcess) read() {
	defer close(p.closed)
	scanner := newFrameScanner(p.stdout)
	scanner.oversized = piOversizedSummary
	for scanner.Scan() {
		frame := scanner.Bytes()
		var head struct {
			Type string `json:"type"`
		}
		if json.Unmarshal(frame, &head) != nil {
			continue
		}
		if head.Type == "response" {
			p.route(frame)
			continue
		}
		if head.Type == "extension_ui_request" {
			p.answerDialog(frame)
			continue
		}
		var event piEventFrame
		if json.Unmarshal(frame, &event) != nil {
			continue
		}
		if t := p.boundTurn(); t != nil {
			t.apply(event, time.Now())
		}
	}
	if err := scanner.Err(); err != nil {
		p.readErr = err
		if t := p.boundTurn(); t != nil {
			t.noteFailure("Pi event stream could not be read: " + err.Error())
		}
	}
}

// Pi repeats the entire turn in agent_end. Only the top-level discriminator
// is needed to apply that event; every other oversized frame remains fatal.
func piOversizedSummary(prefix []byte) []byte {
	decoder := json.NewDecoder(bytes.NewReader(prefix))
	if token, err := decoder.Token(); err != nil || token != json.Delim('{') {
		return nil
	}
	for decoder.More() {
		key, err := decoder.Token()
		if err != nil {
			return nil
		}
		if key == "type" {
			var kind string
			if decoder.Decode(&kind) == nil && kind == "agent_end" {
				return []byte(`{"type":"agent_end"}`)
			}
			return nil
		}
		var skipped json.RawMessage
		if err := decoder.Decode(&skipped); err != nil {
			return nil
		}
	}
	return nil
}

func (p *piProcess) route(frame []byte) {
	var reply piReplyFrame
	if json.Unmarshal(frame, &reply) != nil {
		return
	}
	p.mu.Lock()
	pending := p.pending[reply.ID]
	delete(p.pending, reply.ID)
	turn := p.turn
	p.mu.Unlock()
	live := turn != nil && turn.live()
	if pending != nil {
		pending <- piReply{piReplyFrame: reply, turn: turn, turnLive: live}
	}
}

// closedError is read only after the stdout reader has closed p.closed.
func (p *piProcess) closedError() error {
	if p.readErr != nil {
		return fmt.Errorf("%w: %w", errPiRPCClosed, p.readErr)
	}
	return errPiRPCClosed
}

// call sends one RPC request and waits for its accepted response. A blocked
// write never holds the caller past ctx. admit, when set, is checked under
// the write lock just before the frame is written; a refusal writes nothing
// and returns errPiNotAdmitted.
func (p *piProcess) call(ctx context.Context, command string, fields map[string]any, admit func() bool) (piReply, error) {
	return p.callWithWait(ctx, command, fields, admit, func(replies <-chan piReply) (piReply, error) {
		select {
		case reply := <-replies:
			return reply, nil
		case <-ctx.Done():
			return piReply{}, ctx.Err()
		case <-p.closed:
			return piReply{}, p.closedError()
		}
	})
}

// callWithWait bounds admission and the pipe write independently of the
// command's reply policy. Every request ID is written at most once.
func (p *piProcess) callWithWait(writeCtx context.Context, command string, fields map[string]any, admit func() bool, wait func(<-chan piReply) (piReply, error)) (piReply, error) {
	id := piRandomHex(12)
	frame := map[string]any{"id": id, "type": command}
	for key, value := range fields {
		frame[key] = value
	}
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(frame); err != nil {
		return piReply{}, err
	}
	replies := make(chan piReply, 1)
	p.mu.Lock()
	p.pending[id] = replies
	p.mu.Unlock()
	defer func() {
		p.mu.Lock()
		delete(p.pending, id)
		p.mu.Unlock()
	}()
	written := make(chan error, 1)
	go func() {
		p.writeMu.Lock()
		defer p.writeMu.Unlock()
		if writeCtx.Err() != nil {
			written <- writeCtx.Err()
			return
		}
		if admit != nil && !admit() {
			written <- errPiNotAdmitted
			return
		}
		_, err := p.stdin.Write(encoded.Bytes())
		written <- err
	}()
	var reply piReply
	var err error
	select {
	case err = <-written:
		if err == nil {
			reply, err = wait(replies)
		}
	case reply = <-replies:
	case <-writeCtx.Done():
		err = writeCtx.Err()
	case <-p.closed:
		err = p.closedError()
	}
	if err != nil {
		// A response routed before EOF or cancellation is authoritative.
		select {
		case reply = <-replies:
		default:
			return piReply{}, err
		}
	}
	if reply.Command != command || !reply.Success {
		return reply, fmt.Errorf("Pi %s rejected: %s", command, piText(reply.Error))
	}
	return reply, nil
}

// piText decodes a JSON string, or returns the raw JSON text otherwise.
func piText(raw json.RawMessage) string {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return text
	}
	return strings.TrimSpace(string(raw))
}

// sessionState asks Pi for its state and checks the session identity.
func (p *piProcess) sessionState(ctx context.Context) (piState, error) {
	reply, err := p.call(ctx, "get_state", nil, nil)
	if err != nil {
		return piState{}, fmt.Errorf("Pi get_state failed: %w", err)
	}
	// Missing idle markers cannot establish that it is safe to reuse a process.
	state := piState{IsStreaming: true, IsCompacting: true, PendingMessageCount: -1}
	if err := json.Unmarshal(reply.Data, &state); err != nil {
		return piState{}, errPiProbeMismatch
	}
	if state.SessionID != p.sessionID {
		return state, errors.New("Pi returned a different session identity")
	}
	if !IsManagedPiProvider(state.Model.Provider) {
		return state, fmt.Errorf("%w: Pi only runs Linger-managed local models and BYOK providers (%q); configure a local model or BYOK in Settings > Models", ErrPiModelAuthenticationRequired, piQualifiedModel(state.Model.Provider, state.Model.ID))
	}
	p.observeStateModel(state.Model)
	return state, nil
}

type piState struct {
	SessionID           string         `json:"sessionId"`
	SessionFile         string         `json:"sessionFile"`
	IsStreaming         bool           `json:"isStreaming"`
	IsCompacting        bool           `json:"isCompacting"`
	PendingMessageCount int            `json:"pendingMessageCount"`
	MessageCount        *int           `json:"messageCount"`
	Model               piCatalogModel `json:"model"`
	ThinkingLevel       string         `json:"thinkingLevel"`
}

// probeIdle proves the process can take a new prompt: same session, no
// streaming, no compaction, nothing queued, and a transcript that still
// belongs to the process's Context.
func (p *piProcess) probeIdle(ctx context.Context) error {
	return p.probeIdleWithTranscript(ctx, true)
}

// probeIdleWithTranscript checks RPC idle state and optionally validates the
// on-disk transcript. A pre-started new session has no transcript until its
// first message is flushed.
func (p *piProcess) probeIdleWithTranscript(ctx context.Context, validateTranscript bool) error {
	state, err := p.sessionState(ctx)
	if err != nil {
		return err
	}
	if state.IsStreaming || state.IsCompacting || state.PendingMessageCount != 0 {
		return errPiProbeMismatch
	}
	if !validateTranscript {
		return nil
	}
	return piValidateSession(p.sessionDir, p.sessionID, p.contextDir)
}

// applyThinkingLevel clamps and applies requestedThinking when Pi's reported
// model metadata requires a narrower thinking level.
func (p *piProcess) applyThinkingLevel(ctx context.Context, state piState, requestedThinking string) error {
	catalog := piCatalogState{Model: state.Model, ThinkingLevel: state.ThinkingLevel}
	if clamped, ok := piStateThinkingLevel(catalog, requestedThinking); ok {
		if _, err := p.call(ctx, "set_thinking_level", map[string]any{"level": clamped}, nil); err != nil {
			return fmt.Errorf("Pi thinking level could not be applied: %w", err)
		}
	}
	return nil
}

// stop is the table-serialized stop of the whole process tree.
func (p *piProcess) stop() bool { return p.res.stop(p.stopTree) }

// stopTree closes stdin and escalates until Pi and its descendants are
// gone. A confirmed exit releases everything the process owns; otherwise
// only the front closes, because survivors may still write the session.
func (p *piProcess) stopTree() bool {
	go func() { _ = p.stdin.Close() }()
	if !piWaitClosed(p.exited, piExitWait) {
		p.terminated.Store(true)
		_ = process.Signal(p.cmd, syscall.SIGTERM)
		if !piWaitClosed(p.exited, piTermWait) {
			_ = process.Signal(p.cmd, syscall.SIGKILL)
			go func() { _ = p.stdout.Close() }()
			<-p.exited
		}
	}
	if !piTreeGone(p.cmd, piGroupGrace) {
		_ = process.Signal(p.cmd, syscall.SIGKILL)
	}
	confirmed := piTreeGone(p.cmd, piGroupConfirmWait)
	if !piWaitClosed(p.closed, piChildPipeDrain) {
		go func() { _ = p.stdout.Close() }()
	}
	if !confirmed {
		p.front.Close()
		return false
	}
	p.release()
	return true
}

// release frees what the process owns, exactly once, after its tree is
// confirmed gone.
func (p *piProcess) release() {
	p.releaseOnce.Do(func() {
		p.front.Close()
		if p.cancel != nil {
			p.cancel()
		}
		process.Release(p.cmd)
		if p.releaseTemp != nil {
			_ = p.releaseTemp()
		}
		p.mcp.remove()
		piReleaseLock(p.lock)
	})
}

func piWaitClosed(done <-chan struct{}, budget time.Duration) bool {
	timer := time.NewTimer(budget)
	defer timer.Stop()
	select {
	case <-done:
		return true
	case <-timer.C:
		return false
	}
}

func piReleaseLock(file *os.File) {
	if file != nil {
		_ = file.Close()
	}
}
