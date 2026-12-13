package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	// providerPrepareTimeout bounds one prepare's spawn and resume. A start
	// joining an in-flight prepare waits no longer than this.
	providerPrepareTimeout = 20 * time.Second
	// piProviderPrepareTimeout gives Pi room for its 30s RPC startup budget
	// plus Context View preparation and thinking-level setup.
	piProviderPrepareTimeout = 40 * time.Second
	// receiptReasonLimit is the contract's limit on a receipt reason.
	receiptReasonLimit = 512
)

func providerPrepareTimeoutFor(runtimeType string) time.Duration {
	if runtimeType == "pi" {
		return piProviderPrepareTimeout
	}
	return providerPrepareTimeout
}

// providerPrepare is the Daemon's record of one in-flight provider prepare for
// an execution context, so a start can join it. It is dropped when the prepare
// finishes; its parked process is then owned by the native resident table and
// lives like any parked process.
type providerPrepare struct {
	id               string
	agentID          string
	runtimeType      string
	runtimeModel     string
	contextKey       string
	roomRuntimeEpoch uint64
	startedAt        time.Time
	cancel           context.CancelFunc
	done             chan struct{}
	parkedOnly       bool
	mu               sync.Mutex
	canceled         bool
	warmPrefix       bool
	composeSeq       uint64
}

func providerPrepareRequestedModel(runtimeType string, rawRuntime json.RawMessage) string {
	if runtimeType != "pi" || len(rawRuntime) == 0 {
		return ""
	}
	var rt struct {
		Model string `json:"model"`
	}
	if json.Unmarshal(rawRuntime, &rt) != nil {
		return ""
	}
	return strings.TrimSpace(rt.Model)
}

func (p *providerPrepare) upgradeWarmPrefix(composeSeq uint64, advanceSeq bool) {
	p.mu.Lock()
	p.warmPrefix = true
	if composeSeq > 0 && (p.composeSeq == 0 || (advanceSeq && composeSeq > p.composeSeq)) {
		p.composeSeq = composeSeq
	}
	p.mu.Unlock()
}

type providerPrepareRequest struct {
	PrepareID      string          `json:"prepare_id"`
	Runtime        json.RawMessage `json:"runtime"`
	SessionOptions json.RawMessage `json:"session_options"`
	Session        json.RawMessage `json:"session"`
	// RunContext carries only the reviewed Run's authorization flags.
	RunContext json.RawMessage `json:"run_context"`
	WarmPrefix bool            `json:"warm_prefix,omitempty"`
}

// handleProviderPrepare admits one prepare without taking the Context's
// Operation slot or the Operation ledger.
func (d *Daemon) handleProviderPrepare(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	return d.handleProviderPrepareWithComposeSeq(ctx, stream, command, 0)
}

