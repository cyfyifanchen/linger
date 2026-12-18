package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"math"
	"strings"
	"time"
)

// The runtime index is the engine's description of its activity endpoints.
// Only send the deployment key to the same origin as the live catalog row.
func idleProbeTarget(rec diskModelRecord, endpoint string) (engineTelemetryTarget, bool) {
	base, ok := parseLoopbackHTTPURL(endpoint, true)
	if !ok || rec.State != "loaded" {
		return engineTelemetryTarget{}, false
	}
	switch strings.ToLower(base.Hostname()) {
	case "127.0.0.1", "localhost", "::1":
	default:
		return engineTelemetryTarget{}, false
	}
	origin := base.Scheme + "://" + base.Host
	if advertised := rec.effectiveBaseURL(); advertised != "" && !loopbackSameHost(advertised, base.Host) {
		return engineTelemetryTarget{}, false
	}
	resolve := func(raw string) (string, bool) {
		if raw == "" {
			return "", true
		}
		if strings.HasPrefix(raw, "/") && !strings.HasPrefix(raw, "//") {
			raw = origin + raw
		}
		return raw, loopbackSameHost(raw, base.Host)
	}
	if _, ok := resolve(rec.HealthURL); !ok || rec.HealthURL == "" && rec.effectiveBaseURL() == "" {
		return engineTelemetryTarget{}, false
	}
	target := engineTelemetryTarget{baseURL: origin}
	if target.slotsURL, ok = resolve(rec.SlotsURL); !ok {
		return engineTelemetryTarget{}, false
	}
	if target.metricsURL, ok = resolve(rec.MetricsURL); !ok {
		return engineTelemetryTarget{}, false
	}
	if rec.NeedsAuth {
		target.apiKey = readTelemetryAPIKey(rec.APIKeyFile)
		if target.apiKey == "" {
			return engineTelemetryTarget{}, false
		}
	}
	return target, true
}

func (l *Library) engineActivityIdle(ctx context.Context, rec diskModelRecord, endpoint string) bool {
	target, ok := idleProbeTarget(rec, endpoint)
	if !ok {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	client := newEngineTelemetryClient()
	if target.slotsURL != "" {
		body, failure := scrapeLoopback(ctx, client, target.slotsURL, target)
		var slots []activitySlot
		if failure != "" || json.Unmarshal(body, &slots) != nil || !idleSlots(slots) {
			return false
		}
	}
	if target.metricsURL != "" {
		body, failure := scrapeLoopback(ctx, client, target.metricsURL, target)
		body = bytes.TrimSpace(body)
		if failure != "" || len(body) == 0 {
			return false
		}
		if body[0] == '{' {
			idle, complete := idleActivityJSON(body, l.now(), l.engines.cooldown)
			if !idle || complete {
				return idle
			}
		} else if !idleRequestCounters(body) {
			return false
		}
	}
	if target.slotsURL != "" {
		return true
	}
	body, failure := scrapeLoopback(ctx, client, target.baseURL+"/v1/status", target)
	idle, complete := idleActivityJSON(body, l.now(), l.engines.cooldown)
	return failure == "" && idle && complete
}

type activitySlot struct {
	Processing *bool `json:"is_processing"`
}

func idleSlots(slots []activitySlot) bool {
	for _, slot := range slots {
		if slot.Processing == nil || *slot.Processing {
			return false
		}
	}
	return slots != nil
}

func inactiveState(state string) bool {
	return state == "" || state == "idle" || state == "sleeping"
}

// A partial live report can veto a restart. Require queue and execution
// counters or a slot report before accepting it as proof of idleness.
func idleActivityJSON(body []byte, now time.Time, cooldown time.Duration) (idle, complete bool) {
	var doc struct {
		Live struct {
			State     string  `json:"state"`
			Queued    *uint64 `json:"queued"`
			Running   *uint64 `json:"running"`
			Waiting   *uint64 `json:"waiting"`
			Admitting *uint64 `json:"admitting"`
			Slots     []struct {
				State string `json:"state"`
			} `json:"slots"`
		} `json:"live"`
		Activity struct {
			InFlight    *uint64 `json:"in_flight"`
			Queued      *uint64 `json:"queued_requests"`
			LastRequest float64 `json:"last_request_at"`
		} `json:"activity"`
		Slots []activitySlot `json:"slots"`
	}
	if json.Unmarshal(body, &doc) != nil || !inactiveState(doc.Live.State) {
		return false, false
	}
	live, activity := doc.Live, doc.Activity
	for _, slot := range live.Slots {
		if !inactiveState(slot.State) {
			return false, false
		}
	}
	for _, count := range []*uint64{live.Queued, live.Running, live.Waiting, live.Admitting, activity.InFlight, activity.Queued} {
		if count != nil && *count > 0 {
			return false, false
		}
	}
	if activity.LastRequest > 0 && activity.LastRequest > float64(now.Add(-cooldown).UnixMilli())/1000 {
		return false, false
	}
	if doc.Slots != nil && !idleSlots(doc.Slots) {
		return false, false
	}
	complete = doc.Slots != nil || activity.InFlight != nil && activity.Queued != nil ||
		live.Queued != nil && live.Running != nil && live.Waiting != nil && live.Admitting != nil
	return complete || live.State != "" || live.Slots != nil, complete
}

func idleRequestCounters(body []byte) bool {
	var processing, deferred bool
	for line := range strings.SplitSeq(string(body), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		name, value, ok := parsePrometheusSample(line)
		if !ok {
			return false
		}
		switch name {
		case "llamacpp:requests_processing":
			processing = true
		case "llamacpp:requests_deferred":
			deferred = true
		default:
			continue
		}
		if math.IsNaN(value) || math.IsInf(value, 0) || value != 0 {
			return false
		}
	}
	return processing && deferred
}
