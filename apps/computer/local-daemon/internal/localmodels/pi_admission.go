package localmodels

import (
	"context"
	"errors"
	"io/fs"
	"log/slog"
	"path/filepath"
	"slices"
	"strings"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// An admission reads the kit's canonical plan first. Legacy filenames
// require at most one bounded directory scan across the whole model set;
// subsequent lookups treat the scan strictly as a location cache and
// revalidate the single matched file before returning it.
type piPlanLookup struct {
	stateDir string
	legacy   *diskScanResult
}

func (plans *piPlanLookup) lookup(id string) (record diskModelRecord, incomplete bool) {
	if plans.stateDir == "" || !ValidModelID(id) {
		return diskModelRecord{}, false
	}
	path := filepath.Join(plans.stateDir, "library", "models", sanitizeModelFilename(id)+".json")
	rec, err := readSavedModelFile(path)
	if err == nil && rec.ID == id {
		return rec, false
	}
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return diskModelRecord{}, true
	}
	reused := plans.legacy != nil
	if !reused {
		scan := scanLibraryModelFiles(plans.stateDir)
		plans.legacy = &scan
	}
	rec, found := matchDiskModelByID(plans.legacy.records, id)
	if found && reused && rec.sourcePath != "" {
		fresh, ok := rec.revalidateLegacyFile()
		if !ok {
			return diskModelRecord{}, true
		}
		rec = fresh
	}
	return rec, !found && plans.legacy.hadParseErrors
}

func (plans *piPlanLookup) reconcileLive(id string, spec *DirectPiModelSpec) {
	plan, incomplete := plans.lookup(id)
	plan.reconcileLive(spec, incomplete)
}

func reconcileLoadedLiveCandidate(candidate diskModelRecord, spec *DirectPiModelSpec, probedHealthURL string) bool {
	if candidate.State != "loaded" {
		return false
	}
	if candidate.effectiveBaseURL() != normalizeEndpointURL(spec.BaseURL) {
		return false
	}
	candidateHealthURL := candidate.healthURL()
	if candidateHealthURL == "" || candidateHealthURL != probedHealthURL {
		return false
	}
	candidateSelector := candidate.PiModel
	if candidateSelector == "" && !candidate.PiSpec.lacksModelIdentity() {
		if selected, validSpec := candidate.toDirectPiSpec(); validSpec {
			candidateSelector = selected.PiModel
		}
	}
	if candidateSelector != "" && !sameLocalPiModel(candidateSelector, spec.PiModel) {
		return false
	}
	candidate.reconcileLive(spec, false)
	return true
}