func (d *Daemon) handleProviderPrepareWithComposeSeq(ctx context.Context, stream transport.Stream, command protocol.Command, preassignedComposeSeq uint64) error {
	var request providerPrepareRequest
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return fmt.Errorf("decode provider preparation: %w", err)
	}
	if request.PrepareID == "" || command.ExecutionContextKey == "" {
		return errors.New("provider preparation is incomplete")
	}
	if !d.runtimeEnabled(command.RuntimeType) {
		return d.sendProviderPrepared(ctx, stream, command, request.PrepareID, "not_eligible", "Runtime is not enabled on this Computer", 0)
	}
	if !supportsProviderPrepareRuntime(command.RuntimeType) {
		return d.sendProviderPrepared(ctx, stream, command, request.PrepareID, "not_eligible", "Provider prepare is supported only for Codex, Claude, Pi, Antigravity, and ACP", 0)
	}
	key := command.ExecutionContextKey
	runtimeModel := providerPrepareRequestedModel(command.RuntimeType, request.Runtime)
	slog.Info("runner.provider.prepare", "phase", "received", "prepare_id", request.PrepareID,
		"execution_context_key", key, "agent_id", command.AgentID, "warm_prefix", request.WarmPrefix)
	roomRuntimeEpoch, composeSeq := d.recordRoomPresencePrepare(key, command.RuntimeType, runtimeModel, request.WarmPrefix, preassignedComposeSeq)
	d.admissionMu.Lock()
	if d.draining {
		d.admissionMu.Unlock()
		return d.sendProviderPrepared(ctx, stream, command, request.PrepareID, "not_eligible", "Local Computer Daemon is draining", 0)
	}
	if d.runtimeCleanupUnconfirmed(command.RuntimeType) {
		d.admissionMu.Unlock()
		return d.sendProviderPrepared(ctx, stream, command, request.PrepareID, "not_eligible", cleanupUnconfirmedMessage, 0)
	}
	d.activeMu.Lock()
	stopped := d.locallyStopped[command.AgentID]
	activeOps := len(d.activeOperations)
	d.activeMu.Unlock()
	if stopped {
		d.admissionMu.Unlock()
		return d.sendProviderPrepared(ctx, stream, command, request.PrepareID, "not_eligible", "Agent Runner is locally stopped", 0)
	}
	var supersedes *providerPrepare
	var retireOther func() (int, error)
	touchParked := d.touchParkedResident
	if touchParked == nil {
		touchParked = native.TouchParkedResidentForContextRuntime
	}
	parkedOnly := false
	d.providerPrepareMu.Lock()
	if inFlight := d.providerPrepares[key]; inFlight != nil {
		if inFlight.id == request.PrepareID {
			if request.WarmPrefix && inFlight.runtimeType == "pi" && command.RuntimeType == "pi" && inFlight.runtimeModel == runtimeModel && inFlight.roomRuntimeEpoch == roomRuntimeEpoch {
				inFlight.upgradeWarmPrefix(composeSeq, false)
			}
			d.providerPrepareMu.Unlock()
			d.admissionMu.Unlock()
			// The in-flight prepare's own receipt answers the repeated id.
			return nil
		}
		replaceObsoletePiCompose := inFlight.runtimeType == "pi" &&
			command.RuntimeType == "pi" &&
			request.WarmPrefix &&
			roomRuntimeEpoch > 0 &&
			!localmodels.IsByokRuntimeModel(runtimeModel) &&
			(inFlight.runtimeModel != runtimeModel || inFlight.roomRuntimeEpoch != roomRuntimeEpoch)
		if inFlight.runtimeType == command.RuntimeType && !replaceObsoletePiCompose {
			if request.WarmPrefix && inFlight.runtimeType == "pi" && command.RuntimeType == "pi" && inFlight.runtimeModel == runtimeModel && inFlight.roomRuntimeEpoch == roomRuntimeEpoch {
				inFlight.upgradeWarmPrefix(composeSeq, true)
			}
			d.providerPrepareMu.Unlock()
			d.admissionMu.Unlock()
			return d.sendProviderPrepared(ctx, stream, command, request.PrepareID, "already_ready", "Provider process is already being prepared for this Context", 0)
		}
		inFlight.mu.Lock()
		inFlight.canceled = true
		inFlight.mu.Unlock()
		if inFlight.cancel != nil {
			inFlight.cancel()
		}
		cancellationSource := "runtime_switched"
		if replaceObsoletePiCompose {
			cancellationSource = "warmup_superseded"
		}
		slog.Info("runner.provider.prepare", "phase", "cancel_requested", "prepare_id", inFlight.id,
			"execution_context_key", inFlight.contextKey, "cancellation_source", cancellationSource)
		if inFlight.parkedOnly {
			delete(d.providerPrepares, key)
		} else {
			supersedes = inFlight
		}
	}
	// Only a cold predecessor owns the runtime home. Recheck residency after
	// canceling a read-only resolve so its replacement stays off the start path.
	if supersedes == nil && touchParked(command.RuntimeType, key) {
		// Every presence hint is a prepare; a Context that already has a parked
		// process for the requested Runtime is ready without resolving or
		// projecting anything again, while renewing an unadopted prestart's
		// idle deadline and retiring stale parked processes of other Runtimes.
		retireOther = native.RetireOtherParkedResidentsForContext(command.RuntimeType, key)
		d.cleanupWG.Add(1)
		_, _, isMetaRoom := parseMetaRoomContextKey(key)
		if !(request.WarmPrefix && command.RuntimeType == "pi" && d.warmupRoomPrefix != nil && isMetaRoom && activeOps == 0) {
			d.providerPrepareMu.Unlock()
			d.admissionMu.Unlock()
			go func() {
				defer d.cleanupWG.Done()
				if _, err := retireOther(); err != nil {
					slog.Warn("runner.resident.stop_failed", "provider", command.RuntimeType,
						"execution_context_key", key, "reason", "runtime_switched", "error", err)
				}
			}()
			return d.sendProviderPrepared(ctx, stream, command, request.PrepareID, "already_ready", "Provider process is already parked for this Context", 0)
		}
		// Track the read-only compose resolve in d.providerPrepares so Drain,
		// StopAgentRunner, connection loss, session compaction, and real starts
		// can cancel it immediately without ever blocking on it.
		parkedOnly = true
	}
	prepareCtx, cancel := context.WithTimeout(ctx, providerPrepareTimeoutFor(command.RuntimeType))
	entry := &providerPrepare{
		id: request.PrepareID, agentID: command.AgentID, runtimeType: command.RuntimeType,
		runtimeModel: runtimeModel, contextKey: key, roomRuntimeEpoch: roomRuntimeEpoch,
		startedAt: time.Now(), cancel: cancel, done: make(chan struct{}),
		parkedOnly: parkedOnly, warmPrefix: request.WarmPrefix && command.RuntimeType == "pi",
		composeSeq: composeSeq,
	}
	d.providerPrepares[key] = entry
	d.preparationWG.Add(1)
	d.providerPrepareMu.Unlock()
	d.admissionMu.Unlock()

	if retireOther != nil {
		go func() {
			defer d.cleanupWG.Done()
			if _, err := retireOther(); err != nil {
				slog.Warn("runner.resident.stop_failed", "provider", command.RuntimeType,
					"execution_context_key", key, "reason", "runtime_switched", "error", err)
			}
		}()
	}

	go func() {
		defer d.preparationWG.Done()
		d.runProviderPrepare(ctx, prepareCtx, stream, command, request, entry, supersedes)
	}()
	return nil
}

