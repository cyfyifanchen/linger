package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const (
	// fastPathHealthTimeout bounds direct loopback GET /health probes on the
	// zero-Python readiness fast path.
	fastPathHealthTimeout = 300 * time.Millisecond
	// welcomeSnapshotCacheTTL bounds how long a verified cached snapshot may be
	// republished on Gateway reconnect without spawning a cold Python refresh.
	welcomeSnapshotCacheTTL = 30 * time.Second
	maxDiskModelFiles       = DefaultMaxKitCatalogModels
	maxSidecarRuntimeBytes  = 64 << 10
	runtimeIndexFilename    = "runtime-index.json"
	runtimeIndexSchemaV1    = "localmodels.runtime-index/v1"
	maxRuntimeIndexBytes    = 1 << 20
)

var (
	localPiProviderSlugRegexp = regexp.MustCompile(`[^a-z0-9]+`)
	onScanLibraryModelFiles   atomic.Pointer[func(string)]
)

// localPiProviderID builds the direct-Pi provider identifier matching
// localmodels' library_direct.provider_id.
func localPiProviderID(modelID string) string {
	slug := strings.Trim(localPiProviderSlugRegexp.ReplaceAllString(strings.ToLower(strings.TrimSpace(modelID)), "-"), "-")
	if slug == "" {
		return ""
	}
	return localPiProviderPrefix + slug
}

// diskModelRecord is one parsed local model record from either
// $LOCALMODELS_STATE/runtime-index.json (localmodels.runtime-index/v1) or
// $LOCALMODELS_STATE/library/models/*.json.
type diskModelRecord struct {
	ID               string
	State            string
	PiModel          string
	BaseURL          string
	HealthURL        string
	ServedModel      string
	DisplayName      string
	API              string
	DeployDir        string
	APIKeyFile       string
	Engine           string
	Pool             string
	SlotsURL         string
	MetricsURL       string
	ContextTokens    uint64
	Vision           bool
	visionDeclared   bool
	sourcePath       string
	indexed          bool
	minimalIndex     bool
	ReasoningEfforts []string
	ErrorCode        string
	PiSpec           *DirectPiModelSpec
}

type diskScanResult struct {
	dirExists        bool
	fromRuntimeIndex bool
	records          []diskModelRecord
	hadParseErrors   bool
	legacy           *diskScanResult
}

type rawRuntimeIndex struct {
	Schema   string                 `json:"schema"`
	Models   []rawRuntimeIndexModel `json:"models"`
	Sidecars *struct {
		Speech *rawRuntimeIndexSidecar `json:"speech"`
		Tts    *rawRuntimeIndexSidecar `json:"tts"`
	} `json:"sidecars"`
}

type rawRuntimeIndexModel struct {
	ID         string  `json:"id"`
	State      string  `json:"state"`
	Pool       string  `json:"pool"`
	Engine     string  `json:"engine"`
	PiModel    string  `json:"pi_model"`
	BaseURL    string  `json:"base_url"`
	HealthURL  string  `json:"health_url"`
	SlotsURL   *string `json:"slots_url"`
	MetricsURL *string `json:"metrics_url"`
	APIKeyFile string  `json:"api_key_file"`
	ErrorCode  string  `json:"error_code"`
	Error      *struct {
		Code string `json:"code"`
	} `json:"error"`
	PiSpec json.RawMessage `json:"pi_spec"`
}

type rawRuntimeIndexSidecar struct {
	BaseURL    string `json:"base_url"`
	HealthURL  string `json:"health_url"`
	StatusURL  string `json:"status_url"`
	APIKeyFile string `json:"api_key_file"`
}

type runtimeIndexSidecar struct {
	BaseURL    string
	HealthURL  string
	StatusURL  string
	APIKeyFile string
}

type runtimeIndexData struct {
	models         []diskModelRecord
	hadParseErrors bool
	speech         *runtimeIndexSidecar
	tts            *runtimeIndexSidecar
}

type rawDiskModelRecord struct {
	Schema    string `json:"schema"`
	ID        string `json:"id"`
	State     string `json:"state"`
	PiModel   string `json:"pi_model"`
	HealthURL string `json:"health_url"`
	Quant     string `json:"quant"`
	Plan      *struct {
		Model *struct {
			DisplayName string `json:"display_name"`
			Quant       string `json:"quant"`
			ModelID     string `json:"model_id"`
		} `json:"model"`
		Launch *struct {
			Window  any             `json:"window"`
			Vision  json.RawMessage `json:"vision"`
			Runtime string          `json:"runtime"`
		} `json:"launch"`
		Endpoint *struct {
			BaseURL     string  `json:"base_url"`
			HealthURL   string  `json:"health_url"`
			Model       string  `json:"model"`
			SlotsPath   *string `json:"slots_path"`
			MetricsPath *string `json:"metrics_path"`
		} `json:"endpoint"`
		Service *struct {
			DeployDir string `json:"deploy_dir"`
		} `json:"service"`
		Placement *struct {
			Pool string `json:"pool"`
		} `json:"placement"`
		Engine json.RawMessage `json:"engine"`
	} `json:"plan"`
	Registration *struct {
		Kind       string `json:"kind"`
		Provider   string `json:"provider"`
		Model      string `json:"model"`
		PiProvider string `json:"pi_provider"`
		PiModel    string `json:"pi_model"`
		BaseURL    string `json:"base_url"`
		API        string `json:"api"`
	} `json:"registration"`
	LoadPosture *struct {
		EffectivePosture *struct {
			ContextTokens any `json:"context_tokens"`
		} `json:"effective_posture"`
	} `json:"load_posture"`
	CatalogEntry *struct {
		ReasoningEfforts []string `json:"reasoning_efforts"`
	} `json:"catalog_entry"`
	Error *struct {
		Code string `json:"code"`
	} `json:"error"`
	PiSpec json.RawMessage `json:"pi_spec"`
}

