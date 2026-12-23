package localmodels

import (
	"context"
	"errors"
	"slices"
	"strings"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	kitInstanceHeader = "X-LocalModels-Instance"
	kitModelHeader    = "X-LocalModels-Model"
)

// Only the inference profile uses the Kit origin. Local lifecycle, probes and
// status still refer to the original deployment, even across a Kit restart.
func (spec DirectPiModelSpec) piEndpoint() piProviderEntry {
	// Direct servers can close idle sockets before Pi reuses them.
	headers := map[string]string{"Connection": "close"}
	if c := spec.kit; c != nil {
		headers[kitInstanceHeader] = spec.runtime.instanceID
		if !IsRemoteKitModel(spec.PiModel) {
			// Existing Agent selectors contain the served alias, not the library ID.
			headers[kitModelHeader] = spec.libraryID
		}
		return piProviderEntry{BaseURL: c.origin + "/v1", APIKey: c.token, Headers: headers}
	}
	return piProviderEntry{BaseURL: strings.TrimRight(strings.TrimSpace(spec.BaseURL), "/"), APIKey: escapePiConfigLiteral(readLocalAPIKey(spec.APIKeyFile)), Headers: headers}
}

// A control-only Kit keeps its original profile. Once chat is advertised,
// a missing load identity must never downgrade a request to the engine.
func (c *KitClient) bindChat(specs []DirectPiModelSpec) error {
	if c == nil || !c.chat {
		return nil
	}
	for i := range specs {
		spec := &specs[i]
		if !ValidModelID(spec.libraryID) || !runtimeInstanceID.MatchString(spec.runtime.instanceID) ||
			!sameLocalPiModel(spec.PiModel, spec.Provider+"/"+spec.Model) ||
			spec.API != "openai-completions" || IsRemoteKitModel(spec.PiModel) {
			return errors.New("invalid Kit chat binding")
		}
		spec.kit = c
	}
	return nil
}

func (spec DirectPiModelSpec) kitExited() bool {
	if spec.kit != nil {
		select {
		case <-spec.kit.done:
			return true
		default:
		}
	}
	return false
}

// Both waking and background invocations need the live parent's credentials.
// Reading status never triggers a load. A healthy binding costs no I/O.
func (l *Library) ensureChatBinding(ctx context.Context, selector string) error {
	if !IsLocalRuntimeModel(selector) || IsRemoteKitModel(selector) {
		return nil
	}
	l.mu.Lock()
	refresh := l.current == nil || !l.current.Available
	if !refresh {
		row := l.rowLocked(func(row wire.LocalModel) bool { return sameLocalPiModel(row.PiModel, selector) })
		refresh = row != nil && row.State == "loaded" && !slices.ContainsFunc(l.specs, func(spec DirectPiModelSpec) bool {
			return sameLocalPiModel(spec.PiModel, selector) && !spec.kitExited()
		})
	}
	l.mu.Unlock()
	if refresh && l.currentTool().hasModelServer() {
		if snapshot := l.Refresh(ctx); !snapshot.Available || ctx.Err() != nil {
			return &LocalModelLoadError{Code: CodeToolFailed, ModelID: selector}
		}
	}
	return nil
}