func supportsProviderPrepareRuntime(runtimeType string) bool {
	return runtimeType == "codex" || runtimeType == "claude" || runtimeType == "pi" || runtimeType == "antigravity" || runtimeType == "acp"
}

func (d *Daemon) runProviderPrepare(connCtx, ctx context.Context, stream transport.Stream, command protocol.Command, request providerPrepareRequest, entry *providerPrepare, supersedes *providerPrepare) {
	if supersedes != nil {
		// Wait unconditionally for the canceled predecessor to release its
		// runtime home before this prepare either runs or clears providerPrepares.
		<-supersedes.done
	}
	var (
		outcome, reason string
		resolvedSpec    provider.OperationSpec
		specReady       bool
	)
	if err := ctx.Err(); err != nil {
		if errors.Is(err, context.Canceled) {
			outcome, reason = "canceled", "Provider prepare canceled"
		} else {
			outcome, reason = "failed", "Provider prepare deadline exceeded"
		}
	} else {
		// A compaction holds the Context's parked process; the prepare runs after it.
		if !entry.parkedOnly {
			d.interruptSessionCompact(ctx, entry.contextKey, "provider_prepare")
			if _, err := native.StopOtherParkedResidentsForContext(entry.runtimeType, entry.contextKey); err != nil {
				slog.Warn("runner.resident.stop_failed", "provider", entry.runtimeType,
					"execution_context_key", entry.contextKey, "reason", "runtime_switched", "error", err)
			}
		}
		outcome, reason, resolvedSpec, specReady = d.executeProviderPrepare(ctx, command, request, entry.parkedOnly)
	}
	// A parked process is detached from this context, so releasing it here
	// only frees the deadline timer.
	entry.cancel()
	d.providerPrepareMu.Lock()
	if d.providerPrepares[entry.contextKey] == entry {
		delete(d.providerPrepares, entry.contextKey)
	}
	d.providerPrepareMu.Unlock()
	entry.mu.Lock()
	canceled := entry.canceled
	warmPrefix := (request.WarmPrefix && command.RuntimeType == "pi") || entry.warmPrefix
	composeSeq := entry.composeSeq
	entry.mu.Unlock()
	close(entry.done)
	if canceled {
		// A process the prepare parked anyway stays like any parked process; an
		// Agent stop or drain that canceled it also stops what is parked.
		outcome, reason = "canceled", "Provider prepare canceled"
	}
	duration := time.Since(entry.startedAt)
	if err := d.sendProviderPrepared(context.WithoutCancel(ctx), stream, command, entry.id, outcome, reason, duration); err != nil {
		slog.Debug("runner.provider.prepare receipt unavailable", "prepare_id", entry.id)
	}
	if !canceled && connCtx.Err() == nil && specReady && warmPrefix && (outcome == "ready" || outcome == "already_ready") {
		d.maybeScheduleRoomPrefixWarmup(command, resolvedSpec, entry.roomRuntimeEpoch, composeSeq)
	}
}

