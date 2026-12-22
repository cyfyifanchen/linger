package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"math"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const polyStrataEffortProbeTimeout = 2 * time.Second

var defaultPolyStrataEffortProbeClient = &http.Client{
	Transport:     &http.Transport{Proxy: nil, DisableKeepAlives: true},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// PolyStrataReasoningEffortMeta describes the reasoning_effort placement and
// capabilities reported by a loaded PolyStrata server on GET /v1/status or
// GET /props.
type PolyStrataReasoningEffortMeta struct {
	EffortPosition   string
	DefaultEffort    string
	SupportedEfforts []string
}

// PolyStrataWarmupCapabilities captures status metadata reported by a loaded
// PolyStrata server on GET /v1/status to decide whether Layer-2 cold-Room
// prefix warm-up is beneficial and transactionally non-evicting.
type PolyStrataWarmupCapabilities struct {
	AllCached              *bool
	EphemeralTransactional bool
	PromptPerSecond        float64
	RAMTotalGiB            float64
	Probed                 bool
}

// ProbePolyStrataWarmupCapabilities queries a loopback PolyStrata server's
// GET /v1/status endpoint for transactional ephemeral warm-up support,
// hardware, caching, and prefill-rate metadata. Unreachable servers or
// non-loopback URLs return a zero value (Probed=false,
// EphemeralTransactional=false) so callers fail closed and skip Layer-2
// warm-up.
func ProbePolyStrataWarmupCapabilities(ctx context.Context, client *http.Client, baseURL, apiKey string) PolyStrataWarmupCapabilities {
	loopbackBase, ok := parseLoopbackBaseURL(baseURL)
	if !ok {
		return PolyStrataWarmupCapabilities{}
	}
	root := strings.TrimSuffix(strings.TrimRight(loopbackBase, "/"), "/v1")
	safeClient := loopbackProbeClient(client)
	probeCtx, cancel := context.WithTimeout(ctx, polyStrataEffortProbeTimeout)
	defer cancel()

	statusDoc, err := readLoopbackJSON(probeCtx, safeClient, root+"/v1/status", apiKey)
	if err != nil || statusDoc == nil {
		return PolyStrataWarmupCapabilities{}
	}
	return parsePolyStrataWarmupCapabilities(statusDoc)
}

func parsePolyStrataWarmupCapabilities(doc map[string]any) PolyStrataWarmupCapabilities {
	caps := PolyStrataWarmupCapabilities{Probed: true}
	if allCached, ok := doc["all_cached"].(bool); ok {
		v := allCached
		caps.AllCached = &v
	}
	if tx, ok := doc["ephemeral_transactional"].(bool); ok {
		caps.EphemeralTransactional = tx
	}
	if timings, ok := doc["last_timings"].(map[string]any); ok {
		if pps, ok := positiveFiniteFloat64(timings["prompt_per_second"]); ok {
			caps.PromptPerSecond = pps
		}
	}
	if machine, ok := doc["machine"].(map[string]any); ok {
		if ram, ok := machine["ram"].(map[string]any); ok {
			if ramGiB, ok := positiveFiniteFloat64(ram["total_gib"]); ok {
				caps.RAMTotalGiB = ramGiB
			}
		}
	}
	if caps.RAMTotalGiB <= 0 {
		if hw, ok := doc["hardware"].(map[string]any); ok {
			if ramGiB, ok := positiveFiniteFloat64(hw["ram_total_gib"]); ok {
				caps.RAMTotalGiB = ramGiB
			}
		}
	}
	if caps.RAMTotalGiB <= 0 {
		if ramGiB, ok := positiveFiniteFloat64(doc["ram_total_gib"]); ok {
			caps.RAMTotalGiB = ramGiB
		}
	}
	return caps
}

func positiveFiniteFloat64(raw any) (float64, bool) {
	v, ok := raw.(float64)
	if !ok || math.IsNaN(v) || math.IsInf(v, 0) || v <= 0 {
		return 0, false
	}
	return v, true
}

// ShouldRunRoomPrefixWarmup decides deterministically whether Layer-2 cold-Room
// prefix warm-up should run on the current PolyStrata host. Servers that do not
// advertise ephemeral_transactional=true always skip Layer-2 warm-up so older
// servers (including poly.16 advertising only ephemeral_non_evicting=true) and
// unsupported engines remain on Layer-1 without risking cache eviction or
// invalid resident="cache" requests. Among capable servers, hosts where all
// experts are cached in memory or prefill is already fast skip speculative
// warm-up; offloaded, slow-prefill, or <=24.5 GiB fallback hosts run it.
func ShouldRunRoomPrefixWarmup(caps PolyStrataWarmupCapabilities, hostRAMBytes uint64) (bool, string) {
	if !caps.EphemeralTransactional {
		return false, "ephemeral_warmup_unsupported"
	}
	if caps.AllCached != nil && *caps.AllCached {
		return false, "model_all_cached"
	}
	if !math.IsNaN(caps.PromptPerSecond) && !math.IsInf(caps.PromptPerSecond, 0) && caps.PromptPerSecond >= 600 {
		return false, "fast_prefill"
	}
	if caps.AllCached != nil && !*caps.AllCached {
		return true, "expert_offload"
	}
	if !math.IsNaN(caps.PromptPerSecond) && !math.IsInf(caps.PromptPerSecond, 0) &&
		caps.PromptPerSecond > 0 && caps.PromptPerSecond < 500 {
		return true, "slow_prefill"
	}
	ramGiB := caps.RAMTotalGiB
	if math.IsNaN(ramGiB) || math.IsInf(ramGiB, 0) || ramGiB <= 0 {
		ramGiB = 0
		if hostRAMBytes > 0 {
			ramGiB = float64(hostRAMBytes) / (1024 * 1024 * 1024)
		}
	}
	if ramGiB > 0 && ramGiB <= 24.5 {
		return true, "low_ram_fallback"
	}
	return false, "sufficient_ram_or_unknown"
}

func loopbackProbeClient(client *http.Client) *http.Client {
	if client == nil {
		return defaultPolyStrataEffortProbeClient
	}
	cloned := *client
	cloned.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	if cloned.Transport == nil {
		cloned.Transport = defaultPolyStrataEffortProbeClient.Transport
	} else if tr, ok := cloned.Transport.(*http.Transport); ok {
		trCopy := tr.Clone()
		trCopy.Proxy = nil
		trCopy.DisableKeepAlives = true
		cloned.Transport = trCopy
	}
	return &cloned
}

// ProbePolyStrataReasoningEffort queries a loopback PolyStrata server's
// GET /v1/status endpoint and falls back to GET /props when /v1/status omits
// reasoning_effort metadata. Older servers without the metadata or unreachable
// endpoints return an empty struct so callers fall back conservatively to a
// single default-effort warm-up.
func ProbePolyStrataReasoningEffort(ctx context.Context, client *http.Client, baseURL, apiKey string) PolyStrataReasoningEffortMeta {
	loopbackBase, ok := parseLoopbackBaseURL(baseURL)
	if !ok {
		return PolyStrataReasoningEffortMeta{}
	}
	root := strings.TrimSuffix(strings.TrimRight(loopbackBase, "/"), "/v1")
	safeClient := loopbackProbeClient(client)
	probeCtx, cancel := context.WithTimeout(ctx, polyStrataEffortProbeTimeout)
	defer cancel()

	statusDoc, err := readLoopbackJSON(probeCtx, safeClient, root+"/v1/status", apiKey)
	if meta := parsePolyStrataReasoningEffortMeta(statusDoc); meta.EffortPosition != "" {
		return meta
	}
	var opErr *net.OpError
	if probeCtx.Err() != nil || isConnectionRefused(err) || (errors.As(err, &opErr) && opErr.Op == "dial") {
		return PolyStrataReasoningEffortMeta{}
	}
	propsDoc, _ := readLoopbackJSON(probeCtx, safeClient, root+"/props", apiKey)
	return parsePolyStrataReasoningEffortMeta(propsDoc)
}

func readLoopbackJSON(ctx context.Context, client *http.Client, targetURL, apiKey string) (map[string]any, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, nil
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxProbeResponseBytes+1))
	if err != nil || len(raw) > maxProbeResponseBytes {
		return nil, err
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, err
	}
	return doc, nil
}

