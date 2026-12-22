package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	sidecarKindSpeech = "speech"
	sidecarKindTts    = "tts"

	sidecarHealthTimeout           = 500 * time.Millisecond
	sidecarStatusTimeout           = 2 * time.Second
	sidecarControlTimeout          = 5 * time.Second
	maxSidecarControlResponseBytes = 1 << 20
	maxSidecarConfigBytes          = 64 << 10
)

var (
	// errSidecarNotFound indicates no active sidecar endpoint is recorded on disk.
	errSidecarNotFound = errors.New("sidecar runtime endpoint not found")
	// errSidecarNonLoopback indicates a recorded or provided sidecar URL points
	// outside direct loopback HTTP and was rejected fail-closed.
	errSidecarNonLoopback = errors.New("sidecar URL is not a direct loopback HTTP endpoint")
)

type sidecarHTTPOutcome int

const (
	sidecarHTTPOK sidecarHTTPOutcome = iota
	// sidecarHTTPFallback signals that direct HTTP control is unavailable or
	// unsupported by this sidecar (stopped, unreachable, 404/405/501, non-JSON,
	// unauthorized, or invalid endpoint) and the caller should fall back to CLI.
	sidecarHTTPFallback
	// sidecarHTTPRefused signals an authoritative client refusal (HTTP 400 with
	// structured {"error":{"code","message"}}) from a live sidecar.
	sidecarHTTPRefused
	// sidecarHTTPContextDone signals that the caller's own context or deadline
	// ended before a response arrived.
	sidecarHTTPContextDone
)

// sidecarEndpoint holds validated loopback connection details for a live Speech
// or TTS sidecar discovered from runtime-index.json or <kind>/runtime.json.
type sidecarEndpoint struct {
	BaseURL    string
	HealthURL  string
	StatusURL  string
	APIKeyFile string
}

type sidecarHealthPayload struct {
	Status          string  `json:"status"`
	State           string  `json:"state"`
	ActiveModel     *string `json:"active_model"`
	EffectiveDevice *string `json:"effective_device"`
}

type sidecarErrorPayload struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type sidecarRuntimePayload struct {
	Running              bool                 `json:"running"`
	State                string               `json:"state"`
	CompatState          json.RawMessage      `json:"compat_state"`
	BaseURL              *string              `json:"base_url"`
	KeyFile              *string              `json:"key_file"`
	ActiveModel          *string              `json:"active_model"`
	DefaultVoice         *string              `json:"default_voice"`
	Engine               *string              `json:"engine"`
	RequestedDevice      string               `json:"requested_device"`
	EffectiveDevice      *string              `json:"effective_device"`
	FallbackReason       *string              `json:"fallback_reason"`
	FallbackDetail       json.RawMessage      `json:"fallback_detail"`
	VRAMUsedBytes        uint64               `json:"vram_used_bytes"`
	RAMUsedBytes         uint64               `json:"ram_used_bytes"`
	KeepLoadedSeconds    int64                `json:"keep_loaded_seconds"`
	IdleRemainingSeconds *int64               `json:"idle_remaining_seconds"`
	ActiveSessions       uint64               `json:"active_sessions"`
	Error                *sidecarErrorPayload `json:"error"`
}

func sidecarControlPaths(kind string) (statusPath, configPath, unloadPath, shutdownPath string, ok bool) {
	switch kind {
	case sidecarKindSpeech:
		return "/v1/speech/status", "/v1/speech/config", "/v1/speech/unload", "/v1/speech/shutdown", true
	case sidecarKindTts:
		return "/v1/tts/status", "/v1/tts/config", "/v1/tts/unload", "/v1/tts/shutdown", true
	default:
		return "", "", "", "", false
	}
}

func defaultSidecarAPIKeyPath(stateDir, kind string) string {
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" || (kind != sidecarKindSpeech && kind != sidecarKindTts) {
		return ""
	}
	return filepath.Join(filepath.Clean(trimmed), kind, "api-key")
}

func validateSidecarEndpoint(baseURL, healthURL, statusURL, keyFile, defaultKeyFile, defaultStatusPath string) (sidecarEndpoint, error) {
	baseParsed, ok := parseLoopbackHTTPURL(baseURL, true)
	if !ok {
		return sidecarEndpoint{}, errSidecarNonLoopback
	}
	normalizedBase := baseParsed.Scheme + "://" + baseParsed.Host + baseParsed.Path

	resolvedHealth := normalizedBase + "/health"
	if trimmedHealth := strings.TrimSpace(healthURL); trimmedHealth != "" {
		hp, valid := parseLoopbackHTTPURL(trimmedHealth, true)
		if !valid || !strings.EqualFold(hp.Host, baseParsed.Host) {
			return sidecarEndpoint{}, errSidecarNonLoopback
		}
		resolvedHealth = hp.Scheme + "://" + hp.Host + hp.Path
	}

	resolvedStatus := normalizedBase + defaultStatusPath
	if trimmedStatus := strings.TrimSpace(statusURL); trimmedStatus != "" {
		sp, valid := parseLoopbackHTTPURL(trimmedStatus, true)
		if !valid || !strings.EqualFold(sp.Host, baseParsed.Host) {
			return sidecarEndpoint{}, errSidecarNonLoopback
		}
		resolvedStatus = sp.Scheme + "://" + sp.Host + sp.Path
	}

	resolvedKey := strings.TrimSpace(keyFile)
	if resolvedKey != "" {
		if !isSafeAbsolutePath(resolvedKey) {
			return sidecarEndpoint{}, errors.New("sidecar api-key path is invalid")
		}
		resolvedKey = filepath.Clean(resolvedKey)
	} else if defaultKeyFile != "" && isSafeAbsolutePath(defaultKeyFile) {
		resolvedKey = filepath.Clean(defaultKeyFile)
	}

	return sidecarEndpoint{
		BaseURL:    normalizedBase,
		HealthURL:  resolvedHealth,
		StatusURL:  resolvedStatus,
		APIKeyFile: resolvedKey,
	}, nil
}

