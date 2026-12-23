package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"maps"
	"slices"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// serviceFeatureLocalModels in runner.welcome's service_features says the
// Agent Service accepts runner.local_models and sends local_models commands.
// An Agent Service that predates them closes the connection on the frame.
const serviceFeatureLocalModels = "local_models"

// serviceFeatureByokEndpoint in runner.welcome's service_features says the
// Agent Service accepts a BYOK summary's path and endpoint.
const serviceFeatureByokEndpoint = "byok_endpoint"

// serviceFeatureByokConcurrency in runner.welcome's service_features says the
// Agent Service accepts BYOK concurrency on ByokSummary and RuntimeModel.
// Older services reject unknown properties on those objects, so the Daemon
// strips concurrency when absent and always omits it in runner.hello.
const serviceFeatureByokConcurrency = "byok_concurrency"

// serviceFeatureDirectPiModelSource in runner.welcome's service_features says
// the Agent Service accepts direct_pi on ModelSourceStatus. Older services
// reject unknown properties on ModelSourceStatus, so the Daemon omits it when
// absent.
const serviceFeatureDirectPiModelSource = "direct_pi_model_source"

// serviceFeatureAntigravityModelSource in runner.welcome's service_features
// says the Agent Service accepts runtime "antigravity" on ModelSourceStatus.
// Older services only allow claude/codex/pi and close the connection with 1002
// on unknown enum values, so the Daemon returns MODEL_SOURCE_UNSUPPORTED when
// absent.
const serviceFeatureAntigravityModelSource = "antigravity_model_source"

// serviceFeatureLocalModelsDiagnostics in runner.welcome's service_features says
// the Agent Service accepts extended local-models diagnostic reasons, refusal
// codes, and debug-mode metadata. Older services close the connection on them.
const serviceFeatureLocalModelsDiagnostics = "local_models_diagnostics"

// serviceFeatureLocalModelsEngine in runner.welcome's service_features says
// the Agent Service accepts per-model engine, engine_label, concurrency, and
// host_ram_bytes fields on LocalModel rows. Older services close the connection
// on unknown LocalModel properties.
const serviceFeatureLocalModelsEngine = "local_models_engine"

// serviceFeatureLocalModelsConcurrencyProbe in runner.welcome's
// service_features says the Agent Service accepts per-model
// concurrency_probing on LocalModel rows. Older services close the connection
// on unknown LocalModel properties.
const serviceFeatureLocalModelsConcurrencyProbe = "local_models_concurrency_probe"

// serviceFeatureLocalModelsExternalHolders in runner.welcome's service_features
// says the Agent Service accepts external_holders on LocalModelPool rows. Older
// services close the connection on unknown LocalModelPool properties.
const serviceFeatureLocalModelsExternalHolders = "local_models_external_holders"

// serviceFeatureLocalModelsStorage in runner.welcome's service_features says
// the Agent Service accepts host.models_dir, host.models_dir_exists, and
// per-model storage on LocalModelsSnapshot frames. Older services close the
// connection on unknown host or model properties.
const serviceFeatureLocalModelsStorage = "local_models_storage"

// serviceFeatureLocalModelUnavailable in runner.welcome's service_features
// says the Agent Service accepts the local_model_unavailable Run failure
// code. An older service rejects the frame, so the Daemon reports
// model_unavailable to it instead.
const serviceFeatureLocalModelUnavailable = "local_model_unavailable"

// serviceFeatureModelGatewayUnavailable in runner.welcome's service_features
// says the Agent Service accepts the model_gateway_unavailable Run failure
// code. An older service rejects the frame, so the Daemon reports
// execution_failed to it instead.
const serviceFeatureModelGatewayUnavailable = "model_gateway_unavailable"

// serviceFeatureByokAuthenticationFailed in runner.welcome's service_features
// says the Agent Service accepts the byok_authentication_failed Run failure
// code. An older service rejects the frame, so the Daemon downgrades it to
// authentication_required on the wire.
const serviceFeatureByokAuthenticationFailed = "byok_authentication_failed"

// serviceFeatureRuntimeFailureDetail in runner.welcome's service_features says
// the Agent Service accepts the optional detail property on
// RuntimeExecutionFailure. Older services reject unknown properties on that
// object, so the Daemon omits detail when absent.
const serviceFeatureRuntimeFailureDetail = "runtime_failure_detail"

// serviceFeatureOperationBackgroundWait in runner.welcome's service_features
// says the Agent Service accepts run.background_waiting and
// run.background_resumed Operation events.
const serviceFeatureOperationBackgroundWait = "operation_background_wait"

// serviceFeatureDynamicReasoningEfforts in runner.welcome's service_features
// says the Agent Service accepts reasoning effort tokens beyond the legacy
// seven-value set in runtime diagnostics and model source status.
const serviceFeatureDynamicReasoningEfforts = "dynamic_reasoning_efforts"

// serviceFeatureRuntimeAvailableVersion in runner.welcome's service_features
// says the Agent Service accepts available_version on RuntimeDiagnostic rows.
// Older services enforce additionalProperties: false and close the connection.
const serviceFeatureRuntimeAvailableVersion = "runtime_available_version"