func parsePolyStrataReasoningEffortMeta(doc map[string]any) PolyStrataReasoningEffortMeta {
	if len(doc) == 0 {
		return PolyStrataReasoningEffortMeta{}
	}
	var meta PolyStrataReasoningEffortMeta
	if block, ok := doc["reasoning_effort"].(map[string]any); ok {
		if pos, ok := block["effort_position"].(string); ok {
			meta.EffortPosition = normalizeEffortPosition(pos)
		}
		if def, ok := block["default_effort"].(string); ok {
			meta.DefaultEffort = CanonicalReasoningEffort(def)
		}
		if rawList, ok := block["supported_efforts"].([]any); ok {
			efforts := make([]string, 0, len(rawList))
			for _, item := range rawList {
				if value, ok := item.(string); ok {
					efforts = append(efforts, value)
				}
			}
			meta.SupportedEfforts = normalizedLocalEfforts(efforts)
		}
	}
	if meta.EffortPosition == "" {
		if pos, ok := doc["effort_position"].(string); ok {
			meta.EffortPosition = normalizeEffortPosition(pos)
		}
	}
	return meta
}

func normalizeEffortPosition(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "start":
		return "start"
	case "end":
		return "end"
	default:
		return ""
	}
}

// CanonicalReasoningEffort normalizes a reasoning effort name to lowercase and
// maps the legacy "off" alias to "none".
func CanonicalReasoningEffort(raw string) string {
	normalized := strings.ToLower(strings.TrimSpace(raw))
	if normalized == "off" {
		return "none"
	}
	return normalized
}

