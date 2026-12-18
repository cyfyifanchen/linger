package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"math"
	"net"
	"net/http"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// EngineTelemetrySchema is the snapshot document id for direct loopback
	// engine scrapes.
	EngineTelemetrySchema = "localmodels.engine-telemetry/v1"

	// EngineTelemetryBasisRuntimeIndex means slots and metrics URLs came from
	// runtime-index.json.
	EngineTelemetryBasisRuntimeIndex = "runtime-index"
	// EngineTelemetryBasisLibraryRecord means slots and metrics paths came from
	// a library model plan.endpoint.
	EngineTelemetryBasisLibraryRecord = "library-record"
	// EngineTelemetryBasisDerivedLlama means /slots and /metrics were derived
	// for llama.cpp because the on-disk plan omitted them.
	EngineTelemetryBasisDerivedLlama = "derived-llama"

	engineTelemetryScrapeTimeout = 500 * time.Millisecond
	maxEngineTelemetryBody       = 1 << 20
	maxEngineTelemetrySlots      = 64
	maxEngineTelemetryModels     = 32
)

// EngineTelemetrySnapshot is a privacy-safe scrape of loaded local engines.
// Slot prompt and completion text is never copied into this document.
type EngineTelemetrySnapshot struct {
	Schema     string                 `json:"schema"`
	ObservedAt string                 `json:"observed_at"`
	Available  bool                   `json:"available"`
	Models     []EngineModelTelemetry `json:"models"`
}

// EngineModelTelemetry is one loaded model's loopback scrape.
type EngineModelTelemetry struct {
	ID               string                 `json:"id"`
	Engine           string                 `json:"engine,omitempty"`
	Pool             string                 `json:"pool,omitempty"`
	Basis            string                 `json:"basis"`
	BaseURL          string                 `json:"base_url,omitempty"`
	HealthURL        string                 `json:"health_url,omitempty"`
	SlotsURL         string                 `json:"slots_url,omitempty"`
	MetricsURL       string                 `json:"metrics_url,omitempty"`
	SlotsAvailable   bool                   `json:"slots_available"`
	MetricsAvailable bool                   `json:"metrics_available"`
	SlotsReason      string                 `json:"slots_reason,omitempty"`
	MetricsReason    string                 `json:"metrics_reason,omitempty"`
	Slots            *EngineSlotsSnapshot   `json:"slots,omitempty"`
	Metrics          *EngineMetricsSnapshot `json:"metrics,omitempty"`
}

// EngineSlotsSnapshot is sanitized llama-server /slots state.
type EngineSlotsSnapshot struct {
	TotalSlots int                  `json:"total_slots"`
	BusySlots  int                  `json:"busy_slots"`
	IdleSlots  int                  `json:"idle_slots"`
	Slots      []EngineSlotSnapshot `json:"slots"`
}

// EngineSlotSnapshot keeps occupancy counters and drops prompt text.
type EngineSlotSnapshot struct {
	ID               int      `json:"id"`
	IsProcessing     bool     `json:"is_processing"`
	NCtx             *int     `json:"n_ctx,omitempty"`
	NPast            *int     `json:"n_past,omitempty"`
	NDecoded         *int     `json:"n_decoded,omitempty"`
	TTokenGeneration *float64 `json:"t_token_generation,omitempty"`
}

// EngineMetricsSnapshot holds named llama.cpp Prometheus series.
// Pointer fields are nil when that series was absent.
type EngineMetricsSnapshot struct {
	RequestsProcessing          *float64 `json:"requests_processing,omitempty"`
	RequestsDeferred            *float64 `json:"requests_deferred,omitempty"`
	PromptTokensTotal           *float64 `json:"prompt_tokens_total,omitempty"`
	TokensPredictedTotal        *float64 `json:"tokens_predicted_total,omitempty"`
	PromptSecondsTotal          *float64 `json:"prompt_seconds_total,omitempty"`
	TokensPredictedSecondsTotal *float64 `json:"tokens_predicted_seconds_total,omitempty"`
	KVCacheUsageRatio           *float64 `json:"kv_cache_usage_ratio,omitempty"`
	NBusySlotsPerDecode         *float64 `json:"n_busy_slots_per_decode,omitempty"`
}

