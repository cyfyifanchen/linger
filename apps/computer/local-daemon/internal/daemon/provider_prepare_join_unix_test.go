//go:build !windows

package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

// joinProviderFixture runs the real provider.Executor with a runtime home root and
// a fake Codex app-server or Claude CLI. Every spawn appends to launchLog.
// Codex thread/resume blocks until the release file exists, so a test decides
// when an in-flight prepare finishes. The fake Claude answers initialize only.
type joinProviderFixture struct {
	daemon    *Daemon
	stream    *fakeStream
	launchLog string
	release   string
	pidFile   string
	spec      provider.OperationSpec
}

type joinProviderResolver struct {
	spec  provider.OperationSpec
	mu    *sync.Mutex
	calls *int
}

func (r joinProviderResolver) Resolve(context.Context, protocol.Command, json.RawMessage) (provider.OperationSpec, error) {
	if r.mu != nil && r.calls != nil {
		r.mu.Lock()
		*r.calls++
		r.mu.Unlock()
	}
	return r.spec, nil
}

// joinClaudeSession is the conversation a Claude prepare creates.
const joinClaudeSession = "12345678-1234-4234-8234-123456789012"

func newJoinProviderFixture(t *testing.T, runtime string) joinProviderFixture {
	t.Helper()
	root := t.TempDir()
	sed, err := exec.LookPath("sed")
	if err != nil {
		t.Fatal(err)
	}
	sleep, err := exec.LookPath("sleep")
	if err != nil {
		t.Fatal(err)
	}
	fixture := joinProviderFixture{launchLog: filepath.Join(root, "launches"), release: filepath.Join(root, "release"), pidFile: filepath.Join(root, "pid")}
	script := filepath.Join(root, runtime)
	fake := joinCodexScript
	switch runtime {
	case "claude":
		fake = joinClaudeScript
	case "pi":
		fake = joinPiScript
	case "antigravity":
		fake = joinAntigravityScript
	}
	if err := os.WriteFile(script, []byte(fake), 0o700); err != nil {
		t.Fatal(err)
	}
	environment := map[string]string{
		"HOME": root, "CODEX_HOME": filepath.Join(root, ".codex"), "PI_CODING_AGENT_DIR": filepath.Join(root, "pi-agent"), "PATH": "/usr/bin:/bin",
		"LAUNCH_LOG": fixture.launchLog, "RELEASE_GATE": fixture.release, "PID_FILE": fixture.pidFile,
		"LINGER_TEST_SED": sed, "LINGER_TEST_SLEEP": sleep,
	}
	spec := provider.OperationSpec{
		OperationKind: "run.start", Provider: runtime, ExecutablePath: script, WorkingDirectory: root,
		CodexVersion: "0.0.0-test", Environment: environment,
		TenantID: "tenant-1", OwnerActorID: "owner-1", AgentID: "agent-1", ScopeID: "context-1",
		Timeout: 30 * time.Second,
	}
	switch runtime {
	case "claude", "pi":
		spec.CreateProviderSessionID = joinClaudeSession
	case "codex":
		spec.ResumeSessionID = "thread-1"
	}
	stream := &fakeStream{}
	d, err := newTestDaemon(t, Options{
		ComputerID: "computer-1", ControlPlane: fakeControlPlane{stream: stream}, IdentityStore: fakeStore{},
		OperationResolver: joinProviderResolver{spec: spec},
		Executor:          provider.Executor{RuntimeHomeRoot: filepath.Join(root, "runtime-homes"), TempBase: filepath.Join(root, "temp")},
	})
	if err != nil {
		t.Fatal(err)
	}
	d.operationStream = stream
	fixture.daemon, fixture.stream, fixture.spec = d, stream, spec
	t.Cleanup(func() {
		// Unblock any resume still gated, then stop what the test left parked.
		_ = os.WriteFile(fixture.release, nil, 0o600)
		d.cancelProviderPrepares(providerPrepareAll, "test_cleanup")
		// A run leaves its process parked in the process-wide table, which later tests would see.
		_, _ = native.StopParkedResidentsForContext("context-1")
		d.WaitForOperations()
		// The Codex stop path queues its last diagnostics record into the
		// Runtime home asynchronously; it must land before TempDir removal.
		native.FlushTimings()
	})
	return fixture
}

const joinCodexScript = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.0.0-test"; exit 0; fi
echo x >> "$LAUNCH_LOG"
echo $$ > "$PID_FILE"
while read -r line; do
 id=$(printf '%s' "$line" | "$LINGER_TEST_SED" -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
 method=$(printf '%s' "$line" | "$LINGER_TEST_SED" -n 's/.*"method":"\([^"]*\)".*/\1/p')
 [ -n "$id" ] || continue
 printf '%s\n' "$method" >> "$LAUNCH_LOG.methods"
 result='{}'
 case "$method" in
 config/read) result='{"config":{"features":{"memories":false,"memory_tool":false}}}' ;;
 thread/start|thread/resume)
   # An empty gate withholds the reply but keeps reading so EOF stops the server.
   [ -n "$RELEASE_GATE" ] || continue
   while [ ! -f "$RELEASE_GATE" ]; do "$LINGER_TEST_SLEEP" 0.05; done
   result='{"thread":{"id":"thread-1"}}' ;;
 turn/start)
   printf '{"jsonrpc":"2.0","id":%s,"result":{"turn":{"id":"turn-1"}}}\n' "$id"
   printf '{"jsonrpc":"2.0","method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-1"}}}\n'
   printf '{"jsonrpc":"2.0","method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"completed"}}}\n'
   continue ;;
 esac
 printf '{"jsonrpc":"2.0","id":%s,"result":%s}\n' "$id" "$result"
done
`

const joinClaudeScript = `#!/bin/sh
echo x >> "$LAUNCH_LOG"
while IFS= read -r line; do
 case "$line" in
 *'"subtype":"initialize"'*)
   rid=$(printf '%s' "$line" | "$LINGER_TEST_SED" 's/.*"request_id":"\([^"]*\)".*/\1/')
   printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s","response":{}}}\n' "$rid" ;;
 esac