// PrefixWarmupTarget identifies a loaded local model eligible for post-load
// static system-prompt prefix warm-up and KV pinning.
type PrefixWarmupTarget struct {
	ModelID         string
	PiModel         string
	Engine          string
	EngineLabel     string
	Pool            string
	ContextTokens   uint64
	EndpointBaseURL string
	EndpointAPIKey  string
	Efforts         []string
	DefaultEffort   string
	// BeginIdleStep waits (until waitCtx expires) until the model has no active
	// user leases and atomically registers a preemption handle derived from
	// stepParentCtx that is cancelled immediately if AcquireUse takes a lease
	// while the low-priority step is running.
	BeginIdleStep func(stepParentCtx, waitCtx context.Context) (stepCtx context.Context, preempted func() bool, release func(), err error)
}

type idleWarmupHandle struct {
	preempted atomic.Bool
	cancel    context.CancelFunc
}

type prefixWarmupAuthSource struct {
	toolStateDir   string
	specBaseURL    string
	specAPIKeyFile string
}

type prefixWarmupFingerprint struct {
	ModelID         string
	PiModel         string
	Engine          string
	EngineLabel     string
	Pool            string
	ContextTokens   uint64
	EndpointBaseURL string
	EffortsKey      string
	DefaultEffort   string
	ToolVersion     string
}

type activePrefixWarmup struct {
	fp     prefixWarmupFingerprint
	cancel context.CancelFunc
	done   chan struct{}
}

func isPolyStrataEngine(engine string) bool {
	return engine == "polystrata" || engine == "strata"
}

func prefixWarmupFingerprintFor(toolVersion string, target PrefixWarmupTarget) prefixWarmupFingerprint {
	return prefixWarmupFingerprint{
		ModelID:         target.ModelID,
		PiModel:         target.PiModel,
		Engine:          target.Engine,
		EngineLabel:     target.EngineLabel,
		Pool:            target.Pool,
		ContextTokens:   target.ContextTokens,
		EndpointBaseURL: target.EndpointBaseURL,
		EffortsKey:      strings.Join(normalizedLocalEfforts(target.Efforts), ","),
		DefaultEffort:   CanonicalReasoningEffort(target.DefaultEffort),
		ToolVersion:     toolVersion,
	}
}

func sameEndpointRoot(a, b string) bool {
	ra := strings.TrimSuffix(normalizeEndpointURL(a), "/v1")
	rb := strings.TrimSuffix(normalizeEndpointURL(b), "/v1")
	return ra != "" && ra == rb
}

func (l *Library) broadcastLeaseIdleLocked() {
	if l.leaseChanged != nil {
		close(l.leaseChanged)
	}
	l.leaseChanged = make(chan struct{})
}