// discoverSidecarEndpoint discovers a live Speech or TTS sidecar endpoint from
// $LOCALMODELS_STATE/runtime-index.json (localmodels.runtime-index/v1) first,
// falling back seamlessly to $LOCALMODELS_STATE/<kind>/runtime.json and
// <kind>/api-key for kits <= 0.1.0.dev103. Non-loopback URLs fail closed with
// errSidecarNonLoopback.
func discoverSidecarEndpoint(stateDir, kind string) (sidecarEndpoint, error) {
	statusPath, _, _, _, validKind := sidecarControlPaths(kind)
	if !validKind || strings.TrimSpace(stateDir) == "" {
		return sidecarEndpoint{}, errSidecarNotFound
	}
	defaultKey := defaultSidecarAPIKeyPath(stateDir, kind)

	if idx, ok := readRuntimeIndex(stateDir); ok {
		var sidecar *runtimeIndexSidecar
		switch kind {
		case sidecarKindSpeech:
			sidecar = idx.speech
		case sidecarKindTts:
			sidecar = idx.tts
		}
		if sidecar != nil && (sidecar.BaseURL != "" || sidecar.HealthURL != "" || sidecar.StatusURL != "") {
			return validateSidecarEndpoint(
				sidecar.BaseURL,
				sidecar.HealthURL,
				sidecar.StatusURL,
				sidecar.APIKeyFile,
				defaultKey,
				statusPath,
			)
		}
	}

	doc, err := readVoiceRuntimeRecord(stateDir, kind)
	if err != nil || doc.offline() || strings.TrimSpace(doc.BaseURL) == "" {
		return sidecarEndpoint{}, errSidecarNotFound
	}
	return validateSidecarEndpoint(
		doc.BaseURL,
		"",
		"",
		doc.KeyFile,
		defaultKey,
		statusPath,
	)
}

type voiceRuntimeRecord struct {
	PID     int    `json:"pid"`
	Running *bool  `json:"running"`
	State   string `json:"state"`
	BaseURL string `json:"base_url"`
	KeyFile string `json:"key_file"`
}

func (r voiceRuntimeRecord) offline() bool {
	return r.Running != nil && !*r.Running || strings.TrimSpace(r.State) == "stopped"
}

// A sidecar may still be starting when it reports running=false. A
// terminal record is safe for maintenance only after its process exits.
func (r voiceRuntimeRecord) confirmedStopped() bool {
	if r.Running == nil || *r.Running || strings.TrimSpace(r.State) != "stopped" {
		return false
	}
	if r.PID == 0 {
		return true
	}
	if r.PID <= 1 {
		return false
	}
	process, known := inspectOSProcessIdentity(r.PID)
	return known && process == nil
}

func readVoiceRuntimeRecord(stateDir, kind string) (voiceRuntimeRecord, error) {
	var record voiceRuntimeRecord
	path := filepath.Join(filepath.Clean(stateDir), kind, "runtime.json")
	info, err := os.Lstat(path)
	if err != nil {
		return record, err
	}
	if !info.Mode().IsRegular() {
		return record, errors.New("invalid voice runtime record")
	}
	raw, err := readBounded(path, maxSidecarRuntimeBytes)
	if err != nil {
		return record, err
	}
	err = json.Unmarshal(raw, &record)
	return record, err
}

// The runtime may have started during the activity probe. A sidecar can
// be loading before it has an endpoint or an entry in the shared index.
func voiceRuntimePresent(stateDir string) bool {
	idx, ok := readRuntimeIndex(stateDir)
	if !ok || idx.hadParseErrors || idx.speech != nil || idx.tts != nil {
		return true
	}
	return detachedVoiceActive(stateDir)
}

func detachedVoiceActive(stateDir string) bool {
	if stateDir == "" {
		return false
	}
	for _, kind := range []string{sidecarKindSpeech, sidecarKindTts} {
		record, err := readVoiceRuntimeRecord(stateDir, kind)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil || !record.confirmedStopped() {
			return true
		}
	}
	return false
}

func readSidecarAPIKey(path string) (string, error) {
	if !isSafeAbsolutePath(path) {
		return "", errors.New("sidecar api-key path is invalid")
	}
	cleaned := filepath.Clean(strings.TrimSpace(path))
	var raw []byte
	var err error
	if runtime.GOOS != "windows" {
		raw, err = privatefs.ReadFile(cleaned, maxSpeechKeyBytes)
	} else {
		info, statErr := os.Lstat(cleaned)
		if statErr != nil {
			return "", statErr
		}
		if !info.Mode().IsRegular() {
			return "", errors.New("sidecar api-key is not a regular file")
		}
		raw, err = readBounded(cleaned, maxSpeechKeyBytes)
	}
	if err != nil {
		return "", err
	}
	token := strings.TrimSpace(string(raw))
	if token == "" {
		return "", errors.New("sidecar api-key is empty")
	}
	return token, nil
}

// sidecarHTTPClient talks directly to a local Speech or TTS sidecar's frozen
// loopback HTTP control contract with proxy bypass, redirect refusal, bounded
// timeouts, and owner-only bearer authentication.
type sidecarHTTPClient struct {
	client *http.Client
}

