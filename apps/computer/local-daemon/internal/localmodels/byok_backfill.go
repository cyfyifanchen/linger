package localmodels

import (
	"context"
	"log/slog"
	"time"
)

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

// A Computer has one saved API source. Replacing it advances the generation
// and detaches any outstanding check for the previous credentials.
func (m *ModelSource) scheduleByokBackfill(snapshot ByokCredentials, gen uint64) {
	if snapshot.Protocol != "openai-chat" || !needsByokNativeJSONSchemaReprobe(snapshot) {
		return
	}
	endpoint, err := snapshot.probeEndpoint()
	if err != nil || !endpoint.Private {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed || m.byokGeneration != gen || m.byokBackfillActive || m.currentTime().Before(m.byokBackfillCooldown.nextRetry) {
		return
	}
	if m.bgCtx == nil {
		m.bgCtx, m.bgCancel = context.WithCancel(context.Background())
	}
	ctx := m.bgCtx
	m.byokBackfillActive = true
	m.bgWG.Add(1)
	go func() {
		defer m.bgWG.Done()
		detected := probeByokSchema(ctx, m.httpClient, endpoint, endpoint.requestEffort())
		m.mu.Lock()
		defer m.mu.Unlock()
		if m.closed || m.byokGeneration != gen {
			return
		}
		m.byokBackfillActive = false
		current, err := LoadByokCredentials(m.stateDir)
		if err != nil || !endpoint.matches(current) || !needsByokNativeJSONSchemaReprobe(*current) {
			return
		}
		if detected != "" {
			current.NativeJSONSchema = detected
			current.NativeJSONSchemaProbeVersion = byokStreamingSchemaVersion
			err = SaveByokCredentials(m.stateDir, *current)
			if err == nil {
				m.byokBackfillCooldown = byokBackfillBackoff{}
				return
			}
			slog.Warn("local_models.byok_native_json_schema_save_failed", "error", err)
		}
		retry := &m.byokBackfillCooldown
		retry.failures++
		retry.nextRetry = m.currentTime().Add(byokBackfillBackoffDelay(retry.failures))
	}()
}