func (l *Library) takeIdlePreemptLocked(modelID string) []context.CancelFunc {
	handles := l.idlePreempt[modelID]
	if len(handles) == 0 {
		return nil
	}
	delete(l.idlePreempt, modelID)
	cancels := make([]context.CancelFunc, 0, len(handles))
	for _, h := range handles {
		h.preempted.Store(true)
		cancels = append(cancels, h.cancel)
	}
	return cancels
}

func (l *Library) beginIdleWarmupStep(stepParentCtx, waitCtx context.Context, modelID string) (context.Context, func() bool, func(), error) {
	for {
		l.mu.Lock()
		if l.closed {
			l.mu.Unlock()
			return nil, nil, nil, context.Canceled
		}
		if err := stepParentCtx.Err(); err != nil {
			l.mu.Unlock()
			return nil, nil, nil, err
		}
		if err := waitCtx.Err(); err != nil {
			l.mu.Unlock()
			return nil, nil, nil, err
		}
		act := l.activity[modelID]
		if act == nil || act.activeLeases == 0 {
			stepCtx, stepCancel := context.WithCancel(stepParentCtx)
			handle := &idleWarmupHandle{cancel: stepCancel}
			if l.idlePreempt == nil {
				l.idlePreempt = make(map[string][]*idleWarmupHandle)
			}
			l.idlePreempt[modelID] = append(l.idlePreempt[modelID], handle)
			l.mu.Unlock()

			var once sync.Once
			release := func() {
				once.Do(func() {
					l.mu.Lock()
					list := l.idlePreempt[modelID]
					for i, item := range list {
						if item == handle {
							list = append(list[:i], list[i+1:]...)
							break
						}
					}
					if len(list) == 0 {
						delete(l.idlePreempt, modelID)
					} else {
						l.idlePreempt[modelID] = list
					}
					l.mu.Unlock()
					stepCancel()
				})
			}
			return stepCtx, handle.preempted.Load, release, nil
		}
		ch := l.leaseChanged
		if ch == nil {
			ch = make(chan struct{})
			l.leaseChanged = ch
		}
		l.mu.Unlock()
		select {
		case <-stepParentCtx.Done():
			return nil, nil, nil, stepParentCtx.Err()
		case <-waitCtx.Done():
			return nil, nil, nil, waitCtx.Err()
		case <-ch:
		}
	}
}

func resolveWarmupEndpointAPIKey(toolStateDir, modelID, baseURL, specBaseURL, specAPIKeyFile string) string {
	if strings.TrimSpace(baseURL) == "" {
		return ""
	}
	if strings.TrimSpace(specAPIKeyFile) != "" && sameEndpointRoot(specBaseURL, baseURL) {
		if key := readTelemetryAPIKey(specAPIKeyFile); key != "" {
			return key
		}
	}
	if toolStateDir == "" {
		return ""
	}
	if index, ok := readRuntimeIndex(toolStateDir); ok {
		if record, found := matchDiskModelByID(index.models, modelID); found &&
			sameEndpointRoot(record.BaseURL, baseURL) {
			if key := readTelemetryAPIKey(record.APIKeyFile); key != "" {
				return key
			}
		}
	}
	return readDeployRecordAPIKey(lookupDeployRecord(toolStateDir, modelID, baseURL, true))
}