type engineTelemetryTarget struct {
	id         string
	engine     string
	pool       string
	basis      string
	baseURL    string
	healthURL  string
	slotsURL   string
	metricsURL string
	apiKey     string
	skipReason string
}

// ScrapeEngineTelemetry reads loaded engine endpoints from runtime-index.json,
// falling back to library/models/*.json, and scrapes loopback /slots and
// /metrics. It never spawns Python, never retains prompt text, and returns a
// partial snapshot when an engine does not expose those routes.
func (l *Library) ScrapeEngineTelemetry(ctx context.Context) (EngineTelemetrySnapshot, error) {
	snapshot := EngineTelemetrySnapshot{
		Schema:     EngineTelemetrySchema,
		ObservedAt: time.Now().UTC().Format(time.RFC3339Nano),
		Models:     []EngineModelTelemetry{},
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return snapshot, err
	}
	tool := l.currentTool()
	if tool == nil || strings.TrimSpace(tool.StateDirectory) == "" {
		return snapshot, nil
	}
	targets := resolveEngineTelemetryTargets(tool.StateDirectory)
	if len(targets) == 0 {
		return snapshot, nil
	}
	client := newEngineTelemetryClient()
	defer client.CloseIdleConnections()

	results := make([]EngineModelTelemetry, len(targets))
	var wg sync.WaitGroup
	sem := make(chan struct{}, 4)
	for i := range targets {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				results[i] = targetToModelTelemetry(targets[i])
				results[i].SlotsReason = "unreachable"
				results[i].MetricsReason = "unreachable"
				return
			}
			results[i] = scrapeEngineTarget(ctx, client, targets[i])
		}(i)
	}
	wg.Wait()
	sort.Slice(results, func(i, j int) bool { return results[i].ID < results[j].ID })
	snapshot.Models = results
	for i := range results {
		if results[i].SlotsAvailable || results[i].MetricsAvailable {
			snapshot.Available = true
			break
		}
	}
	return snapshot, ctx.Err()
}