// reconcileCachedLivePostProbe runs unified post-probe readiness and monotonic
// vision reconciliation across every cached-live admission branch (prior disk
// miss, state-less deployment metadata, pre-existing non-loaded records, and
// synthesized specs) with zero extra directory walks.
func (plans *piPlanLookup) reconcileCachedLivePostProbe(id string, spec *DirectPiModelSpec, probedHealthURL string, priorRec diskModelRecord, priorFound bool) bool {
	// 1. Reconcile runtime-index.json (1 bounded file read, 0 directory walks).
	if idx, valid := readRuntimeIndex(plans.stateDir); valid {
		if idxRec, matched := matchDiskModelByID(idx.models, id); matched {
			priorNonLoadedIndex := priorFound && priorRec.indexed && priorRec.State != "" && priorRec.State != "loaded"
			if idxRec.State == "loaded" {
				if !reconcileLoadedLiveCandidate(idxRec, spec, probedHealthURL) {
					return false
				}
			} else if !priorNonLoadedIndex || idxRec.State != priorRec.State {
				return false
			}
		} else if idx.hadParseErrors {
			spec.Vision = false
		}
	} else if idx.hadParseErrors {
		return false
	}

	// 2. Reconcile canonical <sanitize(id)>.json plan file (1 bounded file read, 0 directory walks).
	if plans.stateDir != "" && ValidModelID(id) {
		canonicalPath := filepath.Join(plans.stateDir, "library", "models", sanitizeModelFilename(id)+".json")
		canon, err := readSavedModelFile(canonicalPath)
		if err == nil {
			if canon.ID != id {
				return false
			}
			sameCanonicalFile := priorFound && !priorRec.indexed && filepath.Clean(priorRec.sourcePath) == filepath.Clean(canonicalPath)
			priorStateLess := sameCanonicalFile && priorRec.State == "" && canon.State == ""
			priorNonLoaded := sameCanonicalFile && priorRec.State != "" && priorRec.State != "loaded" && canon.State == priorRec.State
			switch {
			case priorStateLess:
				if canon.effectiveBaseURL() != "" && canon.effectiveBaseURL() != normalizeEndpointURL(spec.BaseURL) {
					return false
				}
				if strings.TrimSpace(canon.HealthURL) != "" && (canon.healthURL() == "" || canon.healthURL() != probedHealthURL) {
					return false
				}
				spec.Vision = false
			case priorNonLoaded:
				// Pre-existing non-loaded canonical plan predating a confirmed live load.
			default:
				if !reconcileLoadedLiveCandidate(canon, spec, probedHealthURL) {
					return false
				}
			}
			return true
		}
		if !errors.Is(err, fs.ErrNotExist) {
			return false
		}
	}

	// 3. Canonical plan absent: revalidate the matched legacy record or reuse
	//    the bounded legacy scan without extra directory walks.
	if priorFound && !priorRec.indexed && priorRec.sourcePath != "" {
		fresh, ok := priorRec.revalidateLegacyFile()
		if !ok {
			return false
		}
		switch {
		case priorRec.State == "" && fresh.State == "":
			if fresh.effectiveBaseURL() != "" && fresh.effectiveBaseURL() != normalizeEndpointURL(spec.BaseURL) {
				return false
			}
			if strings.TrimSpace(fresh.HealthURL) != "" && (fresh.healthURL() == "" || fresh.healthURL() != probedHealthURL) {
				return false
			}
			spec.Vision = false
		case fresh.State == "loaded":
			if !reconcileLoadedLiveCandidate(fresh, spec, probedHealthURL) {
				return false
			}
		case fresh.State != priorRec.State:
			return false
		}
		return true
	}

	plan, incomplete := plans.lookup(id)
	if plan.ID != "" && plan.State == "loaded" {
		if !reconcileLoadedLiveCandidate(plan, spec, probedHealthURL) {
			return false
		}
		return true
	}
	plan.reconcileLive(spec, incomplete)
	return true
}

func (plans *piPlanLookup) apiKeyFile(id, baseURL string) string {
	if plans.stateDir == "" {
		return ""
	}
	normalizedURL := normalizeEndpointURL(baseURL)
	rec, _ := plans.lookup(id)
	if rec.APIKeyFile != "" && (rec.effectiveBaseURL() == "" || normalizedURL == "" || normalizeEndpointURL(rec.effectiveBaseURL()) == normalizedURL) {
		return rec.APIKeyFile
	}
	if normalizedURL == "" {
		return ""
	}
	if plans.legacy == nil {
		scan := scanLibraryModelFiles(plans.stateDir)
		plans.legacy = &scan
	}
	for _, candidate := range plans.legacy.records {
		if candidate.APIKeyFile == "" || normalizeEndpointURL(candidate.effectiveBaseURL()) != normalizedURL {
			continue
		}
		if candidate.sourcePath != "" {
			fresh, err := readSavedModelFile(candidate.sourcePath)
			if err != nil || fresh.APIKeyFile == "" || normalizeEndpointURL(fresh.effectiveBaseURL()) != normalizedURL {
				continue
			}
			return fresh.APIKeyFile
		}
		return candidate.APIKeyFile
	}
	return ""
}