func newSidecarHTTPClient(base *http.Client) *sidecarHTTPClient {
	var transport http.RoundTripper
	if base != nil && base.Transport != nil {
		if tr, ok := base.Transport.(*http.Transport); ok {
			cloned := tr.Clone()
			cloned.Proxy = nil
			transport = cloned
		} else {
			transport = base.Transport
		}
	} else if def, ok := http.DefaultTransport.(*http.Transport); ok {
		cloned := def.Clone()
		cloned.Proxy = nil
		transport = cloned
	} else {
		transport = &http.Transport{Proxy: nil}
	}
	return &sidecarHTTPClient{
		client: &http.Client{
			Transport: transport,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
}

func (c *sidecarHTTPClient) doJSON(
	ctx context.Context,
	method string,
	targetURL string,
	keyFile string,
	requireAuth bool,
	payload any,
	timeout time.Duration,
) ([]byte, sidecarHTTPOutcome, sidecarErrorPayload, error) {
	if ctx.Err() != nil {
		return nil, sidecarHTTPContextDone, sidecarErrorPayload{}, ctx.Err()
	}
	validatedURL := validatedLoopbackURL(targetURL)
	if validatedURL == "" {
		return nil, sidecarHTTPFallback, sidecarErrorPayload{}, errSidecarNonLoopback
	}
	var token string
	if requireAuth {
		var keyErr error
		token, keyErr = readSidecarAPIKey(keyFile)
		if keyErr != nil {
			return nil, sidecarHTTPFallback, sidecarErrorPayload{}, keyErr
		}
	}
	var bodyReader io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return nil, sidecarHTTPFallback, sidecarErrorPayload{}, err
		}
		bodyReader = bytes.NewReader(encoded)
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, method, validatedURL, bodyReader)
	if err != nil {
		return nil, sidecarHTTPFallback, sidecarErrorPayload{}, err
	}
	req.Close = true
	req.Header.Set("Connection", "close")
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if requireAuth {
		req.Header.Set("Authorization", "Bearer "+token)
	}

	resp, err := c.client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, sidecarHTTPContextDone, sidecarErrorPayload{}, ctx.Err()
		}
		return nil, sidecarHTTPFallback, sidecarErrorPayload{}, err
	}
	defer func() { _ = resp.Body.Close() }()

	respBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, maxSidecarControlResponseBytes+1))
	if readErr != nil {
		if ctx.Err() != nil {
			return nil, sidecarHTTPContextDone, sidecarErrorPayload{}, ctx.Err()
		}
		return nil, sidecarHTTPFallback, sidecarErrorPayload{}, readErr
	}
	if len(respBytes) > maxSidecarControlResponseBytes {
		return nil, sidecarHTTPFallback, sidecarErrorPayload{}, errors.New("sidecar response exceeded size limit")
	}

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		trimmed := bytes.TrimSpace(respBytes)
		if len(trimmed) == 0 || trimmed[0] != '{' || !json.Valid(trimmed) {
			return nil, sidecarHTTPFallback, sidecarErrorPayload{}, errors.New("sidecar returned non-JSON body")
		}
		return trimmed, sidecarHTTPOK, sidecarErrorPayload{}, nil
	}

	switch resp.StatusCode {
	case http.StatusBadRequest, http.StatusConflict, http.StatusUnprocessableEntity:
		var errDoc struct {
			Error *sidecarErrorPayload `json:"error"`
		}
		if json.Unmarshal(respBytes, &errDoc) == nil && errDoc.Error != nil && strings.TrimSpace(errDoc.Error.Code) != "" {
			return nil, sidecarHTTPRefused, sidecarErrorPayload{
				Code:    strings.TrimSpace(errDoc.Error.Code),
				Message: strings.TrimSpace(errDoc.Error.Message),
			}, nil
		}
		return nil, sidecarHTTPFallback, sidecarErrorPayload{}, fmt.Errorf("sidecar HTTP %d", resp.StatusCode)
	default:
		// 401/403/404/405/501/3xx/5xx are all fallback-eligible for older kits,
		// rotated keys, or stopped/unrecognized listeners.
		return nil, sidecarHTTPFallback, sidecarErrorPayload{}, fmt.Errorf("sidecar HTTP %d", resp.StatusCode)
	}
}

func (c *sidecarHTTPClient) Health(ctx context.Context, ep sidecarEndpoint) (sidecarHealthPayload, sidecarHTTPOutcome, error) {
	var baseHost string
	if ep.BaseURL != "" {
		baseParsed, ok := parseLoopbackHTTPURL(ep.BaseURL, true)
		if !ok {
			return sidecarHealthPayload{}, sidecarHTTPFallback, errSidecarNonLoopback
		}
		baseHost = baseParsed.Host
	}
	healthURL := ep.HealthURL
	if healthURL == "" {
		if base := validatedLoopbackURL(ep.BaseURL); base != "" {
			healthURL = base + "/health"
		}
	} else if baseHost != "" {
		hp, ok := parseLoopbackHTTPURL(healthURL, true)
		if !ok || !strings.EqualFold(hp.Host, baseHost) {
			return sidecarHealthPayload{}, sidecarHTTPFallback, errSidecarNonLoopback
		}
	}
	raw, outcome, _, err := c.doJSON(ctx, http.MethodGet, healthURL, "", false, nil, sidecarHealthTimeout)
	if outcome != sidecarHTTPOK {
		return sidecarHealthPayload{}, outcome, err
	}
	var payload sidecarHealthPayload
	if unmarshalErr := json.Unmarshal(raw, &payload); unmarshalErr != nil {
		return sidecarHealthPayload{}, sidecarHTTPFallback, unmarshalErr
	}
	return payload, sidecarHTTPOK, nil
}