done
`

const joinPiScript = `#!/bin/sh
echo x >> "$LAUNCH_LOG"
session_dir=""
session_id=""
system_prompt=""
while [ $# -gt 0 ]; do
 case "$1" in
 --session-dir) session_dir="$2"; shift 2 ;;
 --session-id) session_id="$2"; shift 2 ;;
 --system-prompt) system_prompt="$2"; shift 2 ;;
 *) shift ;;
 esac
done
if [ -n "$SYSTEM_PROMPT_COPY" ] && [ -n "$system_prompt" ] && [ -f "$system_prompt" ]; then
 cp "$system_prompt" "$SYSTEM_PROMPT_COPY"
fi
while IFS= read -r line; do
 rid=$(printf '%s' "$line" | "$LINGER_TEST_SED" -n 's/.*"id":"\([^"]*\)".*/\1/p')
 case "$line" in
 *'"type":"get_state"'*)
   while [ ! -f "$RELEASE_GATE" ]; do "$LINGER_TEST_SLEEP" 0.05; done
   printf '{"type":"response","id":"%s","command":"get_state","success":true,"data":{"sessionId":"%s","isStreaming":false,"isCompacting":false,"pendingMessageCount":0,"model":{"provider":"localmodels-byok","id":"pi-test"}}}\n' "$rid" "$session_id" ;;
 *'"type":"prompt"'*)
   printf '{"type":"session","id":"%s","cwd":"%s"}\n' "$session_id" "$PWD" > "$session_dir/fixture_${session_id}.jsonl"
   printf '{"type":"response","id":"%s","command":"prompt","success":true,"data":{"disposition":"started"}}\n' "$rid"
   printf '{"type":"agent_start"}\n'
   printf '{"type":"message_start","message":{"role":"assistant"}}\n'
   printf '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"done"}}\n'
   printf '{"type":"message_end","message":{"role":"assistant","model":"localmodels-byok/model","stopReason":"stop","content":[{"type":"text","text":"done"}]}}\n'
   printf '{"type":"agent_end"}\n'
   printf '{"type":"agent_settled","aborted":false}\n' ;;
 esac
done
`

const joinAntigravityScript = `#!/bin/sh
echo x >> "$LAUNCH_LOG"
echo $$ > "$PID_FILE"
while IFS= read -r line; do
 id=$(printf '%s' "$line" | "$LINGER_TEST_SED" -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
 method=$(printf '%s' "$line" | "$LINGER_TEST_SED" -n 's/.*"method":"\([^"]*\)".*/\1/p')
 [ -n "$id" ] || continue
 printf '%s\n' "$method" >> "$LAUNCH_LOG.methods"
 case "$method" in
 initialize)
   printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":{"list":{},"resume":{}}}}}\n' "$id" ;;
 session/list)
   while [ ! -f "$RELEASE_GATE" ]; do "$LINGER_TEST_SLEEP" 0.05; done
   printf '{"jsonrpc":"2.0","id":%s,"result":{"sessions":[]}}\n' "$id" ;;
 session/new|session/resume)
   printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"agy-session-1","configOptions":[{"id":"model","category":"model","currentValue":"gemini-pro"},{"id":"thought_level","category":"thought_level","currentValue":"low"}]}}\n' "$id" ;;
 session/prompt)
   printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-session-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"done"}}}}\n'
   printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn","usage":{"inputTokens":1,"outputTokens":1}}}\n' "$id" ;;
 *)
   printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id" ;;
 esac