// Bind a live selector before comparing the plan. A capability alone can
// veto vision but cannot supply the rest of an inference profile.
func (plans *piPlanLookup) resolve(rec diskModelRecord, liveSelector string) diskModelRecord {
	if rec.PiModel == "" && rec.PiSpec.lacksModelIdentity() && liveSelector != "" {
		rec.PiModel = liveSelector
		rec.minimalIndex = true
	}
	if !rec.indexed || rec.State != "loaded" || rec.healthURL() == "" ||
		(!rec.minimalIndex && !rec.PiSpec.Vision && rec.PiSpec.ContextTokens > 0 && rec.PiSpec.Efforts != nil) {
		return rec
	}
	plan, incomplete := plans.lookup(rec.ID)
	if incomplete || plan.vetoesVision(rec.PiModel, rec.effectiveBaseURL()) || (rec.PiSpec != nil && !rec.PiSpec.Vision) {
		rec.restrictToText()
	}
	if plan.State != "loaded" || rec.effectiveBaseURL() != plan.effectiveBaseURL() {
		return rec
	}
	spec, ok := plan.toDirectPiSpec()
	if !ok || (rec.PiModel != "" && !sameLocalPiModel(rec.PiModel, spec.PiModel)) {
		return rec
	}
	if rec.PiSpec != nil {
		index := *rec.PiSpec
		index.fillSettings(&spec)
		if !rec.minimalIndex {
			rec.PiSpec = &index
			return rec
		}
		spec.ContextTokens, spec.Efforts, spec.DefaultEffort = index.ContextTokens, index.Efforts, index.DefaultEffort
	}
	if rec.APIKeyFile != "" {
		spec.APIKeyFile = rec.APIKeyFile
	}
	rec.PiModel, rec.PiSpec = spec.PiModel, &spec
	return rec
}

// A disk index can predate the most recent live status. Retain live
// constraints for this load until a new status, endpoint or unload replaces it.
func (l *Library) reconcileDiskSpecLocked(id string, spec *DirectPiModelSpec) {
	key := localThinkingControlKey(*spec)
	if spec.ThinkingControl == "" {
		spec.ThinkingControl = l.thinkingControls[key]
	}
	load := l.piInstances[id]
	verified := load != nil && load.liveVision != nil && load.matches(*spec)
	if verified {
		spec.Vision = spec.Vision && *load.liveVision
	}
	for _, active := range l.specs {
		if localThinkingControlKey(active) != key || !sameLocalPiModel(active.PiModel, spec.PiModel) {
			continue
		}
		if verified {
			active.fillSettings(spec)
			spec.ContextTokens, spec.Efforts, spec.DefaultEffort = active.ContextTokens, active.Efforts, active.DefaultEffort
		}
		if spec.ThinkingControl == "" {
			spec.ThinkingControl = active.ThinkingControl
		}
		break
	}
}

// A multi-row bootstrap may advance its scan fence only for its own writes.
func (l *Library) ensureDiskPiProfileSynced(ctx context.Context, records []diskModelRecord, id string, targetSpec DirectPiModelSpec, version diskAdmissionVersion) (uint64, piAdmission) {
	failure := piAdmission{err: &LocalModelLoadError{Code: CodeLoadFailed, ModelID: id}}
	revision := version.specGen
	tool := l.currentTool()
	if tool == nil || tool.StateDirectory == "" {
		return revision, failure
	}
	stateDir := tool.StateDirectory
	if targetSpec.PiModel == "" && targetSpec.Provider != "" && targetSpec.Model != "" {
		targetSpec.PiModel = targetSpec.Provider + "/" + targetSpec.Model
	}
	l.mu.Lock()
	if l.closed || l.stoppingCount > 0 || l.stopGen != version.stopGen {
		l.mu.Unlock()
		return revision, failure
	}
	// Membership or job state may change while the endpoint answers.
	// Let the caller reconcile or join that load before publishing.
	if l.admissionBlockedLocked(id) || !l.matchesDiskSelectorLocked(id, targetSpec.PiModel) {
		l.mu.Unlock()
		return revision, piAdmission{}
	}
	l.reconcileDiskSpecLocked(id, &targetSpec)
	if l.specGen != revision && !slices.ContainsFunc(l.specs, func(s DirectPiModelSpec) bool { return sameDirectPiSpecConfig(s, targetSpec) }) {
		l.mu.Unlock()
		return revision, piAdmission{}
	}
	l.recordDiskEnginesLocked(records)
	l.observePiModelLocked(id, targetSpec.PiModel, targetSpec.BaseURL)
	// An admission only owns its target. Never merge siblings from a disk
	// scan that may predate an unload.
	updated := mergeLoadedSpecsInto(l.specs, []DirectPiModelSpec{targetSpec})
	if !slices.EqualFunc(updated, l.specs, sameDirectPiSpecConfig) {
		l.specs = updated
		l.specGen++
		revision = l.specGen
	}
	l.mu.Unlock()
	return revision, l.publishPiProfile(ctx, stateDir, piLoadTarget{id: id, piModel: targetSpec.PiModel}, version.stopGen)
}