func (c *sidecarHTTPClient) Status(ctx context.Context, kind string, ep sidecarEndpoint) (sidecarRuntimePayload, sidecarHTTPOutcome, error) {
	statusPath, _, _, _, ok := sidecarControlPaths(kind)
	if !ok {
		return sidecarRuntimePayload{}, sidecarHTTPFallback, errors.New("unknown sidecar kind")
	}
	baseParsed, validBase := parseLoopbackHTTPURL(ep.BaseURL, true)
	if !validBase {
		return sidecarRuntimePayload{}, sidecarHTTPFallback, errSidecarNonLoopback
	}
	targetURL := ep.StatusURL
	if targetURL == "" {
		targetURL = baseParsed.Scheme + "://" + baseParsed.Host + baseParsed.Path + statusPath
	} else {
		sp, validStatus := parseLoopbackHTTPURL(targetURL, true)
		if !validStatus || !strings.EqualFold(sp.Host, baseParsed.Host) {
			return sidecarRuntimePayload{}, sidecarHTTPFallback, errSidecarNonLoopback
		}
	}
	raw, outcome, _, err := c.doJSON(ctx, http.MethodGet, targetURL, ep.APIKeyFile, true, nil, sidecarStatusTimeout)
	if outcome != sidecarHTTPOK {
		return sidecarRuntimePayload{}, outcome, err
	}
	return decodeSidecarRuntimePayload(raw)
}

func (c *sidecarHTTPClient) Configure(
	ctx context.Context,
	kind string,
	ep sidecarEndpoint,
	updates map[string]any,
) (sidecarRuntimePayload, sidecarHTTPOutcome, sidecarErrorPayload, error) {
	_, configPath, _, _, ok := sidecarControlPaths(kind)
	if !ok {
		return sidecarRuntimePayload{}, sidecarHTTPFallback, sidecarErrorPayload{}, errors.New("unknown sidecar kind")
	}
	base := validatedLoopbackURL(ep.BaseURL)
	if base == "" {
		return sidecarRuntimePayload{}, sidecarHTTPFallback, sidecarErrorPayload{}, errSidecarNonLoopback
	}
	if updates == nil {
		updates = map[string]any{}
	}
	raw, outcome, refusal, err := c.doJSON(ctx, http.MethodPost, base+configPath, ep.APIKeyFile, true, updates, sidecarControlTimeout)
	if outcome != sidecarHTTPOK {
		return sidecarRuntimePayload{}, outcome, refusal, err
	}
	rt, decOutcome, decErr := decodeSidecarRuntimePayload(raw)
	return rt, decOutcome, sidecarErrorPayload{}, decErr
}

func (c *sidecarHTTPClient) Unload(
	ctx context.Context,
	kind string,
	ep sidecarEndpoint,
) (sidecarRuntimePayload, sidecarHTTPOutcome, sidecarErrorPayload, error) {
	_, _, unloadPath, _, ok := sidecarControlPaths(kind)
	if !ok {
		return sidecarRuntimePayload{}, sidecarHTTPFallback, sidecarErrorPayload{}, errors.New("unknown sidecar kind")
	}
	base := validatedLoopbackURL(ep.BaseURL)
	if base == "" {
		return sidecarRuntimePayload{}, sidecarHTTPFallback, sidecarErrorPayload{}, errSidecarNonLoopback
	}
	raw, outcome, refusal, err := c.doJSON(ctx, http.MethodPost, base+unloadPath, ep.APIKeyFile, true, map[string]any{}, sidecarControlTimeout)
	if outcome != sidecarHTTPOK {
		return sidecarRuntimePayload{}, outcome, refusal, err
	}
	rt, decOutcome, decErr := decodeSidecarRuntimePayload(raw)
	return rt, decOutcome, sidecarErrorPayload{}, decErr
}

func (c *sidecarHTTPClient) Shutdown(
	ctx context.Context,
	kind string,
	ep sidecarEndpoint,
) (sidecarHTTPOutcome, sidecarErrorPayload, error) {
	_, _, _, shutdownPath, ok := sidecarControlPaths(kind)
	if !ok {
		return sidecarHTTPFallback, sidecarErrorPayload{}, errors.New("unknown sidecar kind")
	}
	base := validatedLoopbackURL(ep.BaseURL)
	if base == "" {
		return sidecarHTTPFallback, sidecarErrorPayload{}, errSidecarNonLoopback
	}
	raw, outcome, refusal, err := c.doJSON(ctx, http.MethodPost, base+shutdownPath, ep.APIKeyFile, true, map[string]any{}, sidecarControlTimeout)
	if outcome != sidecarHTTPOK {
		return outcome, refusal, err
	}
	var doc struct {
		OK    bool   `json:"ok"`
		State string `json:"state"`
	}
	if unmarshalErr := json.Unmarshal(raw, &doc); unmarshalErr != nil || (!doc.OK && strings.TrimSpace(doc.State) != "stopped") {
		return sidecarHTTPFallback, sidecarErrorPayload{}, errors.New("unexpected sidecar shutdown payload")
	}
	return sidecarHTTPOK, sidecarErrorPayload{}, nil
}

func resolveSidecarRuntimeState(rt *sidecarRuntimePayload) (string, bool) {
	if rt == nil {
		return "", false
	}
	rawState := strings.TrimSpace(rt.State)
	if slices.Contains(speechRuntimeStates, rawState) {
		return rawState, true
	}
	if compat := rawString(rt.CompatState); slices.Contains(speechRuntimeStates, compat) {
		return compat, true
	}
	if rawState == "" || sanitizeSafeASCIIEngine(rawState) == "" {
		return "", false
	}
	if rt.Error != nil {
		return "error", true
	}
	if !rt.Running {
		return "stopped", true
	}
	if rt.ActiveModel != nil && strings.TrimSpace(*rt.ActiveModel) != "" {
		return "loading", true
	}
	return "standby", true
}

func decodeSidecarRuntimePayload(raw []byte) (sidecarRuntimePayload, sidecarHTTPOutcome, error) {
	var rt sidecarRuntimePayload
	if err := json.Unmarshal(raw, &rt); err != nil {
		return sidecarRuntimePayload{}, sidecarHTTPFallback, err
	}
	resolved, ok := resolveSidecarRuntimeState(&rt)
	if !ok {
		return sidecarRuntimePayload{}, sidecarHTTPFallback, fmt.Errorf("unexpected sidecar runtime state %q", rt.State)
	}
	if resolved != strings.TrimSpace(rt.State) {
		slog.Warn("local_sidecar.runtime_state_mapped", "state", clip(strings.TrimSpace(rt.State), 64), "mapped_state", resolved)
		rt.State = resolved
	} else {
		rt.State = resolved
	}
	return rt, sidecarHTTPOK, nil
}