// serviceFeatureLocalModelsAdmissionV2 in runner.welcome's service_features
// says the Agent Service accepts elastic admission metadata on LocalModel,
// LocalModelError, and LocalModelActionRefusal rows. Older services close the
// connection on unknown properties.
const serviceFeatureLocalModelsAdmissionV2 = "local_models_admission_v2"

// serviceFeatureLocalModelsCatalogV2 in runner.welcome's service_features says
// the Agent Service accepts the localmodels presentation metadata on
// LocalModel rows (fits_now, group_id, display_name, suitability_rank,
// best_for_host, quant_method, bits_per_weight, quant_fidelity,
// engine_display_name, offload_mode, recommendation_reasons,
// baseline_comparison, quality_score, estimated_tokens_per_second). Older
// services close the connection on unknown LocalModel properties.
const serviceFeatureLocalModelsCatalogV2 = "local_models_catalog_v2"

// serviceFeatureLocalModelsBestForTier in runner.welcome's service_features
// says the Agent Service accepts the per-tier presentation pick (best_for_tier)
// on LocalModel rows. Older services close the connection on unknown LocalModel
// properties.
const serviceFeatureLocalModelsBestForTier = "local_models_best_for_tier"

// serviceFeatureLocalModelsDownloadSource in runner.welcome's service_features
// says the Agent Service accepts per-model download.source on LocalModel rows.
// Older services close the connection on unknown LocalModelDownload properties.
const serviceFeatureLocalModelsDownloadSource = "local_models_download_source"

// serviceFeatureLocalModelsForwardCompat in runner.welcome's service_features
// says the Agent Service accepts extended LocalModelEngine values (mlx) and up
// to 1024 catalog rows in LocalModelsSnapshot.models. Older services reject
// unknown engine values or more than 256 model rows with protocol violation.
const serviceFeatureLocalModelsForwardCompat = "local_models_forward_compat"

// serviceFeatureLocalModelsEngineUpgrade in runner.welcome's service_features
// says the Agent Service accepts per-model engine_update drift/upgrade fields
// and ENGINE_UPGRADE_UNSUPPORTED / MODEL_BUSY refusal codes.
const serviceFeatureLocalModelsEngineUpgrade = "local_models_engine_upgrade"

const legacyLocalModelsSnapshotMaxItems = 256

// serviceFeatureLocalModelLoadingStatus in runner.welcome's service_features
// says the Agent Service accepts pre-run.started status.changed events carrying
// stage loading_local_model while EnsureLoaded wakes a standby model.
const serviceFeatureLocalModelLoadingStatus = "local_model_loading_status"

const serviceFeaturePrestartRuntimeStages = "prestart_runtime_stages"

// serviceFeatureActivityProgress in runner.welcome's service_features says the
// Agent Service accepts structured progress objects on activity.started and
// activity.updated events (including the prefilling_context response phase).
const serviceFeatureActivityProgress = "activity_progress"

// serviceFeatureWindowsGitBash in runner.welcome's service_features says the
// Agent Service accepts windows_git_bash on post-welcome
// runner.runtime_diagnostics frames and serves POSIX-dialect prompts for
// Windows Pi when reported true. Older Agent Services close the connection on
// unknown runner.hello capabilities or runner.runtime_diagnostics fields, so
// Windows Pi stays on PowerShell-only unless this feature is advertised.
const serviceFeatureWindowsGitBash = "windows_git_bash"

// LocalModelLibrary runs the actions a Computer owner chooses on this
// Computer's localmodels library. The Daemon never picks a model: on its
// own it loads only the downloaded model a Run's Agent already names, and it
// never downloads a model or unloads another one to make room.
type LocalModelLibrary interface {
	piModelResolver
	// Act answers once the tool accepted (nil) or refused the action;
	// answered is false when the deadline passed before the tool decided.
	Act(ctx context.Context, action localmodels.Action, deadline time.Time) (refusal *wire.LocalModelActionRefusal, answered bool)
	// Refresh reads the library and publishes the snapshot.
	Refresh(ctx context.Context) wire.LocalModelsSnapshot
	// EnsureLoaded loads the downloaded library model whose pi_model is
	// piModel when it is not loaded, and waits for it. It returns nil when
	// piModel names no library model.
	EnsureLoaded(ctx context.Context, piModel string) error
	// WillLoad reports whether EnsureLoaded will load or wait on a load for
	// piModel before the Runtime can start.
	WillLoad(piModel string) bool
	// IsStandbyModel reports whether piModel names a known local library model
	// that is currently unloaded or otherwise not loaded.
	IsStandbyModel(piModel string) bool
	// IsLoadedHealthy reports whether piModel can answer without waking a
	// standby local model.
	IsLoadedHealthy(ctx context.Context, piModel string) bool
	// AcquireUse holds an active use lease for piModel until the returned
	// release callback runs, preventing idle auto-unload while work runs.
	AcquireUse(piModel string) func()
}