func newEngineTelemetryClient() *http.Client {
	return &http.Client{
		Timeout: engineTelemetryScrapeTimeout,
		Transport: &http.Transport{
			Proxy:                 nil,
			DisableKeepAlives:     true,
			ResponseHeaderTimeout: engineTelemetryScrapeTimeout,
			DialContext:           (&net.Dialer{Timeout: engineTelemetryScrapeTimeout}).DialContext,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func resolveEngineTelemetryTargets(stateDir string) []engineTelemetryTarget {
	// A valid runtime-index is authoritative. Library files are read only when
	// that index is absent or invalid, so a stale loaded record cannot be scraped
	// after the index dropped the model.
	scan := readDiskModelRecords(stateDir)
	raw := make([]engineTelemetryTarget, 0, len(scan.records))
	seen := map[string]struct{}{}
	for _, rec := range scan.records {
		if _, ok := seen[rec.ID]; ok || strings.TrimSpace(rec.State) != "loaded" {
			continue
		}
		seen[rec.ID] = struct{}{}
		basis := EngineTelemetryBasisLibraryRecord
		if scan.fromRuntimeIndex {
			basis = EngineTelemetryBasisRuntimeIndex
		}
		raw = append(raw, buildEngineTelemetryTarget(
			rec.ID,
			rec.Engine,
			rec.Pool,
			basis,
			rec.BaseURL,
			rec.HealthURL,
			rec.SlotsURL,
			rec.MetricsURL,
			rec.APIKeyFile,
		))
	}
	if len(raw) > maxEngineTelemetryModels {
		raw = raw[:maxEngineTelemetryModels]
	}
	return raw
}

func buildEngineTelemetryTarget(id, engine, pool, basis, baseURL, healthURL, slots, metrics, keyFile string) engineTelemetryTarget {
	target := engineTelemetryTarget{
		id:     id,
		engine: engine,
		pool:   pool,
		basis:  basis,
	}
	base := strings.TrimSpace(baseURL)
	var baseHost string
	if base != "" {
		parsed, ok := parseLoopbackHTTPURL(base, true)
		if !ok {
			target.skipReason = "non_loopback"
			return target
		}
		baseHost = parsed.Host
		target.baseURL = parsed.Scheme + "://" + parsed.Host + strings.TrimSuffix(parsed.Path, "/v1")
	}
	if health := strings.TrimSpace(healthURL); health != "" {
		if !loopbackSameHost(health, baseHost) {
			target.skipReason = "host_mismatch"
			return target
		}
		target.healthURL = validatedLoopbackURL(health)
	}
	derive := engine == "llama.cpp" || engine == ""
	if engine == "" {
		target.engine = "llama.cpp"
		derive = true
	}
	slotsURL, slotsReject := resolveTelemetryEndpoint(base, baseHost, slots, "/slots", derive && slots == "")
	metricsURL, metricsReject := resolveTelemetryEndpoint(base, baseHost, metrics, "/metrics", derive && metrics == "")
	if slotsReject != "" || metricsReject != "" {
		target.skipReason = slotsReject
		if target.skipReason == "" {
			target.skipReason = metricsReject
		}
		return target
	}
	target.slotsURL = slotsURL
	target.metricsURL = metricsURL
	if target.slotsURL == "" && target.metricsURL == "" && target.skipReason == "" {
		target.skipReason = "not_exposed"
	}
	if (slots == "" && slotsURL != "") || (metrics == "" && metricsURL != "") {
		target.basis = EngineTelemetryBasisDerivedLlama
	}
	if strings.TrimSpace(keyFile) != "" {
		target.apiKey = readTelemetryAPIKey(keyFile)
	}
	return target
}

func loopbackSameHost(raw, baseHost string) bool {
	parsed, ok := parseLoopbackHTTPURL(raw, true)
	if !ok {
		return false
	}
	if baseHost == "" {
		return true
	}
	return strings.EqualFold(parsed.Host, baseHost)
}

func resolveTelemetryEndpoint(base, baseHost, explicit, derivePath string, derive bool) (string, string) {
	explicit = strings.TrimSpace(explicit)
	if explicit != "" {
		if strings.Contains(explicit, "://") {
			if !loopbackSameHost(explicit, baseHost) {
				if validatedLoopbackURL(explicit) == "" {
					return "", "non_loopback"
				}
				return "", "host_mismatch"
			}
			return validatedLoopbackURL(explicit), ""
		}
		if !strings.HasPrefix(explicit, "/") {
			explicit = "/" + explicit
		}
		resolved := loopbackEngineURL(base, explicit)
		if resolved == "" {
			return "", "non_loopback"
		}
		return resolved, ""
	}
	if !derive {
		return "", ""
	}
	resolved := loopbackEngineURL(base, derivePath)
	if resolved == "" {
		if strings.TrimSpace(base) == "" {
			return "", ""
		}
		return "", "non_loopback"
	}
	return resolved, ""
}

func loopbackEngineURL(base, path string) string {
	parsed, ok := parseLoopbackHTTPURL(base, true)
	if !ok {
		return ""
	}
	root := strings.TrimSuffix(parsed.Path, "/v1")
	if path == "" {
		return parsed.Scheme + "://" + parsed.Host + root
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	return parsed.Scheme + "://" + parsed.Host + root + path
}

func readTelemetryAPIKey(path string) string {
	if !isSafeAbsolutePath(path) {
		return ""
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxDeployAPIKeyBytes {
		return ""
	}
	raw, err := readBounded(path, maxDeployAPIKeyBytes)
	if err != nil {
		return ""
	}
	key := strings.TrimSpace(string(raw))
	if key == "" || strings.ContainsAny(key, "\r\n\x00") {
		return ""
	}
	return key
}

func scrapeEngineTarget(ctx context.Context, client *http.Client, target engineTelemetryTarget) EngineModelTelemetry {
	model := targetToModelTelemetry(target)
	if target.skipReason != "" {
		model.SlotsReason = target.skipReason
		model.MetricsReason = target.skipReason
		return model
	}
	var slotsPiece, metricsPiece telemetryPiece
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		slotsPiece = scrapeSlots(ctx, client, target)
	}()
	go func() {
		defer wg.Done()
		metricsPiece = scrapeMetrics(ctx, client, target)
	}()
	wg.Wait()
	model.SlotsAvailable = slotsPiece.available
	model.SlotsReason = slotsPiece.reason
	model.Slots = slotsPiece.slots
	model.MetricsAvailable = metricsPiece.available
	model.MetricsReason = metricsPiece.reason
	model.Metrics = metricsPiece.metrics
	return model
}

type telemetryPiece struct {
	available bool
	reason    string
	slots     *EngineSlotsSnapshot
	metrics   *EngineMetricsSnapshot
}

func scrapeSlots(ctx context.Context, client *http.Client, target engineTelemetryTarget) telemetryPiece {
	if target.slotsURL == "" {
		return telemetryPiece{reason: "not_exposed"}
	}
	body, reason := scrapeLoopback(ctx, client, target.slotsURL, target)
	if reason != "" {
		return telemetryPiece{reason: reason}
	}
	slots, ok := parseSlotsBody(body)
	if !ok {
		return telemetryPiece{reason: "parse_error"}
	}
	return telemetryPiece{available: true, slots: &slots}
}

func scrapeMetrics(ctx context.Context, client *http.Client, target engineTelemetryTarget) telemetryPiece {
	if target.metricsURL == "" {
		return telemetryPiece{reason: "not_exposed"}
	}
	body, reason := scrapeLoopback(ctx, client, target.metricsURL, target)
	if reason != "" {
		return telemetryPiece{reason: reason}
	}
	metrics, ok := parseLlamaMetrics(body)
	if !ok {
		return telemetryPiece{reason: "parse_error"}
	}
	return telemetryPiece{available: true, metrics: &metrics}
}

func scrapeLoopback(ctx context.Context, client *http.Client, rawURL string, target engineTelemetryTarget) ([]byte, string) {
	if _, ok := parseLoopbackHTTPURL(rawURL, true); !ok {
		return nil, "non_loopback"
	}
	reqCtx, cancel := context.WithTimeout(ctx, engineTelemetryScrapeTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(reqCtx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, "unreachable"
	}
	request.Header.Set("Accept", "application/json, text/plain;q=0.9")
	request.Header.Set("User-Agent", "linger-computer-daemon")
	if target.apiKey != "" {
		request.Header.Set("Authorization", "Bearer "+target.apiKey)
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, "unreachable"
	}
	defer response.Body.Close()
	switch response.StatusCode {
	case http.StatusNotFound, http.StatusNotImplemented:
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, maxEngineTelemetryBody))
		return nil, "not_supported"
	case http.StatusUnauthorized, http.StatusForbidden:
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, maxEngineTelemetryBody))
		return nil, "unauthorized"
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, maxEngineTelemetryBody))
		return nil, "http_error"
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, maxEngineTelemetryBody+1))
	if err != nil {
		return nil, "unreachable"
	}
	if len(body) > maxEngineTelemetryBody {
		return nil, "response_too_large"
	}
	return body, ""
}