// admissionLegacyScan pairs a pre-probe legacy directory scan with the Library
// generation captured before the scan ran so fallback refreshes discard it if
// an overlapping refresh or unload committed meanwhile.
type admissionLegacyScan struct {
	scan    *diskScanResult
	version diskAdmissionVersion
}

// The zero result asks for live status. Only a failed probe permits a
// direct reload from an idle disk record. A publication error is terminal.
type piAdmission struct {
	ready           bool
	failedHealthURL string
	diskScan        *diskScanResult
	diskScanVersion diskAdmissionVersion
	diskRecord      diskModelRecord
	diskFound       bool
	err             error
}

func (l *Library) admitCachedPiModel(ctx context.Context, row wire.LocalModel) piAdmission {
	l.mu.Lock()
	version := diskAdmissionVersion{stopGen: l.stopGen, specGen: l.specGen, commits: l.commits}
	current := l.rowLocked(func(model wire.LocalModel) bool {
		return model.ID == row.ID && model.State == "loaded" && sameLocalPiModel(model.PiModel, row.PiModel)
	})
	blocked := l.admissionBlockedLocked(row.ID)
	l.mu.Unlock()
	if current == nil || blocked {
		return piAdmission{}
	}
	row = *current
	failure := piAdmission{err: &LocalModelLoadError{Code: CodeLoadFailed, ModelID: row.ID}}
	tool := l.currentTool()
	if tool == nil {
		return failure
	}
	live, known := l.PiSpecForModel(row.PiModel)
	liveHealth := l.resolvedCachedHealthURL(row)
	scan, rec, found := findDiskModelByID(tool.StateDirectory, row.ID)
	plans := piPlanLookup{stateDir: tool.StateDirectory, legacy: scan.legacy}
	fallback := func(failedURL string, record diskModelRecord) piAdmission {
		if plans.legacy != nil {
			scan.legacy = plans.legacy
		}
		return piAdmission{
			failedHealthURL: failedURL,
			diskScan:        &scan,
			diskScanVersion: version,
			diskRecord:      record,
			diskFound:       found,
		}
	}
	spec := live
	if found && rec.State == "loaded" {
		health := rec.healthURL()
		if health == "" {
			return fallback("", rec)
		}
		if l.probeHealth(ctx, health) {
			revalidated, ok := rec.revalidatePostProbe(tool.StateDirectory, row.PiModel)
			if !ok {
				return fallback("", revalidated)
			}
			selected, ok := plans.selectPiSpec(revalidated, live)
			if !ok || !sameLocalPiModel(selected.PiModel, row.PiModel) {
				return fallback("", revalidated)
			}
			_, result := l.ensureDiskPiProfileSynced(ctx, scan.records, row.ID, selected, version)
			if !result.ready && result.err == nil {
				return fallback("", revalidated)
			}
			return result
		}
		// A readiness path can change without a change of engine. A failed
		// probe for this base URL requires status, even if /health still works.
		if health == liveHealth || (row.Endpoint != nil && rec.effectiveBaseURL() == normalizeEndpointURL(row.Endpoint.BaseURL)) {
			return fallback(health, rec)
		}
	}
	// Idle, failed and dead-port records can predate a confirmed load.
	// A partial scan on a miss requires a new status read; carry the scanned
	// incomplete legacy result so fallback refresh reuses it without rescanning.
	if scan.hadParseErrors || row.Endpoint == nil {
		return fallback("", rec)
	}
	if found && rec.State != "" {
		l.mu.Lock()
		load := l.piInstances[row.ID]
		confirmed := load != nil && load.liveVision != nil && load.matches(live)
		l.mu.Unlock()
		if !confirmed || normalizeEndpointURL(live.BaseURL) != normalizeEndpointURL(row.Endpoint.BaseURL) {
			return fallback("", rec)
		}
	} else if known && normalizeEndpointURL(spec.BaseURL) != normalizeEndpointURL(row.Endpoint.BaseURL) {
		// A disk admission can move a load ahead of the cached snapshot.
		return fallback("", rec)
	}
	if !l.probeHealth(ctx, liveHealth) {
		return fallback(liveHealth, rec)
	}
	if !known {
		fallbackSpecs := specsFromSnapshotWithLegacy(tool.StateDirectory, wire.LocalModelsSnapshot{Models: []wire.LocalModel{row}}, nil, scan.legacy)
		if len(fallbackSpecs) != 1 {
			return failure
		}
		spec = fallbackSpecs[0]
	}
	if found && rec.State == "" {
		// Legacy deployment metadata may only identify the key file; keep
		// monotonic text-only restriction while still validating post-probe
		// runtime-index and canonical readiness.
		spec.Vision = false
	}
	if !plans.reconcileCachedLivePostProbe(row.ID, &spec, liveHealth, rec, found) {
		return fallback("", rec)
	}
	_, result := l.ensureDiskPiProfileSynced(ctx, nil, row.ID, spec, version)
	if !result.ready && result.err == nil {
		return fallback("", rec)
	}
	return result
}