done
`

func (f joinProviderFixture) launches(t *testing.T) int {
	t.Helper()
	data, err := os.ReadFile(f.launchLog)
	if os.IsNotExist(err) {
		return 0
	}
	if err != nil {
		t.Fatal(err)
	}
	return strings.Count(string(data), "x")
}

func (f joinProviderFixture) waitForLaunch(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for f.launches(t) == 0 {
		if time.Now().After(deadline) {
			t.Fatal("prepare did not spawn the Codex process")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func (f joinProviderFixture) terminals() []protocol.Event {
	var result []protocol.Event
	for _, event := range f.stream.snapshotEvents() {
		switch event.Type {
		case protocol.EventOperationCompleted, protocol.EventOperationFailed, protocol.EventOperationCancelled:
			result = append(result, event)
		}
	}
	return result
}

func (f joinProviderFixture) waitForTerminal(t *testing.T) protocol.Event {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for {
		if terminals := f.terminals(); len(terminals) > 0 {
			return terminals[len(terminals)-1]
		}
		if time.Now().After(deadline) {
			t.Fatal("operation did not reach a terminal event")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// A start that arrives while its Context's prepare holds the Codex home claim
// must join the prepare, then adopt the parked process. No second spawn may
// happen, and the start must not fail on the claim.
func TestProviderPrepareJoinedStartAdoptsPreparedProcessWithRealRuntimeHome(t *testing.T) {
	fixture := newJoinProviderFixture(t, "codex")
	d := fixture.daemon
	d.openMCPProxies = mcpproxy.Open
	spec := fixture.spec
	spec.Prompt = "hello"
	spec.MCPRelays = json.RawMessage(`[]`)
	d.operationResolver = joinProviderResolver{spec: spec}
	if err := d.handleProviderPrepare(context.Background(), fixture.stream, providerPrepareCommand("prepare-real")); err != nil {
		t.Fatal(err)
	}
	fixture.waitForLaunch(t)

	start := startFromPrepare(prepareCommand("operation-real"))
	start.ExecutionContextKey = "context-1"
	startReturned := make(chan error, 1)
	go func() { startReturned <- d.handleOperationStart(context.Background(), fixture.stream, start) }()
	select {
	case err := <-startReturned:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("operation.start blocked the receive loop while its prepare was in flight")
	}
	if err := os.WriteFile(fixture.release, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	terminal := fixture.waitForTerminal(t)
	if terminal.Type != protocol.EventOperationCompleted {
		t.Fatalf("terminal=%s payload=%s, want operation.completed", terminal.Type, terminal.Payload)
	}
	if payload := waitForProviderPrepared(t, fixture.stream, "prepare-real"); payload["outcome"] != "ready" {
		t.Fatalf("prepare payload=%v, want ready", payload)
	}
	d.WaitForOperations()
	if got := fixture.launches(t); got != 1 {
		t.Fatalf("Codex spawns=%d, want one shared by the prepare and its start", got)
	}
	methods, err := os.ReadFile(fixture.launchLog + ".methods")
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Count(string(methods), "thread/resume\n"); got != 1 {
		t.Fatalf("thread resumes=%d, want only the prepare's resume; methods=%s", got, methods)
	}
	// The run parked the resident; a presence prepare after it must not touch it.
	if err := d.handleProviderPrepare(context.Background(), fixture.stream, providerPrepareCommand("prepare-after-run")); err != nil {
		t.Fatal(err)
	}
	if payload := waitForProviderPrepared(t, fixture.stream, "prepare-after-run"); payload["outcome"] != "already_ready" {
		t.Fatalf("prepare after run payload=%v, want already_ready", payload)
	}
	if got := fixture.launches(t); got != 1 {
		t.Fatalf("Codex spawns=%d after prepare on a parked resident, want still one", got)
	}
	// A parked process that died must not answer already_ready: the next prepare respawns.
	pid, err := os.ReadFile(fixture.pidFile)
	if err != nil {
		t.Fatal(err)
	}
	processID, err := strconv.Atoi(strings.TrimSpace(string(pid)))
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.Kill(processID, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	// The native table notices the death once the reader sees EOF; until then a
	// prepare may still answer already_ready.
	outcome := ""
	for attempt := 0; attempt < 100 && outcome != "ready"; attempt++ {
		id := fmt.Sprintf("prepare-after-death-%d", attempt)
		if err := d.handleProviderPrepare(context.Background(), fixture.stream, providerPrepareCommand(id)); err != nil {
			t.Fatal(err)
		}
		outcome, _ = waitForProviderPrepared(t, fixture.stream, id)["outcome"].(string)
		if outcome == "already_ready" {
			time.Sleep(20 * time.Millisecond)
		}
	}
	if outcome != "ready" {
		t.Fatalf("prepare after parked death outcome=%s, want ready", outcome)
	}
	if got := fixture.launches(t); got != 2 {
		t.Fatalf("Codex spawns=%d after parked death, want a fresh one", got)
	}
	for _, event := range fixture.stream.snapshotEvents() {
		if strings.Contains(string(event.Payload), "already in use") {
			t.Fatalf("start failed on the runtime home claim: %s", event.Payload)
		}
	}
}

// Canceling a start while it waits for its prepare yields one cancelled
// terminal and starts no provider process; the prepared process stays parked
// for the Context's next Run.
func TestProviderPrepareJoinedStartCancelWhileJoiningEmitsOneTerminal(t *testing.T) {
	fixture := newJoinProviderFixture(t, "codex")
	d := fixture.daemon
	if err := d.handleProviderPrepare(context.Background(), fixture.stream, providerPrepareCommand("prepare-cancel-join")); err != nil {
		t.Fatal(err)
	}
	fixture.waitForLaunch(t)

	start := startFromPrepare(prepareCommand("operation-cancel-join"))
	start.ExecutionContextKey = "context-1"
	if err := d.handleOperationStart(context.Background(), fixture.stream, start); err != nil {
		t.Fatal(err)
	}
	cancel := start
	cancel.Type = protocol.CommandOperationCancel
	cancel.CommandID = "cancel-operation-cancel-join"
	cancel.Payload = nil
	if err := d.handleOperationCancel(cancel); err != nil {
		t.Fatal(err)
	}
	if terminal := fixture.waitForTerminal(t); terminal.Type != protocol.EventOperationCancelled {
		t.Fatalf("terminal=%s payload=%s, want operation.cancelled", terminal.Type, terminal.Payload)
	}

	// Cancellation belongs to the joined Run, not the independent prepare.
	// Release the fixture only after observing cancellation, then prove the
	// prepare parks successfully instead of waiting for its timeout at teardown.
	if err := os.WriteFile(fixture.release, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if payload := waitForProviderPrepared(t, fixture.stream, "prepare-cancel-join"); payload["outcome"] != "ready" {
		t.Fatalf("prepare payload=%v, want ready after joined Run cancellation", payload)
	}
	d.WaitForOperations()
	if !native.ContextHasParkedResident("context-1") {
		t.Fatal("joined Run cancellation did not preserve the prepared process")
	}
	if count := len(fixture.terminals()); count != 1 {
		t.Fatalf("operation terminals=%d, want exactly one", count)
	}
	if got := fixture.launches(t); got != 1 {
		t.Fatalf("Codex spawns=%d, want only the prepare's spawn", got)
	}
	d.providerPrepareMu.Lock()
	remaining := len(d.providerPrepares)
	d.providerPrepareMu.Unlock()
	if remaining != 0 {
		t.Fatalf("canceled join left %d prepare entries", remaining)
	}
}

// Every hint is a fresh prepare. Once a compatible process is parked, a
// later prepare answers already_ready and starts nothing.
func TestProviderPrepareRepeatedHintsReuseTheParkedProcess(t *testing.T) {
	for _, runtime := range []string{"codex", "claude", "pi", "antigravity"} {
		t.Run(runtime, func(t *testing.T) {
			fixture := newJoinProviderFixture(t, runtime)
			d := fixture.daemon
			var resolveMu sync.Mutex
			resolveCalls := 0
			d.operationResolver = joinProviderResolver{spec: fixture.spec, mu: &resolveMu, calls: &resolveCalls}
			if err := os.WriteFile(fixture.release, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			prepare := func(prepareID string) string {
				command := providerPrepareCommand(prepareID)
				command.RuntimeType = runtime
				if runtime == "antigravity" {
					command.Payload = mustJSON(map[string]any{
						"prepare_id": prepareID,
						"runtime":    map[string]any{"type": "antigravity"},
						"session":    map[string]any{"threadId": ""},
					})
				}
				if err := d.handleProviderPrepare(context.Background(), fixture.stream, command); err != nil {
					t.Fatal(err)
				}
				outcome, _ := waitForProviderPrepared(t, fixture.stream, prepareID)["outcome"].(string)
				return outcome
			}
			if outcome := prepare("prepare-1"); outcome != "ready" {
				t.Fatalf("first prepare = %s", outcome)
			}
			for _, id := range []string{"prepare-2", "prepare-3"} {
				if outcome := prepare(id); outcome != "already_ready" {
					t.Fatalf("%s = %s, want already_ready", id, outcome)
				}
			}
			if got := fixture.launches(t); got != 1 {
				t.Fatalf("spawns=%d, want one", got)
			}
			// Only the first prepare resolved and ran an Operation; the others
			// found the parked process without resolving or projecting again.
			resolveMu.Lock()
			gotResolves := resolveCalls
			resolveMu.Unlock()
			if gotResolves != 1 {
				t.Fatalf("resolver calls=%d, want one", gotResolves)
			}
			logs, _ := filepath.Glob(filepath.Join(filepath.Dir(fixture.launchLog), "runtime-homes", "*", "*", "runner-diagnostics.log"))
			starts := 0
			for _, path := range logs {
				data, _ := os.ReadFile(path)
				starts += strings.Count(string(data), `"runtime.operation.start"`)
			}
			if starts != 1 {
				t.Fatalf("Operations started=%d in %v, want one", starts, logs)
			}
			d.WaitForOperations()
		})
	}
}

func TestProviderPrepareRepeatedPresenceHeartbeatsRenewPrestartIdle(t *testing.T) {
	for _, runtime := range []string{"codex", "antigravity"} {
		t.Run(runtime, func(t *testing.T) {
			fixture := newJoinProviderFixture(t, runtime)
			d := fixture.daemon
			if err := os.WriteFile(fixture.release, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			prepare := func(prepareID string) string {
				command := providerPrepareCommand(prepareID)
				command.RuntimeType = runtime
				if runtime == "antigravity" {
					command.Payload = mustJSON(map[string]any{
						"prepare_id": prepareID,
						"runtime":    map[string]any{"type": "antigravity"},
						"session":    map[string]any{"threadId": ""},
					})
				}
				if err := d.handleProviderPrepare(context.Background(), fixture.stream, command); err != nil {
					t.Fatal(err)
				}
				outcome, _ := waitForProviderPrepared(t, fixture.stream, prepareID)["outcome"].(string)
				return outcome
			}

			if outcome := prepare("prepare-initial"); outcome != "ready" {
				t.Fatalf("initial prepare = %s, want ready", outcome)
			}
			if !native.ContextHasParkedResident("context-1") {
				t.Fatal("initial prepare did not park a resident")
			}
			seq1 := native.PrestartIdleSeqForContext("context-1")
			if seq1 != 1 {
				t.Fatalf("initial prestart idle seq = %d, want 1", seq1)
			}
			pid1, err := os.ReadFile(fixture.pidFile)
			if err != nil {
				t.Fatal(err)
			}

			// Read-only ContextHasParkedResident must not mutate the idle generation.
			if !native.ContextHasParkedResident("context-1") {
				t.Fatal("parked prestart disappeared")
			}
			if got := native.PrestartIdleSeqForContext("context-1"); got != seq1 {
				t.Fatalf("read-only ContextHasParkedResident changed idle seq from %d to %d", seq1, got)
			}

			if outcome := prepare("prepare-heartbeat-1"); outcome != "already_ready" {
				t.Fatalf("heartbeat 1 = %s, want already_ready", outcome)
			}
			seq2 := native.PrestartIdleSeqForContext("context-1")
			if seq2 <= seq1 {
				t.Fatalf("heartbeat 1 idle seq = %d, want > %d", seq2, seq1)
			}

			if outcome := prepare("prepare-heartbeat-2"); outcome != "already_ready" {
				t.Fatalf("heartbeat 2 = %s, want already_ready", outcome)
			}
			seq3 := native.PrestartIdleSeqForContext("context-1")
			if seq3 <= seq2 {
				t.Fatalf("heartbeat 2 idle seq = %d, want > %d", seq3, seq2)
			}

			if got := fixture.launches(t); got != 1 {
				t.Fatalf("spawns during presence heartbeats = %d, want 1", got)
			}
			pid2, err := os.ReadFile(fixture.pidFile)
			if err != nil {
				t.Fatal(err)
			}
			if strings.TrimSpace(string(pid2)) != strings.TrimSpace(string(pid1)) {
				t.Fatalf("resident PID changed from %q to %q across presence heartbeats", strings.TrimSpace(string(pid1)), strings.TrimSpace(string(pid2)))
			}
			d.WaitForOperations()
		})
	}
}

// recordingExecBackend keeps the ExecOptions each Codex Execute receives, so a
// test compares what a reviewed prepare and its reviewed run hand the Runtime.
type recordingExecBackend struct {
	native.Runtime
	record func(native.RunSpec)
}

func (b recordingExecBackend) Start(ctx context.Context, prompt string, options native.RunSpec) (*native.Run, error) {
	b.record(options)
	return b.Runtime.Start(ctx, prompt, options)
}

// A reviewed Codex prepare must carry the same permission hook and MCP prompt
// configuration as the reviewed run it precedes, so the parked thread matches.
func TestProviderPrepareCodexCarriesReviewedRunHook(t *testing.T) {
	fixture := newJoinProviderFixture(t, "codex")
	d := fixture.daemon
	spec := fixture.spec
	spec.OperationKind, spec.PermissionReview, spec.CodexVersion = "run.start", true, "0.163.0"
	spec.Prompt, spec.ScopeID = "hello", "context-1"
	d.operationResolver = joinProviderResolver{spec: spec}
	var mu sync.Mutex
	var options []native.RunSpec
	d.executor.NewBackend = func(provider string, cfg native.Profile) (native.Runtime, error) {
		backend, err := native.Open(provider, cfg)
		if err != nil {
			return nil, err
		}
		return recordingExecBackend{Runtime: backend, record: func(o native.RunSpec) {
			mu.Lock()
			defer mu.Unlock()
			options = append(options, o)
		}}, nil
	}
	if err := os.WriteFile(fixture.release, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	execution, err := d.executor.Start(t.Context(), spec, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	<-execution.Result
	// The run leaves its resident parked; clear it so the prepare spawns its own.
	if _, err := native.StopParkedResidentsForContext("context-1"); err != nil {
		t.Fatal(err)
	}
	if err := d.handleProviderPrepare(t.Context(), fixture.stream, providerPrepareCommand("prepare-review")); err != nil {
		t.Fatal(err)
	}
	waitForProviderPrepared(t, fixture.stream, "prepare-review")
	mu.Lock()
	defer mu.Unlock()
	if len(options) != 2 {
		t.Fatalf("Codex executions=%d, want the run and the prepare", len(options))
	}
	run, prepare := options[0], options[1]
	if run.CodexPermissionHook == nil || prepare.CodexPermissionHook == nil {
		t.Fatalf("permission hook run=%v prepare=%v, want both", run.CodexPermissionHook != nil, prepare.CodexPermissionHook != nil)
	}
	if !reflect.DeepEqual(run.CodexPermissionHook.Config, prepare.CodexPermissionHook.Config) {
		t.Fatalf("prepare hook config differs from the reviewed run's")
	}
	// A prepare carries no Run attachments; the Runtime treats no MCP set as
	// the empty Daemon-owned one.
	if len(prepare.MCPServers) != 0 {
		t.Fatalf("provider prepare must carry no MCP set: %s", prepare.MCPServers)
	}
}

// joinPrepareThenRun parks a Codex prepare, waits pause, then runs the
// Context's first Operation, and returns the spawns and thread resumes.
func joinPrepareThenRun(t *testing.T, fixture joinProviderFixture, pause time.Duration) (spawns, resumes int) {
	t.Helper()
	d := fixture.daemon
	if err := os.WriteFile(fixture.release, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := d.handleProviderPrepare(context.Background(), fixture.stream, providerPrepareCommand("prepare-first")); err != nil {
		t.Fatal(err)
	}
	if payload := waitForProviderPrepared(t, fixture.stream, "prepare-first"); payload["outcome"] != "ready" {
		t.Fatalf("prepare payload=%v, want ready", payload)
	}
	time.Sleep(pause)
	start := startFromPrepare(prepareCommand("operation-first"))
	start.ExecutionContextKey = "context-1"
	if err := d.handleOperationStart(context.Background(), fixture.stream, start); err != nil {
		t.Fatal(err)
	}
	if terminal := fixture.waitForTerminal(t); terminal.Type != protocol.EventOperationCompleted {
		t.Fatalf("terminal=%s payload=%s, want operation.completed", terminal.Type, terminal.Payload)
	}
	d.WaitForOperations()
	methods, err := os.ReadFile(fixture.launchLog + ".methods")
	if err != nil {
		t.Fatal(err)
	}
	return fixture.launches(t), strings.Count(string(methods), "thread/resume\n")
}

// A Run whose Context has no MCP servers and no local tools still owns the
// Daemon's MCP namespace, as its prepare does, so adopting the prepared
// thread needs no second resume.
func TestProviderPrepareAdoptedByRunWithoutMCPProxies(t *testing.T) {
	fixture := newJoinProviderFixture(t, "codex")
	spawns, resumes := joinPrepareThenRun(t, fixture, 0)
	if spawns != 1 || resumes != 1 {
		t.Fatalf("spawns=%d resumes=%d, want one spawn and one resume", spawns, resumes)
	}
}

// A prepared process stays ready without any renewal, like a process a Run
// parked: no Web heartbeat decides its lifetime.
func TestProviderPreparedProcessOutlivesPresence(t *testing.T) {
	fixture := newJoinProviderFixture(t, "codex")
	spawns, resumes := joinPrepareThenRun(t, fixture, 300*time.Millisecond)
	if spawns != 1 || resumes != 1 {
		t.Fatalf("spawns=%d resumes=%d, want the prepared process adopted", spawns, resumes)
	}
}

// A Pi start that arrives while its Context's prepare is still booting Pi must
// join the prepare and adopt the parked process without spawning a second one.
func TestProviderPreparePiJoinedStartAdoptsPreparedProcess(t *testing.T) {
	fixture := newJoinProviderFixture(t, "pi")
	d := fixture.daemon
	d.openMCPProxies = mcpproxy.Open
	spec := fixture.spec
	spec.Prompt, spec.MCPRelays = "hello", json.RawMessage(`[]`)
	d.operationResolver = joinProviderResolver{spec: spec}

	session := map[string]any{"provider": "pi", "sessionId": joinClaudeSession, "lingerMaterialized": false}
	prepare := providerPrepareCommand("prepare-pi-join")
	prepare.RuntimeType = "pi"
	prepare.Payload = mustJSON(map[string]any{"prepare_id": "prepare-pi-join", "runtime": map[string]any{"type": "pi"}, "session": session})
	if err := d.handleProviderPrepare(context.Background(), fixture.stream, prepare); err != nil {
		t.Fatal(err)
	}
	fixture.waitForLaunch(t)

	start := startFromPrepare(prepareCommand("operation-pi-join"))
	start.RuntimeType, start.ExecutionContextKey = "pi", "context-1"
	start.Payload = mustJSON(map[string]any{"kind": "run.start", "runtime": map[string]any{"type": "pi"}, "session": session, "input": map[string]any{"type": "text", "text": "hello"}, "run_resources": map[string]any{"mcp_servers": []any{}}})
	if err := d.handleOperationStart(context.Background(), fixture.stream, start); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fixture.release, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if terminal := fixture.waitForTerminal(t); terminal.Type != protocol.EventOperationCompleted {
		t.Fatalf("terminal=%s payload=%s, want operation.completed", terminal.Type, terminal.Payload)
	}
	if payload := waitForProviderPrepared(t, fixture.stream, "prepare-pi-join"); payload["outcome"] != "ready" {
		t.Fatalf("prepare payload=%v, want ready", payload)
	}
	d.WaitForOperations()
	if got := fixture.launches(t); got != 1 {
		t.Fatalf("Pi spawns=%d, want one shared by the prepare and its start", got)
	}
}

// A Pi prepare and its adopting run.start must apply PinnedMinimalSkillsCache
// identically so piShape.systemPrompt matches byte-for-byte and the parked
// resident Pi process is reused with pinned <skills> in the static prefix and
// workspace-only skills in <additional-skills> at the tail.
func TestProviderPreparePiAdoptsResidentProcessWithPinnedMinimalSkills(t *testing.T) {
	fixture := newJoinProviderFixture(t, "pi")
	d := fixture.daemon
	d.openMCPProxies = mcpproxy.Open

	const (
		localModel = "localmodels-lib-qwen4/Qwen4-24K"
		staticPart = "StaticCoreMinimal"
		dynamic    = "DynamicMeta"
	)
	writeSkill := func(name, desc string) {
		t.Helper()
		dir := filepath.Join(fixture.spec.WorkingDirectory, ".agents", "skills", name)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte("---\ndescription: "+desc+"\n---\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeSkill("common-a", "Shared skill alpha.")
	writeSkill("extra-b", "Workspace extra skill beta.")

	cache := native.NewPinnedMinimalSkillsCache()
	seedPinnedSkills(cache, localModel, []native.PiSkillEntry{{Name: "common-a", Hint: "Shared skill alpha"}})
	d.pinnedMinimalSkills = cache

	capturedPrompt := filepath.Join(t.TempDir(), "captured-system-prompt.md")
	spec := fixture.spec
	spec.Environment = make(map[string]string, len(fixture.spec.Environment)+1)
	for k, v := range fixture.spec.Environment {
		spec.Environment[k] = v
	}
	spec.Environment["SYSTEM_PROMPT_COPY"] = capturedPrompt
	spec.Model = "pi-default"
	spec.DefaultModel = localModel
	spec.ContextWindow = 24 * 1024
	spec.SystemPrompt = staticPart + "\n\n" + dynamic
	spec.StaticPrefixBytes = len(staticPart)
	spec.Prompt, spec.MCPRelays = "hello", json.RawMessage(`[]`)
	d.operationResolver = joinProviderResolver{spec: spec}

	// Release gate immediately so prepare finishes parking before start arrives.
	if err := os.WriteFile(fixture.release, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	session := map[string]any{"provider": "pi", "sessionId": joinClaudeSession, "lingerMaterialized": false}
	prepare := providerPrepareCommand("prepare-pi-pinned")
	prepare.RuntimeType = "pi"
	prepare.Payload = mustJSON(map[string]any{"prepare_id": "prepare-pi-pinned", "runtime": map[string]any{"type": "pi", "model": "pi-default"}, "session": session})
	if err := d.handleProviderPrepare(context.Background(), fixture.stream, prepare); err != nil {
		t.Fatal(err)
	}
	if payload := waitForProviderPrepared(t, fixture.stream, "prepare-pi-pinned"); payload["outcome"] != "ready" {
		t.Fatalf("prepare payload=%v, want ready", payload)
	}

	start := startFromPrepare(prepareCommand("operation-pi-pinned"))
	start.RuntimeType, start.ExecutionContextKey = "pi", "context-1"
	start.Payload = mustJSON(map[string]any{"kind": "run.start", "runtime": map[string]any{"type": "pi", "model": "pi-default"}, "session": session, "input": map[string]any{"type": "text", "text": "hello"}, "run_resources": map[string]any{"mcp_servers": []any{}}})
	if err := d.handleOperationStart(context.Background(), fixture.stream, start); err != nil {
		t.Fatal(err)
	}
	if terminal := fixture.waitForTerminal(t); terminal.Type != protocol.EventOperationCompleted {
		t.Fatalf("terminal=%s payload=%s, want operation.completed", terminal.Type, terminal.Payload)
	}
	d.WaitForOperations()
	if got := fixture.launches(t); got != 1 {
		t.Fatalf("Pi spawns=%d, want 1 (pinned skills system prompt must match across prepare and start)", got)
	}
	rawPrompt, err := os.ReadFile(capturedPrompt)
	if err != nil {
		t.Fatalf("read captured system prompt: %v", err)
	}
	gotPrompt := string(rawPrompt)
	skillsIdx := strings.Index(gotPrompt, "<skills>")
	dynIdx := strings.Index(gotPrompt, dynamic)
	extraIdx := strings.Index(gotPrompt, "<additional-skills>")
	if skillsIdx < 0 || dynIdx < 0 || extraIdx < 0 || !(skillsIdx < dynIdx && dynIdx < extraIdx) {
		t.Fatalf("unexpected pinned prompt layout (skills=%d dynamic=%d extra=%d):\n%s", skillsIdx, dynIdx, extraIdx, gotPrompt)
	}
}

// An Antigravity start that arrives while its Context's prepare is still
// warming ACP must join the prepare and adopt the parked process without
// spawning a second one.
func TestProviderPrepareAntigravityJoinedStartAdoptsPreparedProcess(t *testing.T) {
	fixture := newJoinProviderFixture(t, "antigravity")
	d := fixture.daemon
	d.openMCPProxies = mcpproxy.Open
	spec := fixture.spec
	spec.Prompt, spec.MCPRelays = "hello", json.RawMessage(`[]`)
	d.operationResolver = joinProviderResolver{spec: spec}

	session := map[string]any{"threadId": ""}
	prepare := providerPrepareCommand("prepare-agy-join")
	prepare.RuntimeType = "antigravity"
	prepare.Payload = mustJSON(map[string]any{"prepare_id": "prepare-agy-join", "runtime": map[string]any{"type": "antigravity"}, "session": session})
	if err := d.handleProviderPrepare(context.Background(), fixture.stream, prepare); err != nil {
		t.Fatal(err)
	}
	fixture.waitForLaunch(t)

	start := startFromPrepare(prepareCommand("operation-agy-join"))
	start.RuntimeType, start.ExecutionContextKey = "antigravity", "context-1"
	start.Payload = mustJSON(map[string]any{"kind": "run.start", "runtime": map[string]any{"type": "antigravity"}, "session": session, "input": map[string]any{"type": "text", "text": "hello"}, "run_resources": map[string]any{"mcp_servers": []any{}}})
	if err := d.handleOperationStart(context.Background(), fixture.stream, start); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fixture.release, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if terminal := fixture.waitForTerminal(t); terminal.Type != protocol.EventOperationCompleted {
		t.Fatalf("terminal=%s payload=%s, want operation.completed", terminal.Type, terminal.Payload)
	}
	if payload := waitForProviderPrepared(t, fixture.stream, "prepare-agy-join"); payload["outcome"] != "ready" {
		t.Fatalf("prepare payload=%v, want ready", payload)
	}
	d.WaitForOperations()
	if got := fixture.launches(t); got != 1 {
		t.Fatalf("Antigravity spawns=%d, want one shared by the prepare and its start", got)
	}
	methods, err := os.ReadFile(fixture.launchLog + ".methods")
	if err != nil {
		t.Fatal(err)
	}
	text := string(methods)
	if strings.Count(text, "initialize\n") != 1 || strings.Count(text, "session/list\n") != 1 || strings.Count(text, "session/new\n") != 1 || strings.Count(text, "session/prompt\n") != 1 {
		t.Fatalf("unexpected ACP method sequence:\n%s", text)
	}
}

func newCrossRuntimeJoinFixture(t *testing.T, contextKey, codexRelease string) (d *Daemon, stream *fakeStream, codexLaunchLog, agyLaunchLog, agyRelease, codexPIDFile string) {
	t.Helper()
	root := t.TempDir()
	sed, err := exec.LookPath("sed")
	if err != nil {
		t.Fatal(err)
	}
	sleep, err := exec.LookPath("sleep")
	if err != nil {
		t.Fatal(err)
	}
	codexScript := filepath.Join(root, "codex")
	agyScript := filepath.Join(root, "antigravity")
	if err := os.WriteFile(codexScript, []byte(joinCodexScript), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(agyScript, []byte(joinAntigravityScript), 0o700); err != nil {
		t.Fatal(err)
	}
	codexLaunchLog = filepath.Join(root, "codex-launches")
	agyLaunchLog = filepath.Join(root, "agy-launches")
	agyRelease = filepath.Join(root, "agy-release")
	codexPIDFile = filepath.Join(root, "codex-pid")
	agyPIDFile := filepath.Join(root, "agy-pid")

	baseEnv := func(launchLog, releaseGate, pidFile string) map[string]string {
		return map[string]string{
			"HOME": root, "CODEX_HOME": filepath.Join(root, ".codex"), "PATH": "/usr/bin:/bin",
			"LAUNCH_LOG": launchLog, "RELEASE_GATE": releaseGate, "PID_FILE": pidFile,
			"LINGER_TEST_SED": sed, "LINGER_TEST_SLEEP": sleep,
		}
	}
	specs := map[string]provider.OperationSpec{
		"codex": {
			OperationKind: "run.start", Provider: "codex", ExecutablePath: codexScript, WorkingDirectory: root,
			CodexVersion: "0.0.0-test", Environment: baseEnv(codexLaunchLog, codexRelease, codexPIDFile),
			TenantID: "tenant-1", OwnerActorID: "owner-1", AgentID: "agent-1", ScopeID: contextKey,
			ResumeSessionID: "thread-1", Timeout: 30 * time.Second,
		},
		"antigravity": {
			OperationKind: "run.start", Provider: "antigravity", ExecutablePath: agyScript, WorkingDirectory: root,
			CodexVersion: "0.0.0-test", Environment: baseEnv(agyLaunchLog, agyRelease, agyPIDFile),
			TenantID: "tenant-1", OwnerActorID: "owner-1", AgentID: "agent-1", ScopeID: contextKey,
			Timeout: 30 * time.Second,
		},
	}
	stream = &fakeStream{}
	d, err = newTestDaemon(t, Options{
		ComputerID: "computer-1", ControlPlane: fakeControlPlane{stream: stream}, IdentityStore: fakeStore{},
		OperationResolver: multiRuntimePrepareResolver{specs: specs},
		Executor:          provider.Executor{RuntimeHomeRoot: filepath.Join(root, "runtime-homes"), TempBase: filepath.Join(root, "temp")},
	})
	if err != nil {
		t.Fatal(err)
	}
	d.operationStream = stream
	t.Cleanup(func() {
		_ = os.WriteFile(agyRelease, nil, 0o600)
		d.cancelProviderPrepares(providerPrepareAll, "test_cleanup")
		_, _ = native.StopParkedResidentsForContext(contextKey)
		d.WaitForOperations()
		native.FlushTimings()
	})
	return d, stream, codexLaunchLog, agyLaunchLog, agyRelease, codexPIDFile
}

func TestProviderPrepareCrossRuntimeSwitchReplacesParkedAndInFlightResidents(t *testing.T) {
	assertCodexStopped := func(t *testing.T, codexPIDFile string) {
		t.Helper()
		codexPIDBytes, err := os.ReadFile(codexPIDFile)
		if err != nil {
			t.Fatal(err)
		}
		codexPID, err := strconv.Atoi(strings.TrimSpace(string(codexPIDBytes)))
		if err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(5 * time.Second)
		for syscall.Kill(codexPID, 0) == nil && time.Now().Before(deadline) {
			time.Sleep(15 * time.Millisecond)
		}
		if syscall.Kill(codexPID, 0) == nil {
			t.Fatalf("old codex resident pid %d is still alive", codexPID)
		}
	}

	launchCount := func(t *testing.T, logPath string) int {
		t.Helper()
		data, err := os.ReadFile(logPath)
		if os.IsNotExist(err) {
			return 0
		}
		if err != nil {
			t.Fatal(err)
		}
		return strings.Count(string(data), "x")
	}

	makePrepareCmd := func(contextKey, runtimeType, prepareID string) protocol.Command {
		cmd := providerPrepareCommand(prepareID)
		cmd.ExecutionContextKey = contextKey
		cmd.RuntimeType = runtimeType
		session := map[string]any{"threadId": "thread-1"}
		if runtimeType == "antigravity" {
			session = map[string]any{"threadId": ""}
		}
		cmd.Payload = mustJSON(map[string]any{
			"prepare_id": prepareID,
			"runtime":    map[string]any{"type": runtimeType},
			"session":    session,
		})
		return cmd
	}

	t.Run("parked_codex_replaced_by_antigravity_and_same_runtime_renews_idle", func(t *testing.T) {
		const contextKey = "context-cross-parked"
		codexRelease := filepath.Join(t.TempDir(), "codex-release")
		d, stream, codexLog, agyLog, agyRelease, codexPIDFile := newCrossRuntimeJoinFixture(t, contextKey, codexRelease)
		if err := os.WriteFile(codexRelease, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(agyRelease, nil, 0o600); err != nil {
			t.Fatal(err)
		}

		// Park Codex first.
		if err := d.handleProviderPrepare(context.Background(), stream, makePrepareCmd(contextKey, "codex", "prep-codex-1")); err != nil {
			t.Fatal(err)
		}
		if payload := waitForProviderPrepared(t, stream, "prep-codex-1"); payload["outcome"] != "ready" {
			t.Fatalf("codex prepare = %v, want ready", payload)
		}
		if !native.TouchParkedResidentForContextRuntime("codex", contextKey) {
			t.Fatal("expected parked codex resident")
		}

		// Switching the same Context to Antigravity must NOT return already_ready:
		// it stops the parked Codex resident and prestarts Antigravity.
		if err := d.handleProviderPrepare(context.Background(), stream, makePrepareCmd(contextKey, "antigravity", "prep-agy-1")); err != nil {
			t.Fatal(err)
		}
		if payload := waitForProviderPrepared(t, stream, "prep-agy-1"); payload["outcome"] != "ready" {
			t.Fatalf("antigravity prepare after codex parked = %v, want ready", payload)
		}
		if got := launchCount(t, agyLog); got != 1 {
			t.Fatalf("antigravity launches = %d, want 1", got)
		}
		if got := launchCount(t, codexLog); got != 1 {
			t.Fatalf("codex launches = %d, want 1", got)
		}
		if native.TouchParkedResidentForContextRuntime("codex", contextKey) {
			t.Fatal("parked codex resident should have been retired and stopped")
		}
		if !native.TouchParkedResidentForContextRuntime("antigravity", contextKey) {
			t.Fatal("expected parked antigravity resident")
		}
		assertCodexStopped(t, codexPIDFile)

		// Repeated same-runtime prepare still returns already_ready and renews
		// the parked prestart idle generation.
		seqBefore := native.PrestartIdleSeqForContext(contextKey)
		if err := d.handleProviderPrepare(context.Background(), stream, makePrepareCmd(contextKey, "antigravity", "prep-agy-2")); err != nil {
			t.Fatal(err)
		}
		if payload := waitForProviderPrepared(t, stream, "prep-agy-2"); payload["outcome"] != "already_ready" {
			t.Fatalf("repeated antigravity prepare = %v, want already_ready", payload)
		}
		if got := launchCount(t, agyLog); got != 1 {
			t.Fatalf("antigravity launches after heartbeat = %d, want still 1", got)
		}
		if seqAfter := native.PrestartIdleSeqForContext(contextKey); seqAfter <= seqBefore {
			t.Fatalf("prestart idle seq = %d, want > %d", seqAfter, seqBefore)
		}
		d.WaitForOperations()
	})

	t.Run("inflight_codex_prepare_canceled_by_antigravity_prepare", func(t *testing.T) {
		const contextKey = "context-cross-inflight"
		d, stream, codexLog, agyLog, agyRelease, codexPIDFile := newCrossRuntimeJoinFixture(t, contextKey, "")
		if err := os.WriteFile(agyRelease, nil, 0o600); err != nil {
			t.Fatal(err)
		}

		if err := d.handleProviderPrepare(context.Background(), stream, makePrepareCmd(contextKey, "codex", "prep-codex-inflight")); err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(10 * time.Second)
		for {
			methods, err := os.ReadFile(codexLog + ".methods")
			if err != nil && !os.IsNotExist(err) {
				t.Fatal(err)
			}
			if strings.Contains(string(methods), "thread/resume\n") {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("codex prepare did not reach thread/resume")
			}
			time.Sleep(10 * time.Millisecond)
		}

		if err := d.handleProviderPrepare(context.Background(), stream, makePrepareCmd(contextKey, "antigravity", "prep-agy-supersede")); err != nil {
			t.Fatal(err)
		}
		if payload := waitForProviderPrepared(t, stream, "prep-codex-inflight"); payload["outcome"] != "canceled" {
			t.Fatalf("superseded codex prepare = %v, want canceled", payload)
		}
		assertCodexStopped(t, codexPIDFile)
		if payload := waitForProviderPrepared(t, stream, "prep-agy-supersede"); payload["outcome"] != "ready" {
			t.Fatalf("antigravity replacement prepare = %v, want ready", payload)
		}
		if got := launchCount(t, agyLog); got != 1 {
			t.Fatalf("antigravity launches = %d, want 1", got)
		}
		if !native.TouchParkedResidentForContextRuntime("antigravity", contextKey) {
			t.Fatal("expected parked antigravity resident after superseding codex")
		}
		if native.TouchParkedResidentForContextRuntime("codex", contextKey) {
			t.Fatal("canceled codex prepare must not remain parked")
		}
		d.WaitForOperations()
	})
}