func parseSlotsBody(body []byte) (EngineSlotsSnapshot, bool) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] == 'n' {
		return EngineSlotsSnapshot{}, false
	}
	if trimmed[0] == '[' {
		var slots []rawEngineSlot
		if err := json.Unmarshal(trimmed, &slots); err != nil {
			return EngineSlotsSnapshot{}, false
		}
		return slotsSnapshot(slots, nil, nil, nil), true
	}
	if trimmed[0] != '{' {
		return EngineSlotsSnapshot{}, false
	}
	var doc struct {
		TotalSlots *int            `json:"total_slots"`
		BusySlots  *int            `json:"busy_slots"`
		IdleSlots  *int            `json:"idle_slots"`
		Slots      []rawEngineSlot `json:"slots"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return EngineSlotsSnapshot{}, false
	}
	if doc.Slots == nil && doc.TotalSlots == nil {
		return EngineSlotsSnapshot{}, false
	}
	return slotsSnapshot(doc.Slots, doc.TotalSlots, doc.BusySlots, doc.IdleSlots), true
}

type rawEngineSlot struct {
	ID               any      `json:"id"`
	IsProcessing     bool     `json:"is_processing"`
	NCtx             *float64 `json:"n_ctx"`
	NPast            *float64 `json:"n_past"`
	NDecoded         *float64 `json:"n_decoded"`
	TTokenGeneration *float64 `json:"t_token_generation"`
}

func slotsSnapshot(raw []rawEngineSlot, total, busy, idle *int) EngineSlotsSnapshot {
	if len(raw) > maxEngineTelemetrySlots {
		raw = raw[:maxEngineTelemetrySlots]
	}
	slots := make([]EngineSlotSnapshot, 0, len(raw))
	computedBusy := 0
	for i, slot := range raw {
		item := EngineSlotSnapshot{
			ID:           slotID(slot.ID, i),
			IsProcessing: slot.IsProcessing,
			NCtx:         floatToIntPtr(slot.NCtx),
			NPast:        floatToIntPtr(slot.NPast),
			NDecoded:     floatToIntPtr(slot.NDecoded),
		}
		if slot.TTokenGeneration != nil && !math.IsNaN(*slot.TTokenGeneration) && !math.IsInf(*slot.TTokenGeneration, 0) {
			copied := *slot.TTokenGeneration
			item.TTokenGeneration = &copied
		}
		if item.IsProcessing {
			computedBusy++
		}
		slots = append(slots, item)
	}
	snapshot := EngineSlotsSnapshot{
		TotalSlots: len(slots),
		BusySlots:  computedBusy,
		IdleSlots:  len(slots) - computedBusy,
		Slots:      slots,
	}
	if total != nil && *total >= 0 {
		snapshot.TotalSlots = *total
	}
	if busy != nil && *busy >= 0 {
		snapshot.BusySlots = *busy
	}
	if idle != nil && *idle >= 0 {
		snapshot.IdleSlots = *idle
	}
	return snapshot
}

func parseLlamaMetrics(body []byte) (EngineMetricsSnapshot, bool) {
	text := string(body)
	if strings.TrimSpace(text) == "" {
		return EngineMetricsSnapshot{}, false
	}
	var metrics EngineMetricsSnapshot
	found := false
	for _, line := range strings.Split(text, "\n") {
		name, value, ok := parsePrometheusSample(line)
		if !ok || math.IsNaN(value) || math.IsInf(value, 0) {
			continue
		}
		if assignLlamaMetric(&metrics, name, value) {
			found = true
		}
	}
	if !found {
		return EngineMetricsSnapshot{}, false
	}
	return metrics, true
}

// Label values may contain braces, spaces, escaped quotes and backslashes.
// Match the entire sample so a label fragment cannot masquerade as a value.
const prometheusLabel = `[a-zA-Z_][a-zA-Z0-9_]*[ \t]*=[ \t]*"(?:[^"\\\n]|\\["\\n])*"`

var prometheusSample = regexp.MustCompile(
	`^([a-zA-Z_:][a-zA-Z0-9_:]*)` +
		`(?:\{[ \t]*(?:` + prometheusLabel + `(?:[ \t]*,[ \t]*` + prometheusLabel + `)*[ \t]*,?[ \t]*)?\})?` +
		`[ \t]+((?:[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)|NaN|[+-]?Inf)(?:[ \t]+([+-]?[0-9]+))?$`,
)

func parsePrometheusSample(line string) (string, float64, bool) {
	fields := prometheusSample.FindStringSubmatch(strings.TrimSpace(line))
	if fields == nil {
		return "", 0, false
	}
	if fields[3] != "" {
		if _, err := strconv.ParseInt(fields[3], 10, 64); err != nil {
			return "", 0, false
		}
	}
	value, err := strconv.ParseFloat(fields[2], 64)
	if err != nil {
		return "", 0, false
	}
	return fields[1], value, true
}

func assignLlamaMetric(metrics *EngineMetricsSnapshot, name string, value float64) bool {
	switch name {
	case "llamacpp:requests_processing":
		setFloat(&metrics.RequestsProcessing, value)
	case "llamacpp:requests_deferred":
		setFloat(&metrics.RequestsDeferred, value)
	case "llamacpp:prompt_tokens_total":
		setFloat(&metrics.PromptTokensTotal, value)
	case "llamacpp:tokens_predicted_total":
		setFloat(&metrics.TokensPredictedTotal, value)
	case "llamacpp:prompt_seconds_total":
		setFloat(&metrics.PromptSecondsTotal, value)
	case "llamacpp:tokens_predicted_seconds_total":
		setFloat(&metrics.TokensPredictedSecondsTotal, value)
	case "llamacpp:kv_cache_usage_ratio":
		setFloat(&metrics.KVCacheUsageRatio, value)
	case "llamacpp:n_busy_slots_per_decode":
		setFloat(&metrics.NBusySlotsPerDecode, value)
	default:
		return false
	}
	return true
}

func setFloat(dst **float64, value float64) {
	if *dst != nil {
		return
	}
	copied := value
	*dst = &copied
}

func targetToModelTelemetry(target engineTelemetryTarget) EngineModelTelemetry {
	return EngineModelTelemetry{
		ID:         target.id,
		Engine:     target.engine,
		Pool:       target.pool,
		Basis:      target.basis,
		BaseURL:    target.baseURL,
		HealthURL:  target.healthURL,
		SlotsURL:   target.slotsURL,
		MetricsURL: target.metricsURL,
	}
}

func engineFromPlan(raw json.RawMessage, launchRuntime string) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || string(trimmed) == "null" {
		return engineFromLaunch(launchRuntime)
	}
	if trimmed[0] == '"' {
		var name string
		if err := json.Unmarshal(trimmed, &name); err == nil {
			return normalizeEngineName(name)
		}
	}
	var doc struct {
		Build   string `json:"build"`
		Binary  string `json:"binary"`
		Runtime string `json:"runtime"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return engineFromLaunch(launchRuntime)
	}
	build := strings.ToLower(strings.TrimSpace(doc.Build))
	switch {
	case strings.HasPrefix(build, "strata-poly"):
		return "polystrata"
	case strings.HasPrefix(build, "strata"):
		return "strata"
	case strings.HasPrefix(build, "mlx") || strings.Contains(strings.ToLower(doc.Binary), "mlx"):
		return "mlx"
	}
	if strings.TrimSpace(doc.Runtime) != "" {
		return normalizeEngineName(doc.Runtime)
	}
	return engineFromLaunch(launchRuntime)
}