func (d *Daemon) resolveProviderPrepareSpec(ctx context.Context, command protocol.Command, request providerPrepareRequest, parkedOnly bool) (provider.OperationSpec, string, string) {
	if !supportsProviderPrepareRuntime(command.RuntimeType) {
		return provider.OperationSpec{}, "not_eligible", "Provider prepare is supported only for Codex, Claude, Pi, Antigravity, and ACP"
	}
	start := map[string]any{
		"kind": "run.start", "runtime": request.Runtime,
		"session_options": request.SessionOptions, "session": request.Session,
	}
	if len(request.RunContext) > 0 {
		start["run_context"] = request.RunContext
	}
	payload, err := json.Marshal(start)
	if err != nil {
		return provider.OperationSpec{}, "failed", "encode provider preparation request"
	}
	// A prepare never changes the View under a running Operation of its Context.
	// A parked-only compose resolve is strictly read-only and never re-materializes
	// or mutates the Context View on disk.
	if !parkedOnly && !d.contextHasActiveOperation(command) {
		if err := d.ensureContextView(ctx, command, command.ContextViewRef); err != nil {
			return provider.OperationSpec{}, "not_eligible", redact.Text(err.Error())
		}
	}
	spec, err := d.operationResolver.Resolve(ctx, command, payload)
	if err != nil {
		if parkedOnly {
			return provider.OperationSpec{}, "already_ready", "Provider process is already parked for this Context"
		}
		return provider.OperationSpec{}, "not_eligible", redact.Text(err.Error())
	}
	spec = bindOperationSpec(command, spec)
	// A Claude or Pi pre-start may create its session. Codex, Antigravity, and ACP
	// also prepare blank rooms that have no retained session yet.
	resumable := command.RuntimeType == "codex" || command.RuntimeType == "antigravity" || command.RuntimeType == "acp" || spec.ResumeSessionID != "" || spec.CreateProviderSessionID != ""
	if spec.Provider != command.RuntimeType || spec.OperationKind != "run.start" || !resumable {
		if parkedOnly {
			return provider.OperationSpec{}, "already_ready", "Provider process is already parked for this Context"
		}
		return provider.OperationSpec{}, "not_eligible", "Provider session is not resumable for provider preparation"
	}
	if command.RuntimeType == "pi" && (d.isLocalModelStandby(spec.Provider, spec.Model) ||
		(spec.Model == "" && d.modelInvokeUnready != nil && d.modelInvokeUnready("pi"))) {
		if parkedOnly {
			return provider.OperationSpec{}, "already_ready", "Provider process is already parked for this Context"
		}
		return provider.OperationSpec{}, "not_eligible", "Local model is on standby"
	}
	if command.RuntimeType == "pi" {
		if parkedOnly {
			// Parked-only compose warm-up never touches the model gateway and
			// does not schedule local KV warm-up for BYOK Pi models.
			if localmodels.IsByokRuntimeModel(spec.Model) || d.isByokRun(spec) {
				return provider.OperationSpec{}, "already_ready", "Provider process is already parked for this Context"
			}
		} else if localmodels.IsByokRuntimeModel(spec.Model) {
			if _, err := d.ensureModelGateway(ctx, spec.Provider, spec.Model, false); err != nil {
				return provider.OperationSpec{}, "not_eligible", redact.Text(err.Error())
			}
		}
	}
	d.applyLocalModelPiProfile(&spec)
	spec.SupportsActivityProgress = d.activityProgress.Load()
	spec.ContextWindow = d.resolveLocalModelContextWindow(spec.Provider, spec.Model, spec.ContextWindow)
	return spec, "", ""
}