// willLoadLocalModel reports whether a Pi Run targeting model will trigger a
// local model load before the Runtime starts.
func (d *Daemon) willLoadLocalModel(runtimeType, model string) bool {
	if d.localModels == nil || runtimeType != "pi" || model == "" {
		return false
	}
	return d.localModels.WillLoad(model)
}

// acquireLocalModelUse holds an active use lease on a Pi local model while a
// Run or model_invoke executes. A Pi call that names no model holds every
// loaded library model, since Pi answers it with whichever one is loaded.
func (d *Daemon) acquireLocalModelUse(runtimeType, model string) func() {
	if d.localModels == nil || runtimeType != "pi" {
		return func() {}
	}
	return d.localModels.AcquireUse(model)
}

// isLocalModelStandby reports whether a Pi Runtime request targets a known
// standby local library model that is not loaded.
func (d *Daemon) isLocalModelStandby(runtimeType, model string) bool {
	if d.localModels == nil || runtimeType != "pi" || model == "" {
		return false
	}
	return d.localModels.IsStandbyModel(model)
}

// isLocalModelLoadedHealthy reports whether a Pi Runtime model_invoke with
// wake_local_model=false can run without loading a standby local model.
func (d *Daemon) isLocalModelLoadedHealthy(ctx context.Context, runtimeType, model string) bool {
	if d.localModels == nil || runtimeType != "pi" || model == "" {
		return true
	}
	return d.localModels.IsLoadedHealthy(ctx, model)
}

// ensureLocalModel loads the library model a Pi Run names before the Run
// starts, so a model a quit unloaded does not fail every Run until someone
// loads it by hand. On failure it returns the public Run failure code.
func (d *Daemon) ensureLocalModel(ctx context.Context, runtimeType, model string) (string, error) {
	if d.localModels == nil || runtimeType != "pi" || model == "" {
		return "", nil
	}
	err := d.localModels.EnsureLoaded(ctx, model)
	if err == nil || ctx.Err() != nil {
		return "", err
	}
	var loadErr *localmodels.LocalModelLoadError
	if !errors.As(err, &loadErr) {
		return "", err
	}
	slog.Warn("runner.local_model.unavailable", "runtime_type", runtimeType, "model", loadErr.ModelID, "code", loadErr.Code)
	if d.localModelUnavailable.Load() {
		return "local_model_unavailable", err
	}
	return "model_unavailable", err
}

type piModelResolver interface {
	ResolvePiModel(piModel string) localmodels.PiModelBinding
}

// Explicit BYOK selectors coexist with loaded models. Only an active BYOK
// profile may provide capabilities for Pi's implicit selector.
func (d *Daemon) resolvePiModel(runtimeType, model string) localmodels.PiModelBinding {
	if runtimeType != "pi" {
		return localmodels.PiModelBinding{}
	}
	selector := localmodels.NormalizeLocalPiModel(model)
	if selector == "" || localmodels.IsByokRuntimeModel(selector) {
		if d.modelSource != nil && (selector != "" || d.modelSource.GatewayMode(runtimeType) == "byok") {
			return d.modelSource.ResolvePiModel(selector)
		}
	} else if d.localModels != nil {
		return d.localModels.ResolvePiModel(selector)
	}
	return localmodels.PiModelBinding{}
}

func isPiDefault(model string) bool {
	return model == "" || model == "default" || model == "pi-default"
}

// managedPiSelector makes implicit Pi requests bind the same live load as
// explicit requests. Other providers keep their own default selection.
func managedPiSelector(runtimeType, requested, fallback string) string {
	if runtimeType == "pi" && isPiDefault(requested) && localmodels.IsLocalRuntimeModel(fallback) {
		return fallback
	}
	return requested
}

// isByokRun reports whether a Run targets a Daemon-managed BYOK model, either
// explicitly by model ID or implicitly through Pi's default model / active BYOK
// model source when no explicit non-BYOK model was selected.
func (d *Daemon) isByokRun(spec provider.OperationSpec) bool {
	if spec.Provider != "pi" {
		return false
	}
	if localmodels.IsByokRuntimeModel(spec.Model) {
		return true
	}
	if isPiDefault(spec.Model) {
		if localmodels.IsByokRuntimeModel(spec.DefaultModel) {
			return true
		}
		return d.modelSource != nil && d.modelSource.GatewayMode(spec.Provider) == "byok"
	}
	return false
}

// Resolve again after a load or an admission wait. Within one phase keep
// settings, model-specific hints and context limits from the same binding.
func (d *Daemon) applyLocalModelPiProfile(spec *provider.OperationSpec) {
	if spec == nil || spec.Provider != "pi" {
		return
	}
	applyPiBinding(spec, d.resolvePiModel(spec.Provider, spec.Model))
}