// reconcilePrefixWarmups schedules one-shot background prefix warm-ups for
// loaded PolyStrata models without delaying availability or changing model.State.
func (l *Library) reconcilePrefixWarmups(snapshot *wire.LocalModelsSnapshot, expectedStopGen uint64) {
	if (l.warmupPrefix == nil && l.onPrefixWarmupInvalidated == nil) || !snapshot.Available {
		return
	}
	l.mu.Lock()
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.stopGen != expectedStopGen {
		l.mu.Unlock()
		return
	}
	specs := slices.Clone(l.specs)
	l.mu.Unlock()
	toolStateDir := ""
	if tool := l.currentTool(); tool != nil {
		toolStateDir = tool.StateDirectory
	}

	type pendingWarmup struct {
		target PrefixWarmupTarget
		auth   prefixWarmupAuthSource
		fp     prefixWarmupFingerprint
	}
	desired := make(map[string]pendingWarmup)
	for i := range snapshot.Models {
		model := &snapshot.Models[i]
		if model.State != "loaded" || !isPolyStrataEngine(model.Engine) || model.PiModel == "" {
			continue
		}
		endpointURL := ""
		if model.Endpoint != nil {
			endpointURL = model.Endpoint.BaseURL
		}
		var matchedSpec *DirectPiModelSpec
		for j := range specs {
			if sameLocalPiModel(specs[j].PiModel, model.PiModel) {
				matchedSpec = &specs[j]
				break
			}
		}
		var efforts []string
		defaultEffort := ""
		auth := prefixWarmupAuthSource{toolStateDir: toolStateDir}
		if matchedSpec != nil {
			efforts = normalizedLocalEfforts(matchedSpec.Efforts)
			defaultEffort = ResolveLocalDefaultEffort(matchedSpec.Efforts, matchedSpec.DefaultEffort)
			auth.specBaseURL = matchedSpec.BaseURL
			auth.specAPIKeyFile = matchedSpec.APIKeyFile
		}
		modelID := model.ID
		target := PrefixWarmupTarget{
			ModelID:         modelID,
			PiModel:         model.PiModel,
			Engine:          model.Engine,
			EngineLabel:     model.EngineLabel,
			Pool:            model.Pool,
			ContextTokens:   effectiveContextTokens(*model),
			EndpointBaseURL: endpointURL,
			Efforts:         efforts,
			DefaultEffort:   defaultEffort,
			BeginIdleStep: func(stepParentCtx, waitCtx context.Context) (context.Context, func() bool, func(), error) {
				return l.beginIdleWarmupStep(stepParentCtx, waitCtx, modelID)
			},
		}
		desired[modelID] = pendingWarmup{
			target: target,
			auth:   auth,
			fp:     prefixWarmupFingerprintFor(snapshot.ToolVersion, target),
		}
	}

	l.mu.Lock()
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.stopGen != expectedStopGen {
		l.mu.Unlock()
		return
	}
	var invalidated []string
	recordInvalidated := func(piModel string) {
		if piModel != "" && !slices.Contains(invalidated, piModel) {
			invalidated = append(invalidated, piModel)
		}
	}
	for id, fp := range l.prefixWarmed {
		if want, ok := desired[id]; !ok || want.fp != fp {
			delete(l.prefixWarmed, id)
			recordInvalidated(fp.PiModel)
		}
	}
	for id, active := range l.prefixWarmups {
		if want, ok := desired[id]; !ok || active.fp != want.fp {
			active.cancel()
			delete(l.prefixWarmups, id)
			recordInvalidated(active.fp.PiModel)
		}
	}
	// Evict any disk-persisted pins left behind by offline unloads, engine
	// switches, or machine reboots when a catalog row is not an active desired
	// PolyStrata warm-up target.
	for i := range snapshot.Models {
		model := &snapshot.Models[i]
		if _, wanted := desired[model.ID]; !wanted && strings.TrimSpace(model.PiModel) != "" {
			recordInvalidated(model.PiModel)
		}
	}
	type warmupLaunch struct {
		ctx     context.Context
		active  *activePrefixWarmup
		waitFor []<-chan struct{}
		target  PrefixWarmupTarget
		auth    prefixWarmupAuthSource
		fp      prefixWarmupFingerprint
	}
	var toLaunch []warmupLaunch
	if l.warmupPrefix != nil {
		for _, pending := range desired {
			id := pending.target.ModelID
			if warmedFP, ok := l.prefixWarmed[id]; ok && warmedFP == pending.fp {
				continue
			}
			if _, running := l.prefixWarmups[id]; running {
				continue
			}
			l.wg.Add(1)
			warmupCtx, warmupCancel := context.WithCancel(l.ctx)
			done := make(chan struct{})
			active := &activePrefixWarmup{fp: pending.fp, cancel: warmupCancel, done: done}
			l.prefixWarmups[id] = active
			if l.prefixWarmupInFlight == nil {
				l.prefixWarmupInFlight = make(map[string][]<-chan struct{})
			}
			live := l.prefixWarmupInFlight[id][:0]
			for _, ch := range l.prefixWarmupInFlight[id] {
				select {
				case <-ch:
				default:
					live = append(live, ch)
				}
			}
			waitFor := append([]<-chan struct{}(nil), live...)
			l.prefixWarmupInFlight[id] = append(live, done)
			toLaunch = append(toLaunch, warmupLaunch{
				ctx:     warmupCtx,
				active:  active,
				waitFor: waitFor,
				target:  pending.target,
				auth:    pending.auth,
				fp:      pending.fp,
			})
		}
	}
	l.mu.Unlock()
	// Invalidate superseded pins before launching replacement warm-ups so a fast
	// replacement cannot Reserve/Commit before the stale invalidation runs.
	l.notifyPrefixWarmupInvalidatedModels(invalidated)
	for _, item := range toLaunch {
		go l.runPrefixWarmup(item.ctx, item.active, item.waitFor, item.target, item.auth, item.fp, expectedStopGen)
	}
}