// executeProviderPrepare resolves the start's spec through the same resolver
// as run.start, without input, and parks a resumed thread (Codex) or a
// pre-started CLI (Claude, Pi, Antigravity, ACP). It never submits a turn and never
// fails a real start.
func (d *Daemon) executeProviderPrepare(ctx context.Context, command protocol.Command, request providerPrepareRequest, parkedOnly bool) (outcome, reason string, resolved provider.OperationSpec, specReady bool) {
	spec, earlyOutcome, earlyReason := d.resolveProviderPrepareSpec(ctx, command, request, parkedOnly)
	if earlyOutcome != "" {
		return earlyOutcome, earlyReason, provider.OperationSpec{}, false
	}
	if parkedOnly {
		return "already_ready", "Provider process is already parked for this Context", spec, true
	}
	d.executor.SyncPiCompactionSettings(spec)
	result, err := d.executor.PrepareProvider(ctx, spec)
	if err != nil {
		if errors.Is(ctx.Err(), context.Canceled) {
			return "canceled", "Provider prepare canceled", provider.OperationSpec{}, false
		}
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return "failed", "Provider prepare deadline exceeded", provider.OperationSpec{}, false
		}
		if errors.Is(err, native.ErrProviderPrepareNotEligible) {
			return "not_eligible", redact.Text(err.Error()), provider.OperationSpec{}, false
		}
		return "failed", redact.Text(err.Error()), provider.OperationSpec{}, false
	}
	if result.PreparedParked {
		return "ready", "", spec, true
	}
	return "already_ready", "Provider process is already parked for this Context", spec, true
}

// cancelProviderPrepares cancels every matching in-flight prepare. A canceled
// prepare that still parks is refused by the resident fence when the caller
// also stops the Context's or Agent's parked processes. Read-only parkedOnly
// prepares are removed from d.providerPrepares immediately because they hold
// no runtime home claim.
func (d *Daemon) cancelProviderPrepares(match func(*providerPrepare) bool, source string) {
	d.providerPrepareMu.Lock()
	defer d.providerPrepareMu.Unlock()
	for _, entry := range d.providerPrepares {
		if !match(entry) {
			continue
		}
		entry.mu.Lock()
		entry.canceled = true
		entry.mu.Unlock()
		entry.cancel()
		if entry.parkedOnly {
			delete(d.providerPrepares, entry.contextKey)
		}
		slog.Info("runner.provider.prepare", "phase", "cancel_requested", "prepare_id", entry.id,
			"execution_context_key", entry.contextKey, "cancellation_source", source)
	}
}

func providerPrepareForAgent(agentID string) func(*providerPrepare) bool {
	return func(entry *providerPrepare) bool { return entry.agentID == agentID }
}

func providerPrepareForRuntime(runtimeType string) func(*providerPrepare) bool {
	return func(entry *providerPrepare) bool { return entry.runtimeType == runtimeType }
}

func providerPrepareParkedOnly(entry *providerPrepare) bool { return entry.parkedOnly }

func providerPrepareParkedOnlyForContext(contextKey string) func(*providerPrepare) bool {
	return func(entry *providerPrepare) bool {
		return entry.parkedOnly && entry.contextKey == contextKey
	}
}

