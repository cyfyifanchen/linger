package localmodels

import (
	"context"
	"log/slog"
	"strconv"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// byokBackfillTimeout bounds one asynchronous legacy BYOK metadata backfill
// sequence (server metadata and streaming json_schema probes) off the
// active turn critical path.
const byokBackfillTimeout = 3*byokMetadataTimeout + 2*byokNativeSchemaProbeTimeout + 2*time.Second

const (
	// byokBackfillInitialBackoff and byokBackfillMaxBackoff bound per-endpoint
	// exponential cooldown after transient BYOK backfill probe failures so
	// slow or failing endpoints are not re-probed on every user turn.
	byokBackfillInitialBackoff = 30 * time.Second
	byokBackfillMaxBackoff     = 15 * time.Minute
)

type byokBackfillBackoff struct {
	failures  int
	nextRetry time.Time
}

func (m *ModelSource) currentTime() time.Time {
	if m.now != nil {
		return m.now()
	}
	return time.Now()
}

func byokBackfillBackoffDelay(failures int) time.Duration {
	if failures <= 1 {
		return byokBackfillInitialBackoff
	}
	shift := min(failures-1, 5)
	delay := byokBackfillInitialBackoff << shift
	if delay > byokBackfillMaxBackoff {
		return byokBackfillMaxBackoff
	}
	return delay
}

func (m *ModelSource) scheduleByokBackfill(snapshot ByokCredentials, expectedGen uint64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.closed && m.byokGeneration == expectedGen {
		m.scheduleByokBackfillLocked(snapshot)
	}
}

func (m *ModelSource) scheduleByokBackfillLocked(snapshot ByokCredentials) {
	if !kitpolicy.Available() {
		return
	}
	endpointKey := byokNativeSchemaProbeKey(snapshot)
	if backoff, ok := m.byokBackfillCooldown[endpointKey]; ok && m.currentTime().Before(backoff.nextRetry) {
		return
	}
	if m.bgCtx == nil {
		m.bgCtx, m.bgCancel = context.WithCancel(context.Background())
	}
	if m.byokBackfillActive == nil {
		m.byokBackfillActive = make(map[string]uint64)
	}
	gen := m.byokGeneration
	if activeGen, active := m.byokBackfillActive[endpointKey]; active && activeGen == gen {
		return
	}
	m.byokBackfillActive[endpointKey] = gen
	bgCtx := m.bgCtx
	m.bgWG.Add(1)

	go func() {
		defer m.bgWG.Done()
		runCtx, cancel := context.WithTimeout(bgCtx, byokBackfillTimeout)
		transientFailure := m.runByokBackfill(runCtx, snapshot, gen)
		cancel()

		m.mu.Lock()
		if activeGen, ok := m.byokBackfillActive[endpointKey]; ok && activeGen == gen {
			delete(m.byokBackfillActive, endpointKey)
		}
		if m.byokGeneration == gen && !m.closed {
			if transientFailure {
				if m.byokBackfillCooldown == nil {
					m.byokBackfillCooldown = make(map[string]byokBackfillBackoff)
				}
				failures := m.byokBackfillCooldown[endpointKey].failures + 1
				m.byokBackfillCooldown[endpointKey] = byokBackfillBackoff{
					failures:  failures,
					nextRetry: m.currentTime().Add(byokBackfillBackoffDelay(failures)),
				}
			} else {
				delete(m.byokBackfillCooldown, endpointKey)
			}
		}
		m.mu.Unlock()
	}()
}

// waitByokBackfill blocks until all scheduled asynchronous BYOK backfill
// goroutines finish. Used by tests to synchronize without polling sleeps.
func (m *ModelSource) waitByokBackfill() {
	m.bgWG.Wait()
}

func (m *ModelSource) runByokBackfill(ctx context.Context, snapshot ByokCredentials, expectedGen uint64) bool {
	transientFailure := false
	if m.needsByokThinkingBackfill(snapshot) {
		updated, failed := m.backfillByokThinkingControlWithGen(ctx, snapshot, expectedGen)
		if failed {
			transientFailure = true
		}
		if updated {
			if reloaded, loadErr := LoadByokCredentials(m.stateDir); loadErr == nil && reloaded != nil {
				snapshot = *reloaded
				m.syncByokProfileAfterBackfill(snapshot, expectedGen)
			}
		}
	}
	if m.needsByokNativeJSONSchemaBackfill(snapshot) {
		if _, failed := m.backfillByokNativeJSONSchemaWithGen(ctx, snapshot, expectedGen); failed {
			transientFailure = true
		}
	}
	return transientFailure
}

func (m *ModelSource) syncByokProfileAfterBackfill(snapshot ByokCredentials, expectedGen uint64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed || m.byokGeneration != expectedGen {
		return
	}
	current, err := LoadByokCredentials(m.stateDir)
	if err != nil || current == nil || byokThinkingProbeKey(*current) != byokThinkingProbeKey(snapshot) {
		return
	}
	overlay := ReadOverlay(m.stateDir)
	if overlay != nil && overlay.Mode == "byok" {
		previousPaths := m.readExecutableRuntimePaths()
		if _, err := m.withSettingsSyncWriteLocked(func() (wire.ModelSourceStatus, error) {
			return m.materializeByokLocked(*current, previousPaths)
		}); err != nil {
			slog.Warn("local_models.byok_backfill_sync_failed", "error", err)
		}
		return
	}
	if overlay != nil && overlay.Mode == "subscription" {
		if _, ok := readManagedPiModels(ManagedPiDir(m.stateDir))[byokPiProviderID]; !ok {
			return
		}
	}
	resolvedBaseURL, resolvedAPI, _, err := m.ensureByokTargetLocked(*current)
	if err != nil {
		slog.Warn("local_models.byok_backfill_sync_failed", "error", err)
		return
	}
	if _, err := m.withSettingsSyncWriteLocked(func() (wire.ModelSourceStatus, error) {
		_, _, syncErr := SyncByokProviderOnly(m.stateDir, *current, resolvedBaseURL, resolvedAPI)
		return wire.ModelSourceStatus{}, syncErr
	}); err != nil {
		slog.Warn("local_models.byok_backfill_sync_failed", "error", err)
	}
}

func byokThinkingProbeKey(creds ByokCredentials) string {
	return creds.BaseURL + creds.Path + "|" + creds.ModelID
}

func (m *ModelSource) needsByokThinkingBackfill(creds ByokCredentials) bool {
	if creds.Protocol != "openai-chat" || creds.ThinkingControl != "" {
		return false
	}
	_, private, err := ValidateByokURL(creds.BaseURL)
	if err != nil || !private {
		return false
	}
	m.mu.Lock()
	alreadyProbed := m.byokThinkingProbedKey == byokThinkingProbeKey(creds)
	m.mu.Unlock()
	return !alreadyProbed
}

// backfillByokThinkingControl performs a singleflight-coordinated one-time-per-
// endpoint metadata probe for legacy private BYOK credentials saved before
// thinking_control existed, persisting a definitive result to byok.json so
// future runs stay off-network while leaving transient empty failures uncached.
func (m *ModelSource) backfillByokThinkingControl(ctx context.Context, snapshot ByokCredentials) (updated, transientFailure bool) {
	m.mu.Lock()
	gen := m.byokGeneration
	m.mu.Unlock()
	return m.backfillByokThinkingControlWithGen(ctx, snapshot, gen)
}

func (m *ModelSource) backfillByokThinkingControlWithGen(ctx context.Context, snapshot ByokCredentials, expectedGen uint64) (updated, transientFailure bool) {
	probeKey := byokThinkingProbeKey(snapshot)
	_, private, urlErr := ValidateByokURL(snapshot.BaseURL)
	if urlErr != nil || !private {
		return false, false
	}

	m.mu.Lock()
	if m.closed || m.byokGeneration != expectedGen || m.byokThinkingProbedKey == probeKey {
		m.mu.Unlock()
		return false, false
	}
	if waitCh, inFlight := m.byokThinkingInFlight[probeKey]; inFlight {
		m.mu.Unlock()
		select {
		case <-waitCh:
		case <-ctx.Done():
		}
		return false, false
	}
	if m.byokThinkingInFlight == nil {
		m.byokThinkingInFlight = make(map[string]chan struct{})
	}
	done := make(chan struct{})
	m.byokThinkingInFlight[probeKey] = done
	m.mu.Unlock()

	defer func() {
		m.mu.Lock()
		if m.byokThinkingInFlight[probeKey] == done {
			delete(m.byokThinkingInFlight, probeKey)
		}
		m.mu.Unlock()
		close(done)
	}()

	detected := discoverByokMetadata(ctx, m.httpClient, ByokEndpoint{BaseURL: snapshot.BaseURL, Path: snapshot.Path, APIKey: snapshot.APIKey, Private: private, Protocol: "openai-chat", Concurrency: 1}, nil).thinkingControl
	if detected == "" {
		m.mu.Lock()
		if m.byokGeneration == expectedGen && m.byokThinkingProbedKey == probeKey {
			m.byokThinkingProbedKey = ""
		}
		m.mu.Unlock()
		return false, true
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed || m.byokGeneration != expectedGen {
		return false, false
	}
	current, err := LoadByokCredentials(m.stateDir)
	if err != nil || current == nil || byokThinkingProbeKey(*current) != probeKey {
		return false, false
	}
	m.byokThinkingProbedKey = probeKey
	if current.ThinkingControl != "" {
		return false, false
	}
	current.ThinkingControl = detected
	// A pending control may have produced a schema result without any
	// effort or template parameters. Recheck with the resolved wire format.
	if len(current.SupportedEfforts) > 0 && current.schemaThinking() != snapshot.schemaThinking() {
		current.NativeJSONSchema = ""
		current.NativeJSONSchemaProbeVersion = 0
		current.ReasoningBudgetSupported = false
		current.StreamingLowSupported = false
		m.byokNativeSchemaProbedKey = ""
	}
	if err := SaveByokCredentials(m.stateDir, *current); err != nil {
		slog.Warn("local_models.byok_thinking_control_save_failed", "error", err)
		return false, false
	}
	return true, false
}

func byokNativeSchemaProbeKey(creds ByokCredentials) string {
	// A hot update must fence in-flight probes and retry cooldowns from an older policy.
	return strconv.Itoa(kitpolicy.Current().SchemaProbe.Current) + "|" + creds.RequestURL() + "|" + creds.ModelID
}

func (m *ModelSource) needsByokNativeJSONSchemaBackfill(creds ByokCredentials) bool {
	if creds.Protocol != "openai-chat" || !needsByokNativeJSONSchemaReprobe(creds) {
		return false
	}
	_, private, err := ValidateByokURL(creds.BaseURL)
	if err != nil || !private {
		return false
	}
	m.mu.Lock()
	alreadyProbed := m.byokNativeSchemaProbedKey == byokNativeSchemaProbeKey(creds)
	m.mu.Unlock()
	return !alreadyProbed
}

// backfillByokNativeJSONSchema performs a singleflight-coordinated one-time-
// per-endpoint structured output probe for legacy private BYOK credentials
// saved before native_json_schema existed, persisting a definitive result to
// byok.json while leaving transient empty failures uncached.
func (m *ModelSource) backfillByokNativeJSONSchema(ctx context.Context, snapshot ByokCredentials) (updated, transientFailure bool) {
	m.mu.Lock()
	gen := m.byokGeneration
	m.mu.Unlock()
	return m.backfillByokNativeJSONSchemaWithGen(ctx, snapshot, gen)
}

func (m *ModelSource) backfillByokNativeJSONSchemaWithGen(ctx context.Context, snapshot ByokCredentials, expectedGen uint64) (updated, transientFailure bool) {
	probeKey := byokNativeSchemaProbeKey(snapshot)
	endpoint, urlErr := snapshot.probeEndpoint()
	if urlErr != nil || !endpoint.Private {
		return false, false
	}

	m.mu.Lock()
	if m.closed || m.byokGeneration != expectedGen || m.byokNativeSchemaProbedKey == probeKey {
		m.mu.Unlock()
		return false, false
	}
	if waitCh, inFlight := m.byokNativeSchemaInFlight[probeKey]; inFlight {
		m.mu.Unlock()
		select {
		case <-waitCh:
		case <-ctx.Done():
		}
		return false, false
	}
	if m.byokNativeSchemaInFlight == nil {
		m.byokNativeSchemaInFlight = make(map[string]chan struct{})
	}
	done := make(chan struct{})
	m.byokNativeSchemaInFlight[probeKey] = done
	m.mu.Unlock()

	defer func() {
		m.mu.Lock()
		if m.byokNativeSchemaInFlight[probeKey] == done {
			delete(m.byokNativeSchemaInFlight, probeKey)
		}
		m.mu.Unlock()
		close(done)
	}()

	info, _ := fetchPrivateStatus(ctx, m.httpClient, endpoint.BaseURL+endpoint.Path, endpoint.APIKey, endpoint.Private)
	detected, version, streaming := probeByokSchemaWithStatus(ctx, m.httpClient, endpoint, snapshot.ThinkingControl, info.Schema)
	if detected == "" {
		m.mu.Lock()
		if m.byokGeneration == expectedGen && m.byokNativeSchemaProbedKey == probeKey {
			m.byokNativeSchemaProbedKey = ""
		}
		m.mu.Unlock()
		return false, true
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed || m.byokGeneration != expectedGen {
		return false, false
	}
	current, err := LoadByokCredentials(m.stateDir)
	if err != nil || current == nil || byokNativeSchemaProbeKey(*current) != probeKey {
		return false, false
	}
	if len(current.SupportedEfforts) > 0 && current.schemaThinking() != snapshot.schemaThinking() {
		return false, false
	}
	if !needsByokNativeJSONSchemaReprobe(*current) {
		return false, false
	}
	current.NativeJSONSchema = detected
	current.NativeJSONSchemaProbeVersion = version
	current.ReasoningBudgetSupported = streaming.budget
	current.StreamingLowSupported = streaming.low
	if current.Engine == "" && info.Engine != "" {
		current.Engine = info.Engine
	}
	if current.Concurrency < minByokConcurrency && current.ProbedSlots == 0 && info.ServingSlots > 0 {
		current.ProbedSlots = info.ServingSlots
	}
	if err := SaveByokCredentials(m.stateDir, *current); err != nil {
		slog.Warn("local_models.byok_native_json_schema_save_failed", "error", err)
		return false, true
	}
	if snapshot.ThinkingControl != "" {
		// Only an attempted budget check can time out. Missing thinking
		// control has its own retry policy in the metadata probe.
		if needsByokNativeJSONSchemaReprobe(*current) {
			return true, true
		}
		m.byokNativeSchemaProbedKey = probeKey
	}
	return true, false
}