// resolveSidecarEndpoints returns ordered candidate endpoints for direct HTTP
// control: disk discovery (runtime-index.json -> <kind>/runtime.json) first,
// followed by the in-memory cached endpoint when distinct. If disk metadata
// explicitly names a non-loopback URL, resolution fails closed and returns
// errSidecarNonLoopback with no candidates.
func resolveSidecarEndpoints(stateDir, kind, cachedURL, cachedKey string) ([]sidecarEndpoint, error) {
	statusPath, _, _, _, ok := sidecarControlPaths(kind)
	if !ok {
		return nil, errSidecarNotFound
	}
	candidates := make([]sidecarEndpoint, 0, 2)
	if stateDir != "" {
		ep, err := discoverSidecarEndpoint(stateDir, kind)
		if errors.Is(err, errSidecarNonLoopback) {
			return nil, errSidecarNonLoopback
		}
		if err == nil {
			candidates = append(candidates, ep)
		}
	}
	if strings.TrimSpace(cachedURL) != "" {
		defaultKey := defaultSidecarAPIKeyPath(stateDir, kind)
		if ep, err := validateSidecarEndpoint(cachedURL, "", "", cachedKey, defaultKey, statusPath); err == nil {
			duplicate := false
			for _, existing := range candidates {
				if existing.BaseURL == ep.BaseURL && existing.APIKeyFile == ep.APIKeyFile {
					duplicate = true
					break
				}
			}
			if !duplicate {
				candidates = append(candidates, ep)
			}
		}
	}
	if len(candidates) == 0 {
		return nil, errSidecarNotFound
	}
	return candidates, nil
}

func mapSpeechRuntimeFromPayload(rt *sidecarRuntimePayload) (*wire.LocalSpeechRuntime, string, string) {
	if rt == nil {
		return nil, "", ""
	}
	state, ok := resolveSidecarRuntimeState(rt)
	if !ok {
		state = "error"
	}
	reqDev := rt.RequestedDevice
	if !slices.Contains(speechRequestedDevices, reqDev) {
		reqDev = "cpu"
	}
	keep := rt.KeepLoadedSeconds
	if keep < -1 || keep > 86400 {
		keep = 900
	}
	wireRT := &wire.LocalSpeechRuntime{
		Running:           rt.Running,
		State:             state,
		RequestedDevice:   reqDev,
		VramUsedBytes:     rt.VRAMUsedBytes,
		RamUsedBytes:      rt.RAMUsedBytes,
		KeepLoadedSeconds: keep,
		ActiveSessions:    rt.ActiveSessions,
	}
	if rt.ActiveModel != nil && ValidModelID(*rt.ActiveModel) {
		wireRT.ActiveModel = *rt.ActiveModel
	}
	if rt.Engine != nil {
		if eng := sanitizeSafeASCIIEngine(*rt.Engine); eng != "" {
			wireRT.Engine = eng
		}
	}
	if rt.EffectiveDevice != nil && slices.Contains(speechEffectiveDevices, *rt.EffectiveDevice) {
		wireRT.EffectiveDevice = *rt.EffectiveDevice
	}
	if rt.FallbackReason != nil && slices.Contains(speechFallbackReasons, *rt.FallbackReason) {
		wireRT.FallbackReason = *rt.FallbackReason
	}
	if detail := decodeSpeechFallbackDetail(rt.FallbackDetail); detail != "" {
		wireRT.FallbackDetail = detail
	}
	if rt.IdleRemainingSeconds != nil && *rt.IdleRemainingSeconds >= 0 && *rt.IdleRemainingSeconds <= 86400 {
		v := uint64(*rt.IdleRemainingSeconds)
		wireRT.IdleRemainingSeconds = &v
	}
	var baseURL, keyFile string
	if rt.BaseURL != nil && rt.KeyFile != nil {
		if validURL := validatedLoopbackURL(*rt.BaseURL); validURL != "" && isSafeAbsolutePath(*rt.KeyFile) {
			baseURL = validURL
			keyFile = filepath.Clean(strings.TrimSpace(*rt.KeyFile))
		}
	}
	return wireRT, baseURL, keyFile
}