func providerPrepareAll(*providerPrepare) bool { return true }

// providerPrepareInFlight reports whether a cold prepare for the Context still
// holds its runtime home claim. A start must join it instead of claiming the
// home; read-only parkedOnly warm-up resolves never hold a runtime home claim.
func (d *Daemon) providerPrepareInFlight(contextKey string) bool {
	if contextKey == "" {
		return false
	}
	d.providerPrepareMu.Lock()
	defer d.providerPrepareMu.Unlock()
	entry := d.providerPrepares[contextKey]
	return entry != nil && !entry.parkedOnly
}

// joinProviderPrepare lets a start wait for an in-flight cold prepare of its
// Context so the start adopts the parked process instead of spawning a second
// one. A read-only parkedOnly compose resolve is canceled and skipped
// immediately without waiting. A stale prepare of a different Runtime is
// canceled first so a cross-Runtime start does not wait for the wrong process
// to finish warming. A failed or absent prepare changes nothing for the start.
func (d *Daemon) joinProviderPrepare(ctx context.Context, command protocol.Command) {
	key := command.ExecutionContextKey
	if key == "" {
		return
	}
	d.providerPrepareMu.Lock()
	entry := d.providerPrepares[key]
	if entry != nil && entry.parkedOnly {
		entry.mu.Lock()
		entry.canceled = true
		entry.mu.Unlock()
		if entry.cancel != nil {
			entry.cancel()
		}
		delete(d.providerPrepares, key)
		d.providerPrepareMu.Unlock()
		slog.Info("runner.provider.prepare", "phase", "skipped_parked_only_by_start", "prepare_id", entry.id,
			"execution_context_key", key, "operation_id", command.OperationID)
		return
	}
	if entry != nil && entry.runtimeType != "" && command.RuntimeType != "" && entry.runtimeType != command.RuntimeType {
		entry.mu.Lock()
		entry.canceled = true
		entry.mu.Unlock()
		if entry.cancel != nil {
			entry.cancel()
		}
		slog.Info("runner.provider.prepare", "phase", "cancel_requested", "prepare_id", entry.id,
			"execution_context_key", key, "cancellation_source", "runtime_switched", "operation_id", command.OperationID)
	}
	d.providerPrepareMu.Unlock()
	if entry == nil {
		return
	}
	slog.Info("runner.provider.prepare", "phase", "joined_by_start", "prepare_id", entry.id,
		"execution_context_key", key, "operation_id", command.OperationID)
	select {
	case <-entry.done:
	case <-ctx.Done():
	}
}

func (d *Daemon) sendProviderPrepared(ctx context.Context, stream transport.Stream, command protocol.Command, prepareID, outcome, reason string, duration time.Duration) error {
	payload := wire.ProviderPrepared{
		Type: wire.TypePrepared, Target: wire.TargetProvider, CommandID: command.CommandID, RunnerID: command.RunnerID,
		PrepareID: prepareID, ExecutionContextKey: command.ExecutionContextKey, Outcome: outcome,
		DurationMs: uint64(max(duration.Milliseconds(), 0)), Reason: receiptReason(reason),
	}
	slog.Info("runner.provider.prepare", "phase", outcome, "prepare_id", prepareID,
		"execution_context_key", command.ExecutionContextKey, "duration_ms", duration.Milliseconds(),
		"reason", redact.Text(payload.Reason))
	return stream.Send(ctx, protocol.Event{
		Type: protocol.EventProviderPrepared, ProtocolVersion: command.ProtocolVersion, CommandID: command.CommandID,
		SentAt: time.Now().UTC(), Payload: mustJSON(payload),
	})
}

// receiptReason is a receipt reason trimmed to the contract's limit.
func receiptReason(reason string) string {
	reason = strings.TrimSpace(reason)
	if runes := []rune(reason); len(runes) > receiptReasonLimit {
		reason = string(runes[:receiptReasonLimit])
	}
	return reason
}