// A missing effort list can inherit a lower-priority value. An empty
// list is an explicit instruction to disable reasoning.
func (spec *DirectPiModelSpec) fillSettings(from *DirectPiModelSpec) {
	if from == nil {
		return
	}
	if spec.ContextTokens == 0 {
		spec.ContextTokens = from.ContextTokens
	}
	if spec.Efforts == nil {
		spec.Efforts = from.Efforts
		if spec.DefaultEffort == "" {
			spec.DefaultEffort = from.DefaultEffort
		}
	}
}

// Only a matching live load can supply omitted settings. A sparse
// capability record alone must never reset an existing profile.
func (plans *piPlanLookup) selectPiSpec(rec diskModelRecord, live DirectPiModelSpec) (DirectPiModelSpec, bool) {
	rec = plans.resolve(rec, live.PiModel)
	matched := sameLocalPiModel(rec.PiModel, live.PiModel) && rec.effectiveBaseURL() == normalizeEndpointURL(live.BaseURL)
	if matched && rec.minimalIndex {
		if rec.PiSpec.lacksModelIdentity() {
			live.Vision = live.Vision && !rec.vetoesVision(live.PiModel, live.BaseURL)
		} else {
			plan, valid := rec.toDirectPiSpec()
			if !valid {
				return DirectPiModelSpec{}, false
			}
			live.Vision = plan.Vision
		}
		if rec.PiSpec != nil {
			resolved := *rec.PiSpec
			resolved.fillSettings(&live)
			live.ContextTokens, live.Efforts, live.DefaultEffort = resolved.ContextTokens, resolved.Efforts, resolved.DefaultEffort
		}
		if rec.APIKeyFile != "" {
			live.APIKeyFile = rec.APIKeyFile
		}
		return live, true
	}
	spec, ok := rec.toDirectPiSpec()
	if !ok || (spec.ContextTokens > 0 && spec.Efforts != nil) {
		return spec, ok
	}
	if matched {
		spec.fillSettings(&live)
		return spec, true
	}
	// Legacy kits without pi_spec can still initialize a new profile
	// without Python. An existing profile needs authoritative settings.
	if (rec.indexed && !rec.minimalIndex) || (rec.PiSpec != nil && rec.PiSpec.lacksModelIdentity()) {
		return DirectPiModelSpec{}, false
	}
	entry := readManagedPiModels(ManagedPiDir(plans.stateDir))[spec.Provider]
	if normalizeEndpointURL(entry.BaseURL) == normalizeEndpointURL(spec.BaseURL) && findExistingPiModel(entry, spec.Model) != nil {
		return DirectPiModelSpec{}, false
	}
	if !rec.indexed && rec.PiSpec != nil {
		return spec, true
	}
	if spec.ContextTokens == 0 {
		spec.ContextTokens = defaultLocalContext
	}
	if spec.Efforts == nil {
		spec.Efforts = []string{"low", "medium", "high"}
		spec.DefaultEffort = ResolveLocalDefaultEffort(spec.Efforts, "")
	}
	return spec, true
}