func mapTtsRuntimeFromPayload(rt *sidecarRuntimePayload) (*wire.LocalTtsRuntime, string, string) {
	if rt == nil {
		return nil, "", ""
	}
	state, ok := resolveSidecarRuntimeState(rt)
	if !ok {
		state = "error"
	}
	reqDev := rt.RequestedDevice
	if !slices.Contains(speechRequestedDevices, reqDev) {
		reqDev = "cpu"
	}
	keep := rt.KeepLoadedSeconds
	if keep < -1 || keep > 86400 {
		keep = 600
	}
	wireRT := &wire.LocalTtsRuntime{
		Running:           rt.Running,
		State:             state,
		RequestedDevice:   reqDev,
		VramUsedBytes:     min(rt.VRAMUsedBytes, maxWireInteger),
		RamUsedBytes:      min(rt.RAMUsedBytes, maxWireInteger),
		KeepLoadedSeconds: keep,
		ActiveSessions:    min(rt.ActiveSessions, maxWireInteger),
	}
	if rt.ActiveModel != nil && ValidModelID(*rt.ActiveModel) {
		wireRT.ActiveModel = *rt.ActiveModel
	}
	if rt.DefaultVoice != nil && ValidTtsVoiceID(*rt.DefaultVoice) {
		wireRT.DefaultVoice = *rt.DefaultVoice
	}
	if rt.Engine != nil {
		if eng := sanitizeSafeASCIIEngine(*rt.Engine); eng != "" {
			wireRT.Engine = eng
		}
	}
	if rt.EffectiveDevice != nil && slices.Contains(speechEffectiveDevices, *rt.EffectiveDevice) {
		wireRT.EffectiveDevice = *rt.EffectiveDevice
	}
	if rt.FallbackReason != nil && slices.Contains(ttsFallbackReasons, *rt.FallbackReason) {
		wireRT.FallbackReason = *rt.FallbackReason
	}
	if detail := decodeSpeechFallbackDetail(rt.FallbackDetail); detail != "" {
		wireRT.FallbackDetail = detail
	}
	if rt.IdleRemainingSeconds != nil && *rt.IdleRemainingSeconds >= 0 && *rt.IdleRemainingSeconds <= 86400 {
		v := uint64(*rt.IdleRemainingSeconds)
		wireRT.IdleRemainingSeconds = &v
	}
	var baseURL, keyFile string
	if rt.BaseURL != nil && rt.KeyFile != nil {
		if validURL := validatedLoopbackURL(*rt.BaseURL); validURL != "" && isSafeAbsolutePath(*rt.KeyFile) {
			baseURL = validURL
			keyFile = filepath.Clean(strings.TrimSpace(*rt.KeyFile))
		}
	}
	return wireRT, baseURL, keyFile
}

func readSpeechDiskConfig(stateDir string) *wire.LocalSpeechConfig {
	if strings.TrimSpace(stateDir) == "" {
		return nil
	}
	path := filepath.Join(filepath.Clean(stateDir), sidecarKindSpeech, "config.json")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return nil
	}
	raw, err := readBounded(path, maxSidecarConfigBytes)
	if err != nil {
		return nil
	}
	var doc struct {
		ModelID           *string `json:"model_id"`
		UseGPU            *bool   `json:"use_gpu"`
		KeepLoadedSeconds *int64  `json:"keep_loaded_seconds"`
		Language          *string `json:"language"`
	}
	if json.Unmarshal(raw, &doc) != nil || doc.UseGPU == nil || doc.KeepLoadedSeconds == nil {
		return nil
	}
	lang := "auto"
	if doc.Language != nil && ValidSpeechLanguage(strings.TrimSpace(*doc.Language)) {
		lang = strings.TrimSpace(*doc.Language)
	}
	keep := *doc.KeepLoadedSeconds
	if keep < -1 || keep > 86400 {
		keep = 900
	}
	cfg := &wire.LocalSpeechConfig{
		UseGpu:            *doc.UseGPU,
		KeepLoadedSeconds: keep,
		Language:          lang,
	}
	if doc.ModelID != nil && ValidModelID(*doc.ModelID) {
		cfg.ModelID = *doc.ModelID
	}
	return cfg
}

func readTtsDiskConfig(stateDir string) *wire.LocalTtsConfig {
	if strings.TrimSpace(stateDir) == "" {
		return nil
	}
	path := filepath.Join(filepath.Clean(stateDir), sidecarKindTts, "config.json")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return nil
	}
	raw, err := readBounded(path, maxSidecarConfigBytes)
	if err != nil {
		return nil
	}
	var doc struct {
		ModelID           *string  `json:"model_id"`
		Voice             *string  `json:"voice"`
		Speed             *float64 `json:"speed"`
		ResponseFormat    *string  `json:"response_format"`
		UseGPU            *bool    `json:"use_gpu"`
		KeepLoadedSeconds *int64   `json:"keep_loaded_seconds"`
		Language          *string  `json:"language"`
	}
	if json.Unmarshal(raw, &doc) != nil || doc.UseGPU == nil || doc.KeepLoadedSeconds == nil {
		return nil
	}
	lang := "auto"
	if doc.Language != nil && ValidSpeechLanguage(strings.TrimSpace(*doc.Language)) {
		lang = strings.TrimSpace(*doc.Language)
	}
	keep := *doc.KeepLoadedSeconds
	if keep < -1 || keep > 86400 {
		keep = 600
	}
	speed := 1.0
	if doc.Speed != nil && *doc.Speed >= 0.5 && *doc.Speed <= 2.0 {
		speed = *doc.Speed
	}
	respFormat := "wav"
	if doc.ResponseFormat != nil && (*doc.ResponseFormat == "wav" || *doc.ResponseFormat == "pcm") {
		respFormat = *doc.ResponseFormat
	}
	cfg := &wire.LocalTtsConfig{
		Speed:             speed,
		ResponseFormat:    respFormat,
		UseGpu:            *doc.UseGPU,
		KeepLoadedSeconds: keep,
		Language:          lang,
	}
	if doc.ModelID != nil && ValidModelID(*doc.ModelID) {
		cfg.ModelID = *doc.ModelID
	}
	if doc.Voice != nil && ValidTtsVoiceID(*doc.Voice) {
		cfg.Voice = *doc.Voice
	}
	return cfg
}

func mergeSpeechConfigUpdate(existing, diskCfg *wire.LocalSpeechConfig, action *SpeechAction, rt *wire.LocalSpeechRuntime) *wire.LocalSpeechConfig {
	var cfg wire.LocalSpeechConfig
	switch {
	case diskCfg != nil:
		cfg = *diskCfg
	case existing != nil:
		cfg = *existing
	default:
		cfg = wire.LocalSpeechConfig{
			KeepLoadedSeconds: 900,
			Language:          "auto",
		}
	}
	if action != nil {
		if action.Model != "" && ValidModelID(action.Model) {
			cfg.ModelID = action.Model
		}
		if action.UseGPU != nil {
			cfg.UseGpu = *action.UseGPU
		}
		if action.KeepLoadedSeconds != nil && *action.KeepLoadedSeconds >= -1 && *action.KeepLoadedSeconds <= 86400 {
			cfg.KeepLoadedSeconds = *action.KeepLoadedSeconds
		}
		if action.Language != "" && ValidSpeechLanguage(action.Language) {
			cfg.Language = action.Language
		}
	}
	if rt != nil && rt.KeepLoadedSeconds >= -1 && rt.KeepLoadedSeconds <= 86400 {
		cfg.KeepLoadedSeconds = rt.KeepLoadedSeconds
	}
	return &cfg
}