func applyPiBinding(spec *provider.OperationSpec, binding localmodels.PiModelBinding) {
	if spec.Provider != "pi" {
		return
	}
	spec.Model = binding.Selector(spec.Model)
	spec.ContextWindow = binding.RunContextWindow(spec.ContextWindow)
	piDir, caps := binding.Directory, binding.PiCapabilities
	spec.ThinkingLevel = caps.ThinkingLevel(spec.ThinkingLevel)
	spec.LocalEngine = caps.Engine
	spec.PrefillProgress = caps.PrefillProgress
	spec.PiUIBudget = caps.UIBudgetDescriptor()
	if piDir == "" || spec.Environment["PI_CODING_AGENT_DIR"] == piDir {
		return
	}
	env := maps.Clone(spec.Environment)
	if env == nil {
		env = make(map[string]string, 1)
	}
	env["PI_CODING_AGENT_DIR"] = piDir
	spec.Environment = env
}

// defaultWelcomeRefreshStagger spaces out sequential cold Python catalog
// refreshes on Gateway welcome so library, speech, and TTS never compete on
// CPU and disk simultaneously.
const defaultWelcomeRefreshStagger = 250 * time.Millisecond

type localModelsWelcomeBootstrapper interface {
	BootstrapDiskFastPath(ctx context.Context)
	PublishCachedIfFresh(ctx context.Context) bool
}

type localSpeechWelcomeBootstrapper interface {
	PublishCachedIfFresh(ctx context.Context) bool
}

type localTtsWelcomeBootstrapper interface {
	PublishCachedIfFresh(ctx context.Context) bool
}

// bootstrapLocalCapabilities publishes fresh cached snapshots immediately
// without spawning Python, ensures already-loaded local models are synced to
// Pi from on-disk records, and runs any remaining full catalog refreshes
// sequentially and staggered in one background goroutine instead of a 3-way
// parallel Python startup burst.
func (d *Daemon) bootstrapLocalCapabilities(ctx context.Context, localModels, localVoiceAsr, localVoiceTts bool) {
	if (!localModels || d.localModels == nil) &&
		(!localVoiceAsr || d.localSpeech == nil) &&
		(!localVoiceTts || d.localTts == nil) {
		return
	}
	d.welcomeBootstrapMu.Lock()
	if d.welcomeBootstrapCancel != nil {
		d.welcomeBootstrapCancel()
	}
	runCtx, cancel := context.WithCancel(ctx)
	d.welcomeBootstrapCancel = cancel
	stagger := d.welcomeRefreshStagger
	d.welcomeBootstrapMu.Unlock()

	go func() {
		defer cancel()
		var pending []func(context.Context)

		if localModels && d.localModels != nil {
			if fast, ok := d.localModels.(localModelsWelcomeBootstrapper); ok {
				if !fast.PublishCachedIfFresh(runCtx) {
					fast.BootstrapDiskFastPath(runCtx)
					pending = append(pending, func(c context.Context) { d.localModels.Refresh(c) })
				}
			} else {
				pending = append(pending, func(c context.Context) { d.localModels.Refresh(c) })
			}
		}
		if localVoiceAsr && d.localSpeech != nil {
			if fast, ok := d.localSpeech.(localSpeechWelcomeBootstrapper); ok {
				if !fast.PublishCachedIfFresh(runCtx) {
					pending = append(pending, func(c context.Context) { d.localSpeech.Refresh(c) })
				}
			} else {
				pending = append(pending, func(c context.Context) { d.localSpeech.Refresh(c) })
			}
		}
		if localVoiceTts && d.localTts != nil {
			if fast, ok := d.localTts.(localTtsWelcomeBootstrapper); ok {
				if !fast.PublishCachedIfFresh(runCtx) {
					pending = append(pending, func(c context.Context) { d.localTts.Refresh(c) })
				}
			} else {
				pending = append(pending, func(c context.Context) { d.localTts.Refresh(c) })
			}
		}

		for i, refresh := range pending {
			if i > 0 && stagger > 0 {
				timer := time.NewTimer(stagger)
				select {
				case <-runCtx.Done():
					timer.Stop()
					return
				case <-timer.C:
				}
			}
			if runCtx.Err() != nil {
				return
			}
			refresh(runCtx)
		}
	}()
}