// Serialize both the last admission check and publication with every writer.
// Full refreshes publish current membership so a newer admission wins without
// losing the refresh's removal of unloaded siblings.
func (l *Library) publishPiProfile(ctx context.Context, stateDir string, target piLoadTarget, stopGen uint64) piAdmission {
	result := piAdmission{err: &LocalModelLoadError{Code: CodeLoadFailed, ModelID: target.id}}
	full := target.id == ""
	syncProfile := func() {
		piProfileMu.Lock()
		defer piProfileMu.Unlock()
		l.mu.Lock()
		if l.closed || l.stoppingCount > 0 || l.stopGen != stopGen {
			l.mu.Unlock()
			return
		}
		specs := l.specs
		if !full {
			load := l.piInstances[target.id]
			if load == nil || (target.piModel != "" && !sameLocalPiModel(target.piModel, load.piModel)) ||
				l.admissionBlockedLocked(target.id) || !l.matchesDiskSelectorLocked(target.id, load.piModel) {
				l.mu.Unlock()
				return
			}
			i := slices.IndexFunc(specs, load.matches)
			if i < 0 {
				l.mu.Unlock()
				return
			}
			specs = specs[i : i+1]
		}
		specs = slices.Clone(specs)
		l.mu.Unlock()
		if !full && managedPiMatchesLocalSpec(stateDir, specs[0]) {
			result = piAdmission{ready: true}
			return
		}
		overlay := ReadOverlay(stateDir)
		if _, _, err := syncLocalPiProfileLocked(stateDir, specs, "", overlay != nil && overlay.Mode == "byok", full); err != nil {
			slog.Warn("local_models.pi_profile_sync_failed", "error", err)
			return
		}
		result = piAdmission{ready: true}
	}
	if err := ctx.Err(); err != nil {
		return piAdmission{err: err}
	}
	if l.withPiSettingsSync != nil {
		wrote := false
		l.withPiSettingsSync(func() {
			wrote = true
			syncProfile()
		})
		if wrote || full {
			return result
		}
		// Source Apply can defer a full sync. A Run must verify its own
		// entry under the same profile lock before it can use the model.
	}
	syncProfile()
	return result
}

// Disk evidence can move a load to another port. Only live status can
// reassign a library ID or a selector, even before the first snapshot.
func (l *Library) matchesDiskSelectorLocked(id, piModel string) bool {
	for owner, load := range l.piInstances {
		if (owner == id) != sameLocalPiModel(load.piModel, piModel) {
			return false
		}
	}
	if l.current != nil && l.current.Available {
		for _, row := range l.current.Models {
			if (row.ID == id) != sameLocalPiModel(row.PiModel, piModel) {
				return false
			}
		}
	}
	return true
}