func (l *Library) runPrefixWarmup(
	ctx context.Context,
	active *activePrefixWarmup,
	waitFor []<-chan struct{},
	target PrefixWarmupTarget,
	auth prefixWarmupAuthSource,
	fp prefixWarmupFingerprint,
	expectedStopGen uint64,
) {
	defer l.wg.Done()
	defer active.cancel()
	defer close(active.done)
	defer func() {
		l.mu.Lock()
		if l.prefixWarmups[target.ModelID] == active {
			delete(l.prefixWarmups, target.ModelID)
		}
		list := l.prefixWarmupInFlight[target.ModelID]
		for i, ch := range list {
			if ch == active.done {
				list = append(list[:i], list[i+1:]...)
				break
			}
		}
		if len(list) == 0 {
			delete(l.prefixWarmupInFlight, target.ModelID)
		} else {
			l.prefixWarmupInFlight[target.ModelID] = list
		}
		l.mu.Unlock()
	}()

	for _, prevDone := range waitFor {
		select {
		case <-prevDone:
		case <-ctx.Done():
			return
		}
	}
	if ctx.Err() != nil {
		return
	}
	if target.EndpointAPIKey == "" {
		target.EndpointAPIKey = resolveWarmupEndpointAPIKey(
			auth.toolStateDir,
			target.ModelID,
			target.EndpointBaseURL,
			auth.specBaseURL,
			auth.specAPIKeyFile,
		)
	}
	if ctx.Err() != nil {
		return
	}
	done, err := l.warmupPrefix(ctx, target)

	l.mu.Lock()
	current := l.prefixWarmups[target.ModelID]
	if current == active {
		delete(l.prefixWarmups, target.ModelID)
		if ctx.Err() == nil && !l.closed && l.stoppingCount == 0 && l.stopGen == expectedStopGen && (done || err != nil) {
			l.prefixWarmed[target.ModelID] = fp
		}
	}
	l.mu.Unlock()

	if ctx.Err() != nil {
		return
	}
	if err != nil {
		slog.Warn("local_models.prefix_warmup_failed", "model", target.ModelID, "pi_model", target.PiModel, "error", err)
		return
	}
	if done {
		slog.Info("local_models.prefix_warmed", "model", target.ModelID, "pi_model", target.PiModel)
	}
}

func (l *Library) notifyBeforeModelTeardown() {
	if l == nil || l.beforeModelTeardown == nil {
		return
	}
	l.beforeModelTeardown()
}

func (l *Library) notifyPrefixWarmupInvalidated(piModel string) {
	if l != nil && l.onPrefixWarmupInvalidated != nil {
		l.onPrefixWarmupInvalidated(piModel)
	}
}

func (l *Library) notifyPrefixWarmupInvalidatedModels(piModels []string) {
	if l == nil || l.onPrefixWarmupInvalidated == nil || len(piModels) == 0 {
		return
	}
	seen := make(map[string]struct{}, len(piModels))
	for _, piModel := range piModels {
		if _, dup := seen[piModel]; dup {
			continue
		}
		seen[piModel] = struct{}{}
		l.onPrefixWarmupInvalidated(piModel)
	}
}

func (l *Library) cancelPrefixWarmup(modelID string) {
	if modelID == "" {
		return
	}
	l.mu.Lock()
	invalidated := l.cancelPrefixWarmupLocked(modelID)
	l.mu.Unlock()
	l.notifyBeforeModelTeardown()
	l.notifyPrefixWarmupInvalidatedModels(invalidated)
}