// PublishLocalModels sends one runner.local_models snapshot on the live
// connection when its Agent Service accepts them. Otherwise it does nothing:
// every connection starts with a fresh read.
func (d *Daemon) PublishLocalModels(snapshot wire.LocalModelsSnapshot) {
	d.localModelsMu.Lock()
	defer d.localModelsMu.Unlock()
	d.connectionMu.Lock()
	stream := d.localModelsStream
	d.connectionMu.Unlock()
	if stream == nil {
		return
	}
	if !d.localModelsDiagnostics.Load() {
		snapshot = downgradeLocalModelsSnapshot(snapshot)
	}
	if !d.localModelsEngine.Load() {
		snapshot = stripLocalModelsEngine(snapshot)
	}
	if !d.localModelsConcurrencyProbe.Load() {
		snapshot = stripLocalModelsConcurrencyProbe(snapshot)
	}
	if !d.localModelsExternalHolders.Load() {
		snapshot = stripLocalModelsExternalHolders(snapshot)
	}
	if !d.localModelsStorage.Load() {
		snapshot = stripLocalModelsStorage(snapshot)
	}
	if !d.localModelsAdmissionV2.Load() {
		snapshot = stripLocalModelsAdmissionV2(snapshot)
	}
	if !d.localModelsCatalogV2.Load() {
		snapshot = stripLocalModelsCatalogV2(snapshot)
	}
	if !d.localModelsBestForTier.Load() {
		snapshot = stripLocalModelsBestForTier(snapshot)
	}
	if !d.localModelsDownloadSource.Load() {
		snapshot = stripLocalModelsDownloadSource(snapshot)
	}
	if !d.localModelsForwardCompat.Load() {
		snapshot = downgradeLocalModelsForwardCompat(snapshot)
	}
	if !d.localModelsEngineUpgrade.Load() {
		snapshot = stripLocalModelsEngineUpdate(snapshot)
	}
	d.localModelsRevision++
	sentAt := time.Now().UTC()
	frame := wire.RunnerLocalModels{
		Type: wire.TypeRunnerLocalModels, ProtocolVersion: d.protocolVersion, RunnerID: d.computerID,
		SentAt: sentAt.Format(time.RFC3339Nano), Revision: d.localModelsRevision, LocalModels: snapshot,
	}
	payload, err := json.Marshal(frame)
	if err == nil {
		err = stream.Send(context.Background(), protocol.Event{
			Type: protocol.EventLocalModels, ProtocolVersion: d.protocolVersion, RunnerID: d.computerID,
			Revision: d.localModelsRevision, SentAt: sentAt, Payload: payload,
		})
	}
	if err != nil {
		slog.Warn("local_models.snapshot_not_sent", "revision", d.localModelsRevision, "error", err)
	}
}

func (d *Daemon) handleLocalModelsCommand(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	var request wire.CapabilityLocalModelsExecute
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return errors.New("invalid local models command")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, request.ExpiresAt)
	if err != nil {
		return errors.New("invalid local models command expiry")
	}
	if !expiresAt.After(time.Now()) {
		// The Gateway no longer waits for an answer; starting the action
		// would act on a request nobody follows.
		slog.Info("local_models.command_expired", "action", request.Action, "model", request.ModelID)
		return nil
	}
	action := localmodels.Action{
		Name:           request.Action,
		Model:          request.ModelID,
		UnloadFirst:    request.UnloadFirst,
		Force:          request.Force != nil && *request.Force,
		DeferUntilIdle: request.DeferUntilIdle != nil && *request.DeferUntilIdle,
		ForceTerminate: request.ForceTerminate != nil && *request.ForceTerminate,
	}
	var refusal *wire.LocalModelActionRefusal
	switch {
	case request.RunnerID != d.computerID || !d.ownedBy(request.TenantID, request.OwnerActorID):
		// The Agent Service routes only the Computer's own owners here.
		slog.Warn("local_models.command_rejected", "reason", "owner", "action", request.Action)
		refusal = &wire.LocalModelActionRefusal{Code: localmodels.CodeToolFailed, Detail: "the command does not name this Computer's owner"}
	case !validLocalModelAction(action):
		slog.Warn("local_models.command_rejected", "reason", "shape", "action", request.Action)
		refusal = &wire.LocalModelActionRefusal{Code: "MODEL_UNKNOWN", Detail: "the command names no valid model action"}
	case !d.acceptsLocalModels(stream):
		// The welcome did not name local_models, so no snapshot follows the
		// action on this connection.
		slog.Warn("local_models.command_rejected", "reason", "service_features", "action", request.Action)
		refusal = &wire.LocalModelActionRefusal{Code: localmodels.CodeToolFailed, Detail: "the Agent Service did not announce local models on this connection"}
	case d.localModels == nil:
		refusal = &wire.LocalModelActionRefusal{Code: localmodels.CodeToolNotInstalled}
	default:
		slog.Info("local_models.command_received", "action", action.Name, "model", action.Model, "unload_first", action.UnloadFirst)
		var answered bool
		refusal, answered = d.localModels.Act(ctx, action, expiresAt)
		if !answered {
			// The Gateway stopped waiting at the same deadline and reports the
			// action as unconfirmed; any answer now would be a guess.
			slog.Info("local_models.answer_missed_deadline", "action", action.Name, "model", action.Model)
			return nil
		}
	}
	route := protocol.EventCapabilityLocalModelsAccepted
	var frame any = wire.CapabilityLocalModelsAccepted{
		ProtocolVersion: request.ProtocolVersion, CommandID: request.CommandID, RunnerID: request.RunnerID,
		TenantID: request.TenantID, OwnerActorID: request.OwnerActorID, ConnectionEpoch: request.ConnectionEpoch,
		ExpiresAt: request.ExpiresAt, Type: wire.TypeExecuted, Kind: wire.KindLocalModels,
		Action: request.Action, ModelID: request.ModelID, Outcome: wire.OutcomeAccepted,
	}
	if refusal != nil {
		wireRefusal := *refusal
		if !d.localModelsDiagnostics.Load() {
			wireRefusal = downgradeLocalModelActionRefusal(wireRefusal)
		}
		if !d.localModelsAdmissionV2.Load() {
			wireRefusal = stripLocalModelActionRefusalAdmissionV2(wireRefusal)
		}
		if !d.localModelsEngineUpgrade.Load() {
			wireRefusal = downgradeLocalModelActionRefusalEngineUpgrade(wireRefusal)
		}
		route = protocol.EventCapabilityLocalModelsRefused
		frame = wire.CapabilityLocalModelsRefused{
			ProtocolVersion: request.ProtocolVersion, CommandID: request.CommandID, RunnerID: request.RunnerID,
			TenantID: request.TenantID, OwnerActorID: request.OwnerActorID, ConnectionEpoch: request.ConnectionEpoch,
			ExpiresAt: request.ExpiresAt, Type: wire.TypeExecuted, Kind: wire.KindLocalModels,
			Action: request.Action, ModelID: request.ModelID, Refusal: wireRefusal, Outcome: wire.OutcomeRefused,
		}
		slog.Info("local_models.command_refused", "action", action.Name, "model", action.Model, "code", wireRefusal.Code)
	}
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return stream.Send(ctx, protocol.Event{
		Type: route, ProtocolVersion: command.ProtocolVersion,
		CommandID: command.CommandID, RunnerID: command.RunnerID,
		TenantID: request.TenantID, OwnerActorID: request.OwnerActorID,
		ConnectionEpoch: command.ConnectionEpoch, SentAt: time.Now().UTC(), Payload: payload,
	})
}