// parseOptionalPiSpec decodes an optional pi_spec JSON payload. Null or empty
// object payloads (`{}`) return (nil, true) so callers fall back to
// synthesizing a DirectPiModelSpec from the surrounding record fields.
func parseOptionalPiSpec(raw json.RawMessage) (*DirectPiModelSpec, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, true
	}
	var spec struct {
		DirectPiModelSpec
		ReasoningEfforts []string `json:"reasoning_efforts"`
	}
	if err := json.Unmarshal(trimmed, &spec); err != nil {
		return nil, false
	}
	// A false-only spec is authoritative even though every Go field is zero.
	if len(bytes.TrimSpace(trimmed[1:len(trimmed)-1])) == 0 {
		return nil, true
	}
	if spec.Efforts == nil {
		spec.Efforts = spec.ReasoningEfforts
	}
	return &spec.DirectPiModelSpec, true
}

func isSafeJSONEntryName(name string) bool {
	if name == "" || name == "." || name == ".." || !strings.HasSuffix(name, ".json") {
		return false
	}
	if strings.ContainsAny(name, `/\`) || strings.ContainsRune(name, 0) {
		return false
	}
	return filepath.Base(name) == name
}

// isSafeAbsolutePath validates that raw is an absolute filesystem path without
// NUL bytes or parent-directory traversal segments.
func isSafeAbsolutePath(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.ContainsRune(trimmed, 0) || !filepath.IsAbs(trimmed) {
		return false
	}
	for _, seg := range strings.FieldsFunc(trimmed, func(r rune) bool { return r == '/' || r == '\\' }) {
		if seg == ".." {
			return false
		}
	}
	return true
}

func parseFlexibleUint64(value any) uint64 {
	switch v := value.(type) {
	case float64:
		if v > 0 {
			return uint64(v)
		}
	case int:
		if v > 0 {
			return uint64(v)
		}
	case int64:
		if v > 0 {
			return uint64(v)
		}
	case uint64:
		return v
	case json.Number:
		if n, err := v.Int64(); err == nil && n > 0 {
			return uint64(n)
		}
	case string:
		if n, err := strconv.ParseUint(strings.TrimSpace(v), 10, 64); err == nil {
			return n
		}
	}
	return 0
}

func parseVisionEnabled(value any) bool {
	switch v := value.(type) {
	case bool:
		return v
	case string:
		switch strings.ToLower(strings.TrimSpace(v)) {
		case "cpu", "gpu":
			return true
		case "", "off", "false":
			return false
		}
	case nil:
		return false
	}
	slog.Warn("local_models.unknown_vision_mode")
	return false
}

// readRuntimeIndex parses $LOCALMODELS_STATE/runtime-index.json when present
// as a regular file matching schema localmodels.runtime-index/v1. Absent,
// symlinked, oversized, malformed, or incompatible files return ok == false so
// callers fall back seamlessly to library/models/*.json or <subdir>/runtime.json.
func readRuntimeIndex(stateDir string) (runtimeIndexData, bool) {
	if strings.TrimSpace(stateDir) == "" {
		return runtimeIndexData{}, false
	}
	path := filepath.Join(filepath.Clean(stateDir), runtimeIndexFilename)
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return runtimeIndexData{hadParseErrors: !errors.Is(err, fs.ErrNotExist)}, false
	}
	raw, err := readBounded(path, maxRuntimeIndexBytes+1)
	if err != nil || len(raw) > maxRuntimeIndexBytes {
		return runtimeIndexData{hadParseErrors: true}, false
	}
	var doc rawRuntimeIndex
	if err := json.Unmarshal(raw, &doc); err != nil {
		return runtimeIndexData{hadParseErrors: true}, false
	}
	if strings.TrimSpace(doc.Schema) != runtimeIndexSchemaV1 {
		return runtimeIndexData{}, false
	}

	limit := len(doc.Models)
	hadParseErrors := false
	if limit > maxDiskModelFiles {
		limit = maxDiskModelFiles
		hadParseErrors = true
	}
	models := make([]diskModelRecord, 0, limit)
	for i := 0; i < limit; i++ {
		rec, ok := parseRuntimeIndexModel(doc.Models[i])
		if !ok {
			hadParseErrors = true
			continue
		}
		models = append(models, rec)
	}
	data := runtimeIndexData{
		models:         models,
		hadParseErrors: hadParseErrors,
	}
	if doc.Sidecars != nil {
		if doc.Sidecars.Speech != nil {
			data.speech = &runtimeIndexSidecar{
				BaseURL:    strings.TrimSpace(doc.Sidecars.Speech.BaseURL),
				HealthURL:  strings.TrimSpace(doc.Sidecars.Speech.HealthURL),
				StatusURL:  strings.TrimSpace(doc.Sidecars.Speech.StatusURL),
				APIKeyFile: strings.TrimSpace(doc.Sidecars.Speech.APIKeyFile),
			}
		}
		if doc.Sidecars.Tts != nil {
			data.tts = &runtimeIndexSidecar{
				BaseURL:    strings.TrimSpace(doc.Sidecars.Tts.BaseURL),
				HealthURL:  strings.TrimSpace(doc.Sidecars.Tts.HealthURL),
				StatusURL:  strings.TrimSpace(doc.Sidecars.Tts.StatusURL),
				APIKeyFile: strings.TrimSpace(doc.Sidecars.Tts.APIKeyFile),
			}
		}
	}
	return data, true
}

// A capability-only spec can veto vision but cannot replace a loaded
// profile's context window, effort settings, or model identity.
func (spec *DirectPiModelSpec) lacksModelIdentity() bool {
	return spec == nil || (spec.PiModel == "" && spec.Provider == "" && spec.Model == "")
}

func parseRuntimeIndexModel(doc rawRuntimeIndexModel) (diskModelRecord, bool) {
	id := strings.TrimSpace(doc.ID)
	if !ValidModelID(id) {
		return diskModelRecord{}, false
	}
	piSpec, ok := parseOptionalPiSpec(doc.PiSpec)
	if !ok {
		return diskModelRecord{}, false
	}
	rec := diskModelRecord{
		ID:           id,
		State:        strings.TrimSpace(doc.State),
		Pool:         strings.TrimSpace(doc.Pool),
		Engine:       normalizeEngineName(doc.Engine),
		BaseURL:      strings.TrimSpace(doc.BaseURL),
		HealthURL:    strings.TrimSpace(doc.HealthURL),
		SlotsURL:     derefString(doc.SlotsURL),
		MetricsURL:   derefString(doc.MetricsURL),
		PiSpec:       piSpec,
		indexed:      true,
		minimalIndex: piSpec.lacksModelIdentity(),
	}
	if apiKeyFile := strings.TrimSpace(doc.APIKeyFile); isSafeAbsolutePath(apiKeyFile) {
		rec.APIKeyFile = filepath.Clean(apiKeyFile)
	}
	if doc.Error != nil && strings.TrimSpace(doc.Error.Code) != "" {
		rec.ErrorCode = strings.TrimSpace(doc.Error.Code)
	} else {
		rec.ErrorCode = strings.TrimSpace(doc.ErrorCode)
	}
	piModel := strings.TrimSpace(doc.PiModel)
	if piModel == "" && rec.PiSpec != nil {
		piModel = strings.TrimSpace(rec.PiSpec.PiModel)
	}
	rec.PiModel = NormalizeLocalPiModel(piModel)
	return rec, true
}

// Only the same loaded endpoint can supply omitted settings or veto
// live vision. A missing row in an incomplete scan cannot confirm vision.
func (rec diskModelRecord) reconcileLive(spec *DirectPiModelSpec, incomplete bool) {
	if incomplete || rec.vetoesVision(spec.PiModel, spec.BaseURL) {
		spec.Vision = false
	}
	if rec.State != "loaded" || rec.healthURL() == "" || rec.effectiveBaseURL() != normalizeEndpointURL(spec.BaseURL) {
		return
	}
	if rec.indexed && rec.PiSpec.lacksModelIdentity() {
		if rec.PiModel == "" || sameLocalPiModel(rec.PiModel, spec.PiModel) {
			spec.fillSettings(rec.PiSpec)
		}
	} else if selected, valid := rec.toDirectPiSpec(); valid && sameLocalPiModel(selected.PiModel, spec.PiModel) {
		spec.fillSettings(&selected)
	}
}

func (rec diskModelRecord) vetoesVision(piModel, baseURL string) bool {
	if rec.State != "loaded" {
		return false
	}
	// A malformed loaded record cannot corroborate live vision. A valid
	// record at a different endpoint can simply predate the current load.
	if rec.healthURL() == "" {
		return true
	}
	if !rec.PiSpec.lacksModelIdentity() {
		selected, valid := rec.toDirectPiSpec()
		if !valid {
			return true
		}
		rec.PiModel = selected.PiModel
	}
	if rec.effectiveBaseURL() != normalizeEndpointURL(baseURL) {
		return false
	}
	if rec.PiModel != "" && piModel != "" && !sameLocalPiModel(rec.PiModel, piModel) {
		return true
	}
	return rec.visionDeclared && !rec.Vision || rec.PiSpec != nil && !rec.PiSpec.Vision
}

func (rec *diskModelRecord) restrictToText() {
	rec.visionDeclared, rec.Vision = true, false
	if rec.PiSpec != nil {
		spec := *rec.PiSpec
		spec.Vision = false
		rec.PiSpec = &spec
	}
}

// Inventory reads stop at a valid runtime index. Only Pi admission needs
// to check a matching saved launch plan for a loaded index entry.
func readDiskModelRecords(stateDir string) diskScanResult {
	idx, ok := readRuntimeIndex(stateDir)
	scan := diskScanResult{
		dirExists:        ok,
		fromRuntimeIndex: ok,
		records:          idx.models,
		hadParseErrors:   idx.hadParseErrors,
	}
	if !ok {
		scan.records = scan.fallbackRecords(stateDir)
	}
	return scan
}

// scanLibraryModelFiles scans $LOCALMODELS_STATE/library/models/*.json directly
// in Go without spawning Python. Partial, corrupt, symlinked, or invalid
// entries are skipped safely without failing sibling records.
func scanLibraryModelFiles(stateDir string) diskScanResult {
	if strings.TrimSpace(stateDir) == "" {
		return diskScanResult{}
	}
	if fn := onScanLibraryModelFiles.Load(); fn != nil {
		(*fn)(stateDir)
	}
	modelsDir := filepath.Join(filepath.Clean(stateDir), "library", "models")
	entries, err := os.ReadDir(modelsDir)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return diskScanResult{dirExists: false}
		}
		return diskScanResult{dirExists: false, hadParseErrors: true}
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !isSafeJSONEntryName(entry.Name()) {
			continue
		}
		names = append(names, entry.Name())
	}
	sort.Strings(names)
	limit := min(len(names), maxDiskModelFiles)
	result := diskScanResult{
		dirExists:      true,
		records:        make([]diskModelRecord, 0, limit),
		hadParseErrors: len(names) > limit,
	}
	for _, name := range names[:limit] {
		path := filepath.Join(modelsDir, name)
		rec, err := readSavedModelFile(path)
		if err != nil {
			result.hadParseErrors = true
			continue
		}
		result.records = append(result.records, rec)
	}
	return result
}

func readSavedModelFile(path string) (diskModelRecord, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return diskModelRecord{}, err
	}
	if !info.Mode().IsRegular() {
		return diskModelRecord{}, fs.ErrInvalid
	}
	raw, err := readBounded(path, maxDeployRecordBytes)
	if err != nil {
		return diskModelRecord{}, err
	}
	rec, ok := parseDiskModelRecord(raw)
	if !ok {
		return diskModelRecord{}, fs.ErrInvalid
	}
	rec.sourcePath = path
	return rec, nil
}

// revalidateLegacyFile re-reads the single non-indexed file that produced rec
// after a health probe completes, without scanning the directory. If the file
// changed incompatibly, disappeared, or cannot be parsed, it withholds vision.
func (rec diskModelRecord) revalidateLegacyFile() (diskModelRecord, bool) {
	if rec.indexed || rec.sourcePath == "" {
		return rec, true
	}
	fresh, err := readSavedModelFile(rec.sourcePath)
	if err != nil || fresh.ID != rec.ID {
		rec.restrictToText()
		return rec, false
	}
	if rec.visionDeclared && !rec.Vision || rec.PiSpec != nil && !rec.PiSpec.Vision {
		fresh.restrictToText()
	}
	return fresh, true
}

// reconcilePostProbeRecord verifies that an authoritative post-probe record
// (from runtime-index.json or the canonical <sanitize(id)>.json plan file)
// still matches the probed endpoint, validated health URL, and selector, and
// applies any tightened text-only veto onto revalidated.
func reconcilePostProbeRecord(revalidated *diskModelRecord, candidate diskModelRecord, probedBaseURL, probedHealthURL, expectedSelector string) bool {
	if candidate.State != "loaded" {
		return false
	}
	if candidate.effectiveBaseURL() != "" && candidate.effectiveBaseURL() != probedBaseURL {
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
	if candidateSelector != "" && !sameLocalPiModel(candidateSelector, revalidated.PiModel) {
		return false
	}
	if expectedSelector != "" && candidateSelector != "" && !sameLocalPiModel(candidateSelector, expectedSelector) {
		return false
	}
	if candidate.vetoesVision(revalidated.PiModel, revalidated.effectiveBaseURL()) ||
		(candidate.PiSpec != nil && !candidate.PiSpec.Vision) {
		revalidated.restrictToText()
	}
	return true
}

// revalidatePostProbe verifies that a record's underlying runtime index entry,
// canonical plan file, or legacy launch file still describes the same loaded
// endpoint, validated readiness URL, and Pi model selector after its health
// probe succeeded, preventing mid-probe selector, readiness, or capability
// rewrites from being published under the previous identity.
func (rec diskModelRecord) revalidatePostProbe(stateDir, expectedSelector string) (diskModelRecord, bool) {
	var (
		revalidated diskModelRecord
		ok          bool
	)
	probedBaseURL := rec.effectiveBaseURL()
	probedHealthURL := rec.healthURL()
	if rec.indexed {
		idx, valid := readRuntimeIndex(stateDir)
		if !valid {
			return diskModelRecord{}, false
		}
		fresh, found := matchDiskModelByID(idx.models, rec.ID)
		if !found {
			return diskModelRecord{}, false
		}
		if rec.minimalIndex && fresh.minimalIndex && fresh.PiModel == "" && rec.PiModel != "" {
			fresh.PiModel = rec.PiModel
		}
		if (rec.visionDeclared && !rec.Vision) || (rec.PiSpec != nil && !rec.PiSpec.Vision) {
			fresh.restrictToText()
		}
		revalidated, ok = fresh, true
	} else {
		revalidated, ok = rec.revalidateLegacyFile()
		if ok {
			if idx, valid := readRuntimeIndex(stateDir); valid {
				if idxRec, found := matchDiskModelByID(idx.models, rec.ID); found {
					if !reconcilePostProbeRecord(&revalidated, idxRec, probedBaseURL, probedHealthURL, expectedSelector) {
						return revalidated, false
					}
				} else if idx.hadParseErrors {
					revalidated.restrictToText()
				}
			} else if idx.hadParseErrors {
				revalidated.restrictToText()
			}
			if stateDir != "" && ValidModelID(rec.ID) {
				canonicalPath := filepath.Join(stateDir, "library", "models", sanitizeModelFilename(rec.ID)+".json")
				if filepath.Clean(rec.sourcePath) != filepath.Clean(canonicalPath) {
					canon, err := readSavedModelFile(canonicalPath)
					if err == nil {
						if canon.ID != rec.ID || !reconcilePostProbeRecord(&revalidated, canon, probedBaseURL, probedHealthURL, expectedSelector) {
							return revalidated, false
						}
					} else if !errors.Is(err, fs.ErrNotExist) {
						return revalidated, false
					}
				}
			}
		}
	}
	if !ok || revalidated.State != "loaded" ||
		revalidated.effectiveBaseURL() != probedBaseURL ||
		revalidated.healthURL() != probedHealthURL {
		return revalidated, false
	}
	if rec.PiModel != "" && !sameLocalPiModel(revalidated.PiModel, rec.PiModel) {
		return revalidated, false
	}
	if expectedSelector != "" && revalidated.PiModel != "" && !sameLocalPiModel(revalidated.PiModel, expectedSelector) {
		return revalidated, false
	}
	return revalidated, true
}

func mergeDiskRecords(primary, fallback []diskModelRecord) []diskModelRecord {
	merged := make([]diskModelRecord, 0, len(primary)+len(fallback))
	seen := make(map[string]struct{}, len(primary)+len(fallback))
	for _, rec := range primary {
		if _, dup := seen[rec.ID]; dup {
			continue
		}
		seen[rec.ID] = struct{}{}
		merged = append(merged, rec)
	}
	for _, rec := range fallback {
		if _, dup := seen[rec.ID]; dup {
			continue
		}
		seen[rec.ID] = struct{}{}
		merged = append(merged, rec)
	}
	return merged
}

// Keep scan errors even on a miss, since a skipped file could be the target.
func (scan *diskScanResult) fallbackRecords(stateDir string) []diskModelRecord {
	fallback := scanLibraryModelFiles(stateDir)
	scan.legacy = &fallback
	records := fallback.records
	// A skipped index row could veto the saved plan. Prefer intact index
	// matches and use unmatched plans for text only.
	if scan.hadParseErrors {
		records = slices.Clone(fallback.records)
		for i := range records {
			records[i].restrictToText()
		}
	}
	scan.dirExists = scan.dirExists || fallback.dirExists
	scan.hadParseErrors = scan.hadParseErrors || fallback.hadParseErrors
	return records
}

// findDiskModelByPiModel looks up piModel using the two-tier on-disk read
// order: runtime-index.json first, falling back to library/models/*.json when
// runtime-index.json is absent, invalid, or does not contain the target model.
func findDiskModelByPiModel(stateDir, piModel string) (diskScanResult, diskModelRecord, bool) {
	scan := readDiskModelRecords(stateDir)
	if rec, found := matchDiskModelByPiModel(scan.records, piModel); found {
		return scan, rec, true
	}
	if scan.fromRuntimeIndex {
		fallback := scan.fallbackRecords(stateDir)
		if rec, found := matchDiskModelByPiModel(fallback, piModel); found {
			if idxRec, exists := matchDiskModelByID(scan.records, rec.ID); exists {
				idxMatches := sameLocalPiModel(idxRec.PiModel, piModel) ||
					(idxRec.PiSpec != nil && sameLocalPiModel(idxRec.PiSpec.PiModel, piModel))
				hasIdxPiModel := idxRec.PiModel != "" || (idxRec.PiSpec != nil && strings.TrimSpace(idxRec.PiSpec.PiModel) != "")
				if hasIdxPiModel && !idxMatches {
					return scan, diskModelRecord{}, false
				}
				if idxRec.PiModel == "" {
					idxRec.PiModel = rec.PiModel
				}
				rec = idxRec
			}
			scan.records = mergeDiskRecords(scan.records, fallback)
			scan.fromRuntimeIndex = false
			return scan, rec, true
		}
	}
	return scan, diskModelRecord{}, false
}

// findDiskModelByID looks up modelID using the two-tier on-disk read order:
// runtime-index.json first, falling back to library/models/*.json when
// runtime-index.json is absent, invalid, or does not contain the target model.
func findDiskModelByID(stateDir, modelID string) (diskScanResult, diskModelRecord, bool) {
	scan := readDiskModelRecords(stateDir)
	rec, found := matchDiskModelByID(scan.records, modelID)
	if found || !scan.fromRuntimeIndex {
		return scan, rec, found
	}
	plans := piPlanLookup{stateDir: stateDir}
	rec, incomplete := plans.lookup(modelID)
	scan.legacy = plans.legacy
	scan.hadParseErrors = scan.hadParseErrors || incomplete
	if rec.ID == "" {
		return scan, diskModelRecord{}, false
	}
	if scan.hadParseErrors {
		rec.restrictToText()
	}
	scan.records = append(scan.records, rec)
	scan.fromRuntimeIndex = false
	return scan, rec, true
}

func parseDiskModelRecord(raw []byte) (diskModelRecord, bool) {
	var doc rawDiskModelRecord
	if err := json.Unmarshal(raw, &doc); err != nil {
		return diskModelRecord{}, false
	}
	id := strings.TrimSpace(doc.ID)
	if !ValidModelID(id) {
		return diskModelRecord{}, false
	}
	rec := diskModelRecord{
		ID:        id,
		State:     strings.TrimSpace(doc.State),
		HealthURL: strings.TrimSpace(doc.HealthURL),
	}
	if doc.Plan != nil {
		if doc.Plan.Endpoint != nil {
			rec.BaseURL = strings.TrimSpace(doc.Plan.Endpoint.BaseURL)
			if healthURL := strings.TrimSpace(doc.Plan.Endpoint.HealthURL); healthURL != "" {
				rec.HealthURL = healthURL
			}
			rec.ServedModel = strings.TrimSpace(doc.Plan.Endpoint.Model)
			rec.SlotsURL = derefString(doc.Plan.Endpoint.SlotsPath)
			rec.MetricsURL = derefString(doc.Plan.Endpoint.MetricsPath)
		}
		launchRuntime := ""
		if doc.Plan.Launch != nil {
			launchRuntime = doc.Plan.Launch.Runtime
		}
		rec.Engine = engineFromPlan(doc.Plan.Engine, launchRuntime)
		if doc.Plan.Placement != nil {
			rec.Pool = strings.TrimSpace(doc.Plan.Placement.Pool)
		}
		if doc.Plan.Model != nil {
			rec.DisplayName = strings.TrimSpace(doc.Plan.Model.DisplayName)
			if rec.ServedModel == "" {
				rec.ServedModel = strings.TrimSpace(doc.Plan.Model.ModelID)
			}
			quant := strings.TrimSpace(doc.Plan.Model.Quant)
			if quant == "" {
				quant = strings.TrimSpace(doc.Quant)
			}
			if rec.DisplayName != "" && quant != "" && !strings.Contains(rec.DisplayName, quant) {
				rec.DisplayName = rec.DisplayName + " (" + quant + ")"
			}
		}
		if doc.Plan.Launch != nil {
			rec.ContextTokens = parseFlexibleUint64(doc.Plan.Launch.Window)
			rec.visionDeclared = len(doc.Plan.Launch.Vision) > 0
			if rec.visionDeclared {
				var mode any
				if json.Unmarshal(doc.Plan.Launch.Vision, &mode) == nil {
					rec.Vision = parseVisionEnabled(mode)
				}
			}
		}
		if doc.Plan.Service != nil {
			deployDir := strings.TrimSpace(doc.Plan.Service.DeployDir)
			if isSafeAbsolutePath(deployDir) {
				rec.DeployDir = filepath.Clean(deployDir)
				rec.APIKeyFile = filepath.Join(rec.DeployDir, "api-key")
			}
		}
	}
	if doc.Registration != nil {
		if rec.BaseURL == "" {
			rec.BaseURL = strings.TrimSpace(doc.Registration.BaseURL)
		}
		if rec.ServedModel == "" {
			rec.ServedModel = strings.TrimSpace(doc.Registration.Model)
		}
		if api := strings.TrimSpace(doc.Registration.API); api != "" {
			rec.API = api
		}
	}
	if doc.LoadPosture != nil && doc.LoadPosture.EffectivePosture != nil {
		if eff := parseFlexibleUint64(doc.LoadPosture.EffectivePosture.ContextTokens); eff > 0 {
			rec.ContextTokens = eff
		}
	}
	// A present empty list explicitly disables reasoning. A nil list has
	// no evidence about which efforts this load supports.
	if doc.CatalogEntry != nil && doc.CatalogEntry.ReasoningEfforts != nil {
		rec.ReasoningEfforts = normalizedLocalEfforts(doc.CatalogEntry.ReasoningEfforts)
	}
	if doc.Error != nil {
		rec.ErrorCode = strings.TrimSpace(doc.Error.Code)
	}
	piSpec, ok := parseOptionalPiSpec(doc.PiSpec)
	if !ok {
		return diskModelRecord{}, false
	}
	rec.PiSpec = piSpec

	piModel := strings.TrimSpace(doc.PiModel)
	if piModel == "" && doc.Registration != nil {
		piModel = strings.TrimSpace(doc.Registration.PiModel)
	}
	if piModel == "" && rec.PiSpec != nil {
		piModel = strings.TrimSpace(rec.PiSpec.PiModel)
	}
	if piModel == "" && rec.ServedModel != "" {
		if providerID := localPiProviderID(rec.ID); providerID != "" {
			piModel = providerID + "/" + rec.ServedModel
		}
	}
	rec.PiModel = NormalizeLocalPiModel(piModel)
	return rec, true
}

func matchDiskModelByPiModel(records []diskModelRecord, piModel string) (diskModelRecord, bool) {
	for _, rec := range records {
		if sameLocalPiModel(rec.PiModel, piModel) {
			return rec, true
		}
		if rec.PiSpec != nil && sameLocalPiModel(rec.PiSpec.PiModel, piModel) {
			return rec, true
		}
	}
	return diskModelRecord{}, false
}

func matchDiskModelByID(records []diskModelRecord, modelID string) (diskModelRecord, bool) {
	for _, rec := range records {
		if rec.ID == modelID {
			return rec, true
		}
	}
	return diskModelRecord{}, false
}

func (rec diskModelRecord) effectiveBaseURL() string {
	if base := normalizeEndpointURL(rec.BaseURL); base != "" {
		return base
	}
	if rec.PiSpec != nil {
		return normalizeEndpointURL(rec.PiSpec.BaseURL)
	}
	return ""
}

// healthURL returns the validated loopback health probe URL for rec, preferring
// an explicit loopback health_url when present and falling back to deriving
// /health from base_url. Non-loopback URLs anywhere on the record fail closed.
func (rec diskModelRecord) healthURL() string {
	baseURL := strings.TrimSpace(rec.BaseURL)
	if baseURL != "" && loopbackHealthURL(baseURL, true) == "" {
		return ""
	}
	if rec.PiSpec != nil && strings.TrimSpace(rec.PiSpec.BaseURL) != "" {
		// Even a selector-less spec must agree with the record's endpoint.
		if loopbackHealthURL(rec.PiSpec.BaseURL, true) == "" ||
			(baseURL != "" && normalizeEndpointURL(rec.PiSpec.BaseURL) != normalizeEndpointURL(baseURL)) {
			return ""
		}
		if baseURL == "" {
			baseURL = strings.TrimSpace(rec.PiSpec.BaseURL)
		}
	}
	if explicit := strings.TrimSpace(rec.HealthURL); explicit != "" {
		base, baseOK := parseLoopbackHTTPURL(baseURL, true)
		probe, probeOK := parseLoopbackHTTPURL(explicit, true)
		if !baseOK || !probeOK || !strings.EqualFold(base.Host, probe.Host) {
			return ""
		}
		return validatedLoopbackURL(explicit)
	}
	return loopbackHealthURL(baseURL, true)
}

// toDirectPiSpec extracts a DirectPiModelSpec from a persisted pi_spec (when
// emitted by newer simplex-localmodels kits) or synthesizes one from the record
// fields and deploy_dir/api-key for kits <= 0.1.0.dev103. Non-loopback
// endpoints are rejected fail-closed.
func (rec diskModelRecord) toDirectPiSpec() (DirectPiModelSpec, bool) {
	if rec.healthURL() == "" {
		return DirectPiModelSpec{}, false
	}
	if rec.PiSpec != nil && rec.PiSpec.lacksModelIdentity() {
		if rec.indexed {
			return DirectPiModelSpec{}, false
		}
		rec.Vision = rec.Vision && rec.PiSpec.Vision
	} else if rec.PiSpec != nil {
		spec := *rec.PiSpec
		if rec.visionDeclared && !rec.Vision {
			spec.Vision = false
		}
		if rec.Engine != "" {
			spec.Engine = rec.Engine
		}
		spec.BaseURL = strings.TrimSpace(spec.BaseURL)
		if spec.BaseURL == "" {
			spec.BaseURL = strings.TrimSpace(rec.BaseURL)
		}
		spec.PiModel = NormalizeLocalPiModel(spec.PiModel)
		spec.Provider = strings.TrimSpace(spec.Provider)
		spec.Model = strings.TrimSpace(spec.Model)
		if (spec.Provider == "" || spec.Model == "") && spec.PiModel != "" {
			if providerID, served, ok := strings.Cut(spec.PiModel, "/"); ok {
				if spec.Provider == "" {
					spec.Provider = providerID
				}
				if spec.Model == "" {
					spec.Model = served
				}
			}
		}
		if spec.Provider == "" || spec.Model == "" {
			return DirectPiModelSpec{}, false
		}
		if spec.PiModel == "" {
			spec.PiModel = spec.Provider + "/" + spec.Model
		}
		if !sameLocalPiModel(spec.PiModel, spec.Provider+"/"+spec.Model) ||
			(rec.PiModel != "" && !sameLocalPiModel(spec.PiModel, rec.PiModel)) {
			return DirectPiModelSpec{}, false
		}
		if strings.TrimSpace(spec.API) == "" {
			spec.API = "openai-completions"
		}
		if strings.TrimSpace(spec.APIKeyFile) != "" {
			if isSafeAbsolutePath(spec.APIKeyFile) {
				spec.APIKeyFile = filepath.Clean(strings.TrimSpace(spec.APIKeyFile))
			} else {
				spec.APIKeyFile = ""
			}
		}
		if spec.APIKeyFile == "" {
			spec.APIKeyFile = rec.APIKeyFile
		}
		if spec.ContextTokens == 0 {
			spec.ContextTokens = rec.ContextTokens
		}
		if spec.Efforts == nil && rec.ReasoningEfforts != nil {
			spec.Efforts = rec.ReasoningEfforts
		}
		if spec.DefaultEffort == "" {
			spec.DefaultEffort = ResolveLocalDefaultEffort(spec.Efforts, "")
		}
		return spec, true
	}

	normalized := NormalizeLocalPiModel(rec.PiModel)
	providerID, servedModel, ok := strings.Cut(normalized, "/")
	if !ok || providerID == "" || servedModel == "" {
		providerID = localPiProviderID(rec.ID)
		servedModel = rec.ServedModel
		if providerID == "" || servedModel == "" {
			return DirectPiModelSpec{}, false
		}
		normalized = providerID + "/" + servedModel
	}
	api := strings.TrimSpace(rec.API)
	if api == "" {
		api = "openai-completions"
	}
	name := strings.TrimSpace(rec.DisplayName)
	if name == "" {
		name = servedModel
	}
	return DirectPiModelSpec{
		Provider:      providerID,
		Model:         servedModel,
		PiModel:       normalized,
		Name:          name,
		API:           api,
		BaseURL:       rec.BaseURL,
		ContextTokens: rec.ContextTokens,
		Vision:        rec.Vision,
		Efforts:       rec.ReasoningEfforts,
		DefaultEffort: ResolveLocalDefaultEffort(rec.ReasoningEfforts, ""),
		APIKeyFile:    rec.APIKeyFile,
		Engine:        rec.Engine,
	}, true
}

func hasDiskJobFile(stateDir, modelID string) bool {
	if strings.TrimSpace(stateDir) == "" || !ValidModelID(modelID) {
		return false
	}
	jobPath := filepath.Join(filepath.Clean(stateDir), "library", "jobs", sanitizeModelFilename(modelID)+".json")
	info, err := os.Lstat(jobPath)
	return err == nil && info.Mode().IsRegular()
}

func hasAnyDiskJobFiles(stateDir string) bool {
	if strings.TrimSpace(stateDir) == "" {
		return false
	}
	jobsDir := filepath.Join(filepath.Clean(stateDir), "library", "jobs")
	entries, err := os.ReadDir(jobsDir)
	if err != nil {
		return false
	}
	for _, entry := range entries {
		if !entry.IsDir() && isSafeJSONEntryName(entry.Name()) {
			return true
		}
	}
	return false
}

// managedPiMatchesLocalSpec performs a lock-free read check of
// pi-home/.pi/agent/models.json to confirm spec is already materialized.
func managedPiMatchesLocalSpec(stateDir string, spec DirectPiModelSpec) bool {
	piDir := ManagedPiDir(stateDir)
	if piDir == "" || spec.Provider == "" || spec.Model == "" {
		return false
	}
	providers := readManagedPiModels(piDir)
	entry, ok := providers[spec.Provider]
	if !ok {
		return false
	}
	expectedAPI := strings.TrimSpace(spec.API)
	if expectedAPI == "" {
		expectedAPI = "openai-completions"
	}
	expectedBaseURL := strings.TrimRight(strings.TrimSpace(spec.BaseURL), "/")
	expectedKey := escapePiConfigLiteral(readLocalAPIKey(spec.APIKeyFile))
	if entry.BaseURL != expectedBaseURL || entry.API != expectedAPI || entry.APIKey != expectedKey {
		return false
	}
	thinkingControl := ""
	if expectedAPI == "openai-completions" && len(spec.Efforts) > 0 {
		thinkingControl = normalizePiThinkingControl(spec.ThinkingControl)
		if thinkingControl == "" {
			thinkingControl = inferExistingPiThinkingControl(entry, expectedBaseURL, expectedAPI, spec.Model)
		}
	}
	expectedCompat := piModelCompatForEndpointWithThinking(expectedAPI, expectedBaseURL, thinkingControl)
	expectedReasoning := len(normalizedLocalEfforts(spec.Efforts)) > 0
	expectedMap := piThinkingLevelMapForControl(spec.Efforts, thinkingControl, false)
	expectedContextWindow := spec.ContextTokens
	if expectedContextWindow == 0 {
		expectedContextWindow = defaultLocalContext
	}
	matchedModel := slices.ContainsFunc(entry.Models, func(model piModelEntry) bool {
		return model.ID == spec.Model && entry.localOverridesMatch(model) &&
			samePiInput(model.Input, piInput(spec.Vision)) &&
			model.ContextWindow == expectedContextWindow &&
			model.MaxTokens == resolveManagedPiMaxTokens(expectedContextWindow, &model) &&
			samePiModelCompat(model.Compat, expectedCompat) &&
			model.Reasoning == expectedReasoning &&
			thinkingLevelMapsEqual(model.ThinkingLevelMap, expectedMap)
	})
	if !matchedModel {
		return false
	}
	wantLevel := piDefaultThinkingLevel(spec.Efforts, spec.DefaultEffort)
	settings := readManagedPiSettings(piDir)
	if settings.ModelThinkingLevels[spec.Provider+"/"+spec.Model] != wantLevel {
		return false
	}
	if wantLevel == "" {
		return true
	}
	if settings.DefaultProvider == spec.Provider && settings.DefaultModel == spec.Model {
		existingDefault := strings.ToLower(strings.TrimSpace(settings.DefaultThinkingLevel))
		if existingDefault == "" || !specAllowsThinkingLevel(spec.Efforts, existingDefault) {
			return false
		}
	}
	return true
}

// readSidecarRuntimeHealthURL reads the validated loopback health URL for the
// named sidecar ("speech" or "tts"), preferring runtime-index.json
// (localmodels.runtime-index/v1) and falling back to
// $LOCALMODELS_STATE/<subdir>/runtime.json when absent or missing the sidecar.
func readSidecarRuntimeHealthURL(stateDir, subdir string) (string, bool) {
	ep, err := discoverSidecarEndpoint(stateDir, subdir)
	if err != nil || ep.HealthURL == "" {
		return "", false
	}
	return ep.HealthURL, true
}

// resolveSidecarHealthURL returns the validated loopback health URL for a
// running sidecar whose cached base URL is baseURL, preferring an explicit
// loopback health_url from runtime-index.json when its host:port matches
// baseURL.
func resolveSidecarHealthURL(stateDir, subdir, baseURL string) string {
	baseParsed, ok := parseLoopbackHTTPURL(baseURL, true)
	if !ok {
		return ""
	}
	if diskHealthURL, ok := readSidecarRuntimeHealthURL(stateDir, subdir); ok {
		if healthParsed, valid := parseLoopbackHTTPURL(diskHealthURL, true); valid &&
			strings.EqualFold(healthParsed.Host, baseParsed.Host) {
			return diskHealthURL
		}
	}
	return loopbackHealthURL(baseURL, false)
}

// probeFastLoopbackHealth probes a validated loopback /health URL with a 300ms
// timeout and no proxy.
func probeFastLoopbackHealth(ctx context.Context, healthURL string) bool {
	if healthURL == "" {
		return false
	}
	probeCtx, cancel := context.WithTimeout(ctx, fastPathHealthTimeout)
	defer cancel()
	return gatewayAnswers(probeCtx, healthURL)
}
