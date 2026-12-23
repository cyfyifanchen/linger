package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

// RoomWarmupPlan authorizes a single prefill. Only a conclusive denial can be cached.
type RoomWarmupPlan struct {
	Probed  bool
	Reason  string
	Request *native.PiWarmupRequest
}

func (l *Library) roomWarmupTarget(model string) (runtimeObservation, string, uint64) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if remote := l.remote[NormalizeLocalPiModel(model)]; remote != nil && !remote.spec.runtime.roomWarmupDisabled {
		return remote.spec.runtime, "", 0
	}
	if !l.closed && l.current != nil && l.current.Available {
		for _, row := range l.current.Models {
			if row.ID != model && !sameLocalPiModel(row.PiModel, model) {
				continue
			}
			o := l.runtimeByModel[row.ID]
			if !o.matches(row) || o.roomWarmupDisabled {
				break
			}
			var ram uint64
			if l.current.Host != nil {
				ram = l.current.Host.RamTotalBytes
			}
			for _, spec := range l.specs {
				if sameLocalPiModel(spec.PiModel, row.PiModel) && sameEndpointRoot(spec.BaseURL, o.baseURL) {
					return o, spec.APIKeyFile, ram
				}
			}
		}
	}
	return runtimeObservation{}, "", 0
}

// ProbeRoomWarmup asks the deployment for a decision and fences it against a reload.
func (l *Library) ProbeRoomWarmup(ctx context.Context, model string) RoomWarmupPlan {
	o, keyFile, ram := l.roomWarmupTarget(model)
	if o.instanceID == "" {
		return RoomWarmupPlan{}
	}
	tool, gen := l.toolHandle.Snapshot()
	probe, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	client, id, err := l.clientForLoad(probe, model, o.modelID, tool, gen)
	if err != nil || id != o.instanceID {
		return RoomWarmupPlan{Reason: "unavailable"}
	}
	var result RoomWarmupPlan
	if client != nil {
		raw, err := client.readInstance(probe, o.modelID, o.instanceID, "room-warmup", 8192)
		if err != nil || json.Unmarshal(raw, &result) != nil || !result.valid() {
			return RoomWarmupPlan{Reason: "unavailable"}
		}
	} else if kitpolicy.SupportsRoomWarmup(o.engineFamily) {
		result = InspectRoomWarmup(ctx, o.engineFamily, o.baseURL, l.roomWarmupKey(o, keyFile), ram)
	}
	if current, _, _ := l.roomWarmupTarget(model); current.instanceID != o.instanceID || current.baseURL != o.baseURL || (!IsRemoteKitModel(model) && gen != l.toolHandle.Generation()) {
		return RoomWarmupPlan{}
	}
	return result
}

func (l *Library) roomWarmupKey(o runtimeObservation, keyFile string) string {
	if key := readTelemetryAPIKey(keyFile); key != "" {
		return key
	}
	tool := l.currentTool()
	if tool == nil || tool.StateDirectory == "" {
		return ""
	}
	if index, ok := readRuntimeIndex(tool.StateDirectory); ok {
		if record, found := matchDiskModelByID(index.models, o.modelID); found && sameEndpointRoot(record.BaseURL, o.baseURL) {
			if key := readTelemetryAPIKey(record.APIKeyFile); key != "" {
				return key
			}
		}
	}
	for _, record := range scanLibraryModelFiles(tool.StateDirectory).records {
		if record.ID == o.modelID && sameEndpointRoot(record.BaseURL, o.baseURL) {
			return readTelemetryAPIKey(record.APIKeyFile)
		}
	}
	return ""
}

// InspectRoomWarmup restricts the Kit's single metadata action to the selected loopback service.
func InspectRoomWarmup(ctx context.Context, engine, baseURL, apiKey string, hostRAM uint64) RoomWarmupPlan {
	var plan RoomWarmupPlan
	if !kitpolicy.SupportsRoomWarmup(engine) || validatedLoopbackURL(baseURL) == "" {
		return plan
	}
	const timeout = 2 * time.Second
	requested := false
	err := kitpolicy.Inspect(ctx, map[string]any{"op": "room_warmup", "engine": engine, "host_ram_bytes": hostRAM}, func(a kitpolicy.Action) (any, error) {
		if requested || a.Action != "metadata" || !validProbePath(a.Path) {
			return nil, errAdapterAction
		}
		requested = true
		client := newLoopbackProbeClient(timeout)
		defer client.CloseIdleConnections()
		body, reason := readLoopbackResponse(ctx, client, loopbackEngineURL(baseURL, a.Path), apiKey, timeout)
		if reason != "" || !json.Valid(body) {
			return nil, errAdapterAction
		}
		return map[string]any{"doc": json.RawMessage(body)}, nil
	}, &plan)
	if err != nil || !requested || !plan.valid() {
		return RoomWarmupPlan{Reason: "unavailable"}
	}
	return plan
}

func (plan RoomWarmupPlan) valid() bool {
	return plan.Probed && optionName.MatchString(plan.Reason) && (plan.Request == nil || validWarmupRequest(*plan.Request, "", true))
}

var errAdapterAction = errors.New("invalid Kit probe action")

func validProbePath(path string) bool {
	if len(path) > 256 || !strings.HasPrefix(path, "/") || strings.Contains(path, "//") || strings.Contains(path, "..") {
		return false
	}
	for _, r := range path {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("/._-", r)) {
			return false
		}
	}
	return true
}