// validLocalModelAction checks what the wire schema requires, so no value
// the tool would read as an option reaches its command line.
func validLocalModelAction(action localmodels.Action) bool {
	switch action.Name {
	case localmodels.ActionRefresh:
		return action.Model == "" && len(action.UnloadFirst) == 0 && !action.Force && !action.DeferUntilIdle && !action.ForceTerminate
	case localmodels.ActionDownload, localmodels.ActionCancel, localmodels.ActionUnload, localmodels.ActionRemove:
		return localmodels.ValidModelID(action.Model) && len(action.UnloadFirst) == 0 && !action.Force && !action.DeferUntilIdle && !action.ForceTerminate
	case localmodels.ActionLoad:
		if !localmodels.ValidModelID(action.Model) || action.DeferUntilIdle || action.ForceTerminate {
			return false
		}
		for _, other := range action.UnloadFirst {
			if !localmodels.ValidModelID(other) || other == action.Model {
				return false
			}
		}
		return true
	case localmodels.ActionUpgradeEngine:
		return localmodels.ValidModelID(action.Model) && len(action.UnloadFirst) == 0 && !action.Force && !(action.DeferUntilIdle && action.ForceTerminate)
	}
	return false
}

// acceptsLocalModels reports whether stream is the live connection and its
// welcome named local_models.
func (d *Daemon) acceptsLocalModels(stream transport.Stream) bool {
	d.connectionMu.Lock()
	defer d.connectionMu.Unlock()
	return d.localModelsStream != nil && d.localModelsStream == stream
}

// downgradeLocalModelsSnapshot strips diagnostic fields and maps newer codes to
// legacy equivalents when talking to an Agent Service that did not announce
// serviceFeatureLocalModelsDiagnostics.
func downgradeLocalModelsSnapshot(snapshot wire.LocalModelsSnapshot) wire.LocalModelsSnapshot {
	snapshot.Debug = nil
	if len(snapshot.Models) == 0 {
		return snapshot
	}
	models := make([]wire.LocalModel, len(snapshot.Models))
	for i, model := range snapshot.Models {
		if reason := model.Availability.Reason; reason != nil {
			legacy := &wire.LocalModelAvailabilityReason{Code: reason.Code, NeedBytes: reason.NeedBytes, HaveBytes: reason.HaveBytes}
			switch legacy.Code {
			case "MEMORY_INSUFFICIENT", "DISK_INSUFFICIENT", "PLATFORM_UNSUPPORTED":
			default:
				legacy.Code = "PLATFORM_UNSUPPORTED"
				legacy.NeedBytes, legacy.HaveBytes = nil, nil
			}
			model.Availability.Reason = legacy
		}
		if model.Error != nil {
			copied := *model.Error
			copied.Code = downgradeLocalModelErrorCode(copied.Code)
			model.Error = &copied
		}
		if model.EngineUpdate != nil && model.EngineUpdate.Error != nil {
			copiedUpdate := *model.EngineUpdate
			copiedErr := *copiedUpdate.Error
			copiedErr.Code = downgradeLocalModelErrorCode(copiedErr.Code)
			copiedUpdate.Error = &copiedErr
			model.EngineUpdate = &copiedUpdate
		}
		models[i] = model
	}
	snapshot.Models = models
	return snapshot
}

// stripLocalModelsEngine omits per-model engine metadata when talking to an
// Agent Service that did not announce serviceFeatureLocalModelsEngine.
func stripLocalModelsEngine(snapshot wire.LocalModelsSnapshot) wire.LocalModelsSnapshot {
	if len(snapshot.Models) == 0 {
		return snapshot
	}
	models := make([]wire.LocalModel, len(snapshot.Models))
	for i, model := range snapshot.Models {
		model.Engine = ""
		model.EngineLabel = ""
		model.Concurrency = nil
		model.HostRamBytes = nil
		models[i] = model
	}
	snapshot.Models = models
	return snapshot
}