func mergeTtsConfigUpdate(existing, diskCfg *wire.LocalTtsConfig, action *TtsAction, rt *wire.LocalTtsRuntime) *wire.LocalTtsConfig {
	var cfg wire.LocalTtsConfig
	switch {
	case diskCfg != nil:
		cfg = *diskCfg
	case existing != nil:
		cfg = *existing
	default:
		cfg = wire.LocalTtsConfig{
			Speed:             1.0,
			ResponseFormat:    "wav",
			KeepLoadedSeconds: 600,
			Language:          "auto",
		}
	}
	if action != nil {
		if action.Model != "" && ValidModelID(action.Model) {
			cfg.ModelID = action.Model
		}
		if action.Voice != "" && ValidTtsVoiceID(action.Voice) {
			cfg.Voice = action.Voice
		}
		if action.Speed != nil && *action.Speed >= 0.5 && *action.Speed <= 2.0 {
			cfg.Speed = *action.Speed
		}
		if action.ResponseFormat == "wav" || action.ResponseFormat == "pcm" {
			cfg.ResponseFormat = action.ResponseFormat
		}
		if action.UseGPU != nil {
			cfg.UseGpu = *action.UseGPU
		}
		if action.KeepLoadedSeconds != nil && *action.KeepLoadedSeconds >= -1 && *action.KeepLoadedSeconds <= 86400 {
			cfg.KeepLoadedSeconds = *action.KeepLoadedSeconds
		}
		if action.Language != "" && ValidSpeechLanguage(action.Language) {
			cfg.Language = action.Language
		}
	}
	if rt != nil {
		if rt.DefaultVoice != "" && (action == nil || action.Voice == "") {
			cfg.Voice = rt.DefaultVoice
		}
		if rt.KeepLoadedSeconds >= -1 && rt.KeepLoadedSeconds <= 86400 {
			cfg.KeepLoadedSeconds = rt.KeepLoadedSeconds
		}
	}
	return &cfg
}

func isNonRuntimeCatalogErrorCode(code string) bool {
	switch code {
	case "DOWNLOAD_FAILED", "CHECKSUM_MISMATCH", "NETWORK_UNAVAILABLE", "DISK_INSUFFICIENT", "MODEL_FILES_MISSING":
		return true
	default:
		return false
	}
}

