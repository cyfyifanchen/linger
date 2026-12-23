package localmodels

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
)

// The dot is outside the alphabet used for local deployment slugs.
const remoteKitPrefix = localPiProviderPrefix + "remote."

// IsRemoteKitModel distinguishes an explicitly configured Kit from local deployments and BYOK.
func IsRemoteKitModel(selector string) bool {
	return strings.HasPrefix(NormalizeLocalPiModel(selector), remoteKitPrefix)
}

func (c *KitClient) remoteProvider(id string) string {
	// Each model needs its own instance header, even on a shared server.
	sum := sha256.Sum256([]byte(c.origin + "/" + id))
	return fmt.Sprintf("%s%x", remoteKitPrefix, sum[:12])
}

// Check the inference surface at connection time. Earlier HTTP Kits only
// exposed runtime metadata.
func (c *KitClient) offersChat(ctx context.Context, specs ...DirectPiModelSpec) bool {
	raw, err := c.get(ctx, "/v1/models", "", maxStatusOutputBytes)
	type model struct {
		ID       string `json:"id"`
		Instance string `json:"instance_id"`
	}
	var doc struct {
		Data []model `json:"data"`
	}
	if err != nil || json.Unmarshal(raw, &doc) != nil || doc.Data == nil {
		return false
	}
	for _, spec := range specs {
		if !slices.Contains(doc.Data, model{spec.libraryID, spec.runtime.instanceID}) {
			return false
		}
	}
	return true
}

func (c *KitClient) remoteSpec(ctx context.Context, id string) (DirectPiModelSpec, error) {
	models, err := c.Runtimes(ctx)
	if err != nil {
		return DirectPiModelSpec{}, err
	}
	for _, r := range models {
		if r.ModelID != id || r.Inference.Protocol != "openai-chat" {
			continue
		}
		provider := c.remoteProvider(id)
		spec := DirectPiModelSpec{
			kit: c, libraryID: id, Provider: provider, PiModel: provider + "/" + id, Model: id, Name: id,
			API: piAPIForProtocol(r.Inference.Protocol), BaseURL: c.origin + "/v1", Efforts: r.Inference.Efforts,
		}
		spec.runtime = runtimeObservation{modelID: id, instanceID: r.InstanceID, piModel: spec.PiModel, baseURL: spec.BaseURL}
		spec.applyRuntimeFacts(kitpolicy.Current(), r)
		return spec, nil
	}
	return DirectPiModelSpec{}, errors.New("no matching Kit chat model")
}

type remoteLoad struct {
	spec     DirectPiModelSpec
	instance *PiModelInstance
}

func (l *Library) remoteFor(model string) *remoteLoad {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.remote[NormalizeLocalPiModel(model)]
}

// Pi's private profile is the only persisted connection. Refresh once at
// Run admission so a reload cannot silently change a running Agent's limits.
func (l *Library) ensureRemoteKit(ctx context.Context, selector string) error {
	provider, id, _ := strings.Cut(selector, "/")
	failed := &LocalModelLoadError{Code: CodeToolFailed, ModelID: id}
	if !ValidModelID(id) || l.stateDirectory == "" {
		return failed
	}
	probe, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	stop := context.AfterFunc(l.ctx, cancel)
	defer stop()
	// Serialize only updates for this selector. Waiting consumes the same
	// admission budget as discovery and can be interrupted by cancellation.
	for {
		l.mu.Lock()
		wait := l.remoteChecks[selector]
		if wait == nil {
			l.remoteChecks[selector] = make(chan struct{})
			l.mu.Unlock()
			break
		}
		l.mu.Unlock()
		select {
		case <-probe.Done():
			return probe.Err()
		case <-wait:
		}
	}
	defer func() {
		l.mu.Lock()
		close(l.remoteChecks[selector])
		delete(l.remoteChecks, selector)
		l.mu.Unlock()
	}()
	if probe.Err() != nil {
		return probe.Err()
	}
	prior := l.remoteFor(selector)
	entry := readManagedPiModels(ManagedPiDir(l.stateDirectory))[provider]
	origin, ok := strings.CutSuffix(entry.BaseURL, "/v1")
	if !ok || findExistingPiModel(entry, id) == nil {
		return failed
	}
	var c *KitClient
	if prior != nil && prior.spec.kit.origin == origin && prior.spec.kit.token == entry.APIKey {
		c = prior.spec.kit
	} else {
		client, err := NewKitClient(origin, entry.APIKey)
		if err != nil || client.remoteProvider(id) != provider {
			return failed
		}
		c = client
	}
	spec, err := c.remoteSpec(probe, id)
	if probe.Err() != nil {
		if prior == nil || prior.spec.kit != c {
			c.Close()
		}
		return probe.Err()
	}
	if err != nil {
		c.Close()
		if prior != nil {
			l.mu.Lock()
			delete(l.remote, selector)
			l.cancelPrefixWarmupLocked(selector)
			l.mu.Unlock()
			if prior.spec.kit != c {
				prior.spec.kit.Close()
			}
			l.runtimeChanged()
		}
		return failed
	}
	changed := prior == nil || prior.spec.kit != c || prior.spec.runtime.instanceID != spec.runtime.instanceID || prior.spec.runtime.revision != spec.runtime.revision
	if !changed && entry.Headers[kitInstanceHeader] == spec.runtime.instanceID {
		return nil
	}
	if !managedPiMatchesLocalSpec(l.stateDirectory, spec) {
		if _, _, err := upsertLocalPiModelSpecs(l.stateDirectory, []DirectPiModelSpec{spec}, ""); err != nil {
			c.Close()
			return failed
		}
	}
	load := &remoteLoad{spec: spec, instance: &PiModelInstance{id, selector, spec.BaseURL}}
	if prior != nil && prior.spec.kit == c && prior.spec.runtime.instanceID == spec.runtime.instanceID {
		load.instance = prior.instance
	}
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		c.Close()
		return errLibraryClosed
	}
	l.remote[selector] = load
	l.schedulePrefixWarmupLocked(selector, spec.runtime, spec.ContextTokens, "")
	l.mu.Unlock()
	if prior != nil && prior.spec.kit != c {
		prior.spec.kit.Close()
	}
	if changed {
		l.runtimeChanged()
	}
	return nil
}