// stripLocalModelsConcurrencyProbe omits per-model concurrency_probing when
// talking to an Agent Service that did not announce
// serviceFeatureLocalModelsConcurrencyProbe.
func stripLocalModelsConcurrencyProbe(snapshot wire.LocalModelsSnapshot) wire.LocalModelsSnapshot {
	if len(snapshot.Models) == 0 {
		return snapshot
	}
	models := make([]wire.LocalModel, len(snapshot.Models))
	for i, model := range snapshot.Models {
		model.ConcurrencyProbing = nil
		models[i] = model
	}
	snapshot.Models = models
	return snapshot
}

// stripLocalModelsExternalHolders omits pool external_holders when talking to
// an Agent Service that did not announce serviceFeatureLocalModelsExternalHolders.
func stripLocalModelsExternalHolders(snapshot wire.LocalModelsSnapshot) wire.LocalModelsSnapshot {
	if len(snapshot.Pools) == 0 {
		return snapshot
	}
	pools := make([]wire.LocalModelPool, len(snapshot.Pools))
	for i, pool := range snapshot.Pools {
		pool.ExternalHolders = nil
		pools[i] = pool
	}
	snapshot.Pools = pools
	return snapshot
}

// stripLocalModelsStorage omits host.models_dir, host.models_dir_exists, and
// per-model storage without mutating caller-owned pointers or slices when
// talking to an Agent Service that did not announce
// serviceFeatureLocalModelsStorage.
func stripLocalModelsStorage(snapshot wire.LocalModelsSnapshot) wire.LocalModelsSnapshot {
	if snapshot.Host != nil {
		host := *snapshot.Host
		host.ModelsDir = ""
		host.ModelsDirExists = nil
		snapshot.Host = &host
	}
	if len(snapshot.Models) > 0 {
		models := make([]wire.LocalModel, len(snapshot.Models))
		for i, model := range snapshot.Models {
			model.Storage = nil
			models[i] = model
		}
		snapshot.Models = models
	}
	return snapshot
}

// stripLocalModelsAdmissionV2 omits elastic admission metadata when talking to
// an Agent Service that did not announce serviceFeatureLocalModelsAdmissionV2.
func stripLocalModelsAdmissionV2(snapshot wire.LocalModelsSnapshot) wire.LocalModelsSnapshot {
	if len(snapshot.Models) == 0 {
		return snapshot
	}
	models := make([]wire.LocalModel, len(snapshot.Models))
	for i, model := range snapshot.Models {
		model.MinimumMemoryBytes = nil
		model.Degraded = nil
		model.RequestedPosture = nil
		model.EffectivePosture = nil
		model.DegradationReason = ""
		model.MemoryPressureWarning = nil
		model.OomRetries = nil
		model.Forced = nil
		if model.Error != nil {
			copied := *model.Error
			copied.Pool = ""
			copied.NeedBytes = nil
			copied.FreeBytes = nil
			copied.ShortfallBytes = nil
			copied.CanForce = nil
			model.Error = &copied
		}
		if model.EngineUpdate != nil && model.EngineUpdate.Error != nil {
			copiedUpdate := *model.EngineUpdate
			copiedErr := *copiedUpdate.Error
			copiedErr.Pool = ""
			copiedErr.NeedBytes = nil
			copiedErr.FreeBytes = nil
			copiedErr.ShortfallBytes = nil
			copiedErr.CanForce = nil
			copiedUpdate.Error = &copiedErr
			model.EngineUpdate = &copiedUpdate
		}
		models[i] = model
	}
	snapshot.Models = models
	return snapshot
}

// stripLocalModelsBestForTier omits the per-tier presentation pick when
// talking to an Agent Service that did not announce
// serviceFeatureLocalModelsBestForTier.
func stripLocalModelsBestForTier(snapshot wire.LocalModelsSnapshot) wire.LocalModelsSnapshot {
	if len(snapshot.Models) == 0 {
		return snapshot
	}
	models := make([]wire.LocalModel, len(snapshot.Models))
	for i, model := range snapshot.Models {
		model.BestForTier = nil
		models[i] = model
	}
	snapshot.Models = models
	return snapshot
}

// stripLocalModelsDownloadSource omits per-model download.source when talking
// to an Agent Service that did not announce
// serviceFeatureLocalModelsDownloadSource.
func stripLocalModelsDownloadSource(snapshot wire.LocalModelsSnapshot) wire.LocalModelsSnapshot {
	if len(snapshot.Models) == 0 {
		return snapshot
	}
	models := make([]wire.LocalModel, len(snapshot.Models))
	for i, model := range snapshot.Models {
		if model.Download != nil {
			copied := *model.Download
			copied.Source = ""
			model.Download = &copied
		}
		if model.EngineUpdate != nil && model.EngineUpdate.Progress != nil {
			copiedUpdate := *model.EngineUpdate
			copiedProgress := *copiedUpdate.Progress
			copiedProgress.Source = ""
			copiedUpdate.Progress = &copiedProgress
			model.EngineUpdate = &copiedUpdate
		}
		models[i] = model
	}
	snapshot.Models = models
	return snapshot
}