func applySpeechRuntimeToSnapshot(
	snap *wire.LocalSpeechSnapshot,
	rt *sidecarRuntimePayload,
	diskCfg *wire.LocalSpeechConfig,
	action *SpeechAction,
	now time.Time,
) bool {
	if snap == nil || !snap.Available || len(snap.Models) == 0 || rt == nil {
		return false
	}
	wireRT, _, _ := mapSpeechRuntimeFromPayload(rt)
	if wireRT == nil {
		return false
	}
	if wireRT.Running && wireRT.ActiveModel != "" {
		found := false
		for i := range snap.Models {
			if snap.Models[i].ID == wireRT.ActiveModel {
				if snap.Models[i].State == "absent" {
					// Model weights appeared on disk since the last catalog scan.
					return false
				}
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	if action != nil && action.Model != "" {
		found := false
		for i := range snap.Models {
			if snap.Models[i].ID == action.Model {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	var prevRuntimeErrorTarget string
	if snap.Runtime != nil && snap.Runtime.State == "error" {
		prevRuntimeErrorTarget = snap.Runtime.ActiveModel
		if prevRuntimeErrorTarget == "" && snap.Config != nil {
			prevRuntimeErrorTarget = snap.Config.ModelID
		}
	}
	snap.Runtime = wireRT
	if action != nil || diskCfg != nil {
		snap.Config = mergeSpeechConfigUpdate(snap.Config, diskCfg, action, wireRT)
	} else if snap.Config != nil && wireRT.KeepLoadedSeconds >= -1 && wireRT.KeepLoadedSeconds <= 86400 {
		snap.Config.KeepLoadedSeconds = wireRT.KeepLoadedSeconds
	}
	for i := range snap.Models {
		model := &snap.Models[i]
		if model.State == "downloading" {
			continue
		}
		active := wireRT.Running && wireRT.ActiveModel == model.ID
		if active {
			model.Active = true
			model.Download = nil
			switch wireRT.State {
			case "loading":
				model.State = "loading"
				model.Error = nil
			case "loaded":
				model.State = "loaded"
				model.Error = nil
			case "error":
				model.State = "failed"
				if model.Error == nil || !isNonRuntimeCatalogErrorCode(model.Error.Code) {
					model.Error = &wire.LocalSpeechError{
						Code:    speechRuntimeErrorCode,
						Message: "speech runtime reported an error",
					}
				}
			default:
				if model.Error == nil || !isNonRuntimeCatalogErrorCode(model.Error.Code) {
					model.State = "idle"
					model.Error = nil
				}
			}
			continue
		}
		model.Active = false
		if model.State == "loaded" || model.State == "loading" {
			model.State = "idle"
			model.Download = nil
		}
		if model.Error != nil && !isNonRuntimeCatalogErrorCode(model.Error.Code) &&
			(model.Error.Code == speechRuntimeErrorCode || (wireRT.State != "error" && model.ID == prevRuntimeErrorTarget)) {
			model.Error = nil
			if model.State == "failed" {
				model.State = "idle"
			}
		}
	}
	attachSpeechRuntimeErrorDetail(snap, rt.Error)
	snap.ObservedAt = now.UTC().Format(time.RFC3339Nano)
	return true
}

func applyTtsRuntimeToSnapshot(
	snap *wire.LocalTtsSnapshot,
	rt *sidecarRuntimePayload,
	diskCfg *wire.LocalTtsConfig,
	action *TtsAction,
	now time.Time,
) bool {
	if snap == nil || !snap.Available || len(snap.Models) == 0 || rt == nil {
		return false
	}
	wireRT, _, _ := mapTtsRuntimeFromPayload(rt)
	if wireRT == nil {
		return false
	}
	if wireRT.Running && wireRT.ActiveModel != "" {
		found := false
		for i := range snap.Models {
			if snap.Models[i].ID == wireRT.ActiveModel {
				if snap.Models[i].State == "absent" {
					// Model weights appeared on disk since the last catalog scan.
					return false
				}
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	if action != nil && action.Model != "" {
		found := false
		for i := range snap.Models {
			if snap.Models[i].ID == action.Model {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	var prevRuntimeErrorTarget string
	if snap.Runtime != nil && snap.Runtime.State == "error" {
		prevRuntimeErrorTarget = snap.Runtime.ActiveModel
		if prevRuntimeErrorTarget == "" && snap.Config != nil {
			prevRuntimeErrorTarget = snap.Config.ModelID
		}
	}
	snap.Runtime = wireRT
	if action != nil || diskCfg != nil {
		snap.Config = mergeTtsConfigUpdate(snap.Config, diskCfg, action, wireRT)
	} else if snap.Config != nil {
		if wireRT.KeepLoadedSeconds >= -1 && wireRT.KeepLoadedSeconds <= 86400 {
			snap.Config.KeepLoadedSeconds = wireRT.KeepLoadedSeconds
		}
		if wireRT.DefaultVoice != "" {
			snap.Config.Voice = wireRT.DefaultVoice
		}
	}
	for i := range snap.Models {
		model := &snap.Models[i]
		if model.State == "downloading" {
			continue
		}
		active := wireRT.Running && wireRT.ActiveModel == model.ID
		if active {
			model.Active = true
			model.Download = nil
			switch wireRT.State {
			case "loading":
				model.State = "loading"
				model.Error = nil
			case "loaded":
				model.State = "loaded"
				model.Error = nil
			case "error":
				model.State = "failed"
				if model.Error == nil || !isNonRuntimeCatalogErrorCode(model.Error.Code) {
					model.Error = &wire.LocalSpeechError{
						Code:    speechRuntimeErrorCode,
						Message: "tts runtime reported an error",
					}
				}
			default:
				if model.Error == nil || !isNonRuntimeCatalogErrorCode(model.Error.Code) {
					model.State = "idle"
					model.Error = nil
				}
			}
			continue
		}
		model.Active = false
		if model.State == "loaded" || model.State == "loading" {
			model.State = "idle"
			model.Download = nil
		}
		if model.Error != nil && !isNonRuntimeCatalogErrorCode(model.Error.Code) &&
			(model.Error.Code == speechRuntimeErrorCode || (wireRT.State != "error" && model.ID == prevRuntimeErrorTarget)) {
			model.Error = nil
			if model.State == "failed" {
				model.State = "idle"
			}
		}
	}
	attachTtsRuntimeErrorDetail(snap, rt.Error)
	snap.ObservedAt = now.UTC().Format(time.RFC3339Nano)
	return true
}

func attachSpeechRuntimeErrorDetail(snap *wire.LocalSpeechSnapshot, rtErr *sidecarErrorPayload) {
	if snap.Runtime == nil || snap.Runtime.State != "error" {
		return
	}
	target := snap.Runtime.ActiveModel
	if target == "" && snap.Config != nil {
		target = snap.Config.ModelID
	}
	if target == "" {
		return
	}
	failure := wire.LocalSpeechError{
		Code:    speechRuntimeErrorCode,
		Message: "the speech runtime could not load this model",
	}
	if rtErr != nil {
		if code := clip(strings.TrimSpace(rtErr.Code), 128); code != "" {
			failure.Code = code
		}
		if message := clip(strings.TrimSpace(rtErr.Message), 4000); message != "" {
			failure.Message = message
		}
	}
	for i := range snap.Models {
		model := &snap.Models[i]
		if model.ID != target {
			continue
		}
		if model.Error == nil || model.Error.Code == speechRuntimeErrorCode {
			model.Error = &failure
		}
		return
	}
}

func attachTtsRuntimeErrorDetail(snap *wire.LocalTtsSnapshot, rtErr *sidecarErrorPayload) {
	if snap.Runtime == nil || snap.Runtime.State != "error" {
		return
	}
	target := snap.Runtime.ActiveModel
	if target == "" && snap.Config != nil {
		target = snap.Config.ModelID
	}
	if target == "" {
		return
	}
	failure := wire.LocalSpeechError{
		Code:    speechRuntimeErrorCode,
		Message: "the TTS runtime could not load this model",
	}
	if rtErr != nil {
		if code := clip(strings.TrimSpace(rtErr.Code), 128); code != "" {
			failure.Code = code
		}
		if message := clip(strings.TrimSpace(rtErr.Message), 4000); message != "" {
			failure.Message = message
		}
	}
	for i := range snap.Models {
		model := &snap.Models[i]
		if model.ID != target {
			continue
		}
		if model.Error == nil || model.Error.Code == speechRuntimeErrorCode {
			model.Error = &failure
		}
		return
	}
}

func equalUint64Ptr(a, b *uint64) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return *a == *b
}

func cloneUint64Ptr(v *uint64) *uint64 {
	if v == nil {
		return nil
	}
	copied := *v
	return &copied
}