// cancelPrefixWarmupLocked cancels in-flight warm-ups and clears warmed state
// for modelID under l.mu, returning the invalidated PiModel selectors for the
// caller to notify after releasing l.mu.
func (l *Library) cancelPrefixWarmupLocked(modelID string) []string {
	if modelID == "" {
		return nil
	}
	var piModels []string
	if fp, ok := l.prefixWarmed[modelID]; ok {
		if fp.PiModel != "" {
			piModels = append(piModels, fp.PiModel)
		}
		delete(l.prefixWarmed, modelID)
	}
	if active, ok := l.prefixWarmups[modelID]; ok {
		if active.fp.PiModel != "" && !slices.Contains(piModels, active.fp.PiModel) {
			piModels = append(piModels, active.fp.PiModel)
		}
		active.cancel()
		delete(l.prefixWarmups, modelID)
	}
	for _, cancel := range l.takeIdlePreemptLocked(modelID) {
		cancel()
	}
	if len(piModels) == 0 {
		if l.current != nil {
			for i := range l.current.Models {
				if l.current.Models[i].ID == modelID && l.current.Models[i].PiModel != "" {
					piModels = append(piModels, l.current.Models[i].PiModel)
					break
				}
			}
		} else {
			// Before the first Refresh populates l.current, modelID cannot be
			// mapped to its PiModel key, so cold-startup load/unload/remove
			// fails closed rather than leaving stale on-disk pins behind.
			piModels = append(piModels, "")
		}
	}
	return piModels
}

func (l *Library) cancelAllPrefixWarmups() {
	l.mu.Lock()
	l.stopAllPrefixWarmupsLocked()
	l.mu.Unlock()
	l.notifyBeforeModelTeardown()
	l.notifyPrefixWarmupInvalidated("")
}

// stopAllPrefixWarmupsLocked cancels in-flight warm-up goroutines and clears
// in-memory warm-up state without triggering semantic disk-pin invalidation
// (used directly by Library.Close where model servers keep running across
// Daemon restarts).
func (l *Library) stopAllPrefixWarmupsLocked() {
	for id, active := range l.prefixWarmups {
		active.cancel()
		delete(l.prefixWarmups, id)
	}
	for id := range l.idlePreempt {
		for _, cancel := range l.takeIdlePreemptLocked(id) {
			cancel()
		}
	}
	clear(l.prefixWarmed)
}

// PolyStrataWarmupEndpoint returns the loopback base URL and bearer API key for
// a currently loaded PolyStrata model identified by its Pi model or library ID.
func (l *Library) PolyStrataWarmupEndpoint(model string) (baseURL, apiKey string, ok bool) {
	if l == nil || strings.TrimSpace(model) == "" {
		return "", "", false
	}
	l.mu.Lock()
	var (
		modelID        string
		endpointURL    string
		specBaseURL    string
		specAPIKeyFile string
	)
	if l.current != nil && l.current.Available {
		for i := range l.current.Models {
			m := &l.current.Models[i]
			if m.State != "loaded" || !isPolyStrataEngine(m.Engine) {
				continue
			}
			if !sameLocalPiModel(m.PiModel, model) && !strings.EqualFold(strings.TrimSpace(m.ID), strings.TrimSpace(model)) {
				continue
			}
			if m.Endpoint == nil || strings.TrimSpace(m.Endpoint.BaseURL) == "" {
				continue
			}
			modelID = m.ID
			endpointURL = m.Endpoint.BaseURL
			for j := range l.specs {
				if sameLocalPiModel(l.specs[j].PiModel, m.PiModel) {
					specBaseURL = l.specs[j].BaseURL
					specAPIKeyFile = l.specs[j].APIKeyFile
					break
				}
			}
			break
		}
	}
	l.mu.Unlock()
	if endpointURL == "" {
		return "", "", false
	}
	toolStateDir := ""
	if tool := l.currentTool(); tool != nil {
		toolStateDir = tool.StateDirectory
	}
	apiKey = resolveWarmupEndpointAPIKey(toolStateDir, modelID, endpointURL, specBaseURL, specAPIKeyFile)
	return endpointURL, apiKey, true
}

// HostRAMBytes returns the latest reported host total RAM in bytes, or 0 when unknown.
func (l *Library) HostRAMBytes() uint64 {
	if l == nil {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.current == nil || l.current.Host == nil {
		return 0
	}
	return l.current.Host.RamTotalBytes
}