// downgradeLocalModelsForwardCompat keeps LocalModelsSnapshot compatible with
// older Agent Services that accept only legacy LocalModelEngine values
// and at most 256 catalog rows.
func downgradeLocalModelsForwardCompat(snapshot wire.LocalModelsSnapshot) wire.LocalModelsSnapshot {
	if len(snapshot.Models) == 0 {
		return snapshot
	}
	selected := snapshot.Models
	if len(selected) > legacyLocalModelsSnapshotMaxItems {
		prioritized := make([]wire.LocalModel, 0, legacyLocalModelsSnapshotMaxItems)
		// Keep installed, active, and recommended rows first when truncating for
		// older Agent Services that enforce maxItems: 256.
		for _, model := range selected {
			if model.State != "absent" || model.Recommended {
				prioritized = append(prioritized, model)
				if len(prioritized) == legacyLocalModelsSnapshotMaxItems {
					break
				}
			}
		}
		if len(prioritized) < legacyLocalModelsSnapshotMaxItems {
			for _, model := range selected {
				if model.State == "absent" && !model.Recommended {
					prioritized = append(prioritized, model)
					if len(prioritized) == legacyLocalModelsSnapshotMaxItems {
						break
					}
				}
			}
		}
		selected = prioritized
	}
	models := make([]wire.LocalModel, len(selected))
	legacy := kitpolicy.Current().Catalog.LegacyEngines
	for i, model := range selected {
		if !slices.Contains(legacy, model.Engine) {
			model.Engine = ""
		}
		models[i] = model
	}
	snapshot.Models = models
	return snapshot
}

// stripLocalModelsCatalogV2 omits the localmodels presentation metadata when
// talking to an Agent Service that did not announce
// serviceFeatureLocalModelsCatalogV2.
func stripLocalModelsCatalogV2(snapshot wire.LocalModelsSnapshot) wire.LocalModelsSnapshot {
	if len(snapshot.Models) == 0 {
		return snapshot
	}
	models := make([]wire.LocalModel, len(snapshot.Models))
	for i, model := range snapshot.Models {
		model.FitsNow = nil
		model.GroupID = ""
		model.DisplayName = ""
		model.SuitabilityRank = nil
		model.BestForHost = nil
		model.BestForTier = nil
		model.QuantMethod = ""
		model.BitsPerWeight = nil
		model.QuantFidelity = ""
		model.EngineDisplayName = ""
		model.OffloadMode = ""
		model.RecommendationReasons = nil
		model.BaselineComparison = nil
		model.QualityScore = nil
		model.EstimatedTokensPerSecond = nil
		models[i] = model
	}
	snapshot.Models = models
	return snapshot
}

// stripLocalModelsEngineUpdate omits per-model engine_update metadata when
// talking to an Agent Service that did not announce
// serviceFeatureLocalModelsEngineUpgrade.
func stripLocalModelsEngineUpdate(snapshot wire.LocalModelsSnapshot) wire.LocalModelsSnapshot {
	if len(snapshot.Models) == 0 {
		return snapshot
	}
	models := make([]wire.LocalModel, len(snapshot.Models))
	for i, model := range snapshot.Models {
		model.EngineUpdate = nil
		models[i] = model
	}
	snapshot.Models = models
	return snapshot
}

func downgradeLocalModelActionRefusalEngineUpgrade(refusal wire.LocalModelActionRefusal) wire.LocalModelActionRefusal {
	switch refusal.Code {
	case localmodels.CodeEngineUpgradeUnsupported:
		refusal.Code = "INVALID_STATE"
	case localmodels.CodeModelBusy:
		refusal.Code = "JOB_RUNNING"
	}
	return refusal
}

// stripLocalModelActionRefusalAdmissionV2 omits elastic admission refusal
// fields when talking to an Agent Service without local_models_admission_v2.
func stripLocalModelActionRefusalAdmissionV2(refusal wire.LocalModelActionRefusal) wire.LocalModelActionRefusal {
	refusal.ShortfallBytes = nil
	refusal.CanForce = nil
	return refusal
}

func downgradeLocalModelActionRefusal(refusal wire.LocalModelActionRefusal) wire.LocalModelActionRefusal {
	switch refusal.Code {
	case "GPU_UNSUPPORTED", "DRIVER_UPDATE_REQUIRED", "RUNTIME_DEPENDENCY_MISSING":
		refusal.Code = "PLATFORM_UNSUPPORTED"
	case "UNKNOWN_ERROR":
		refusal.Code = "ENGINE_START_FAILED"
	}
	return refusal
}

func downgradeLocalModelErrorCode(code string) string {
	switch code {
	case "GPU_UNSUPPORTED", "DRIVER_UPDATE_REQUIRED", "RUNTIME_DEPENDENCY_MISSING":
		return "PLATFORM_UNSUPPORTED"
	case "UNKNOWN_ERROR":
		return "ENGINE_START_FAILED"
	default:
		return code
	}
}