func engineFromLaunch(runtime string) string {
	if strings.TrimSpace(runtime) == "" {
		return "llama.cpp"
	}
	return normalizeEngineName(runtime)
}

func normalizeEngineName(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "llama.cpp", "llamacpp", "llama-cpp", "llama":
		return "llama.cpp"
	case "polystrata", "strata-poly":
		return "polystrata"
	case "strata":
		return "strata"
	case "mlx", "mlx-lm":
		return "mlx"
	default:
		return strings.TrimSpace(raw)
	}
}

func derefString(value *string) string {
	if value == nil {
		return ""
	}
	return strings.TrimSpace(*value)
}

func slotID(value any, fallback int) int {
	switch typed := value.(type) {
	case float64:
		if typed >= 0 && typed <= float64(math.MaxInt) {
			return int(typed)
		}
	case json.Number:
		if parsed, err := typed.Int64(); err == nil && parsed >= 0 {
			return int(parsed)
		}
	case string:
		if parsed, err := strconv.Atoi(strings.TrimSpace(typed)); err == nil && parsed >= 0 {
			return parsed
		}
	}
	return fallback
}

func floatToIntPtr(value *float64) *int {
	if value == nil || math.IsNaN(*value) || math.IsInf(*value, 0) || *value < 0 {
		return nil
	}
	converted := int(*value)
	return &converted
}
