package localmodels

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"strings"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// libraryJobSlug maps a model ID to the exact safe filename stem used by
// localmodels (`[^A-Za-z0-9._-]+` -> `_` in library_state._file and
// library_bench._safe_filename).
func libraryJobSlug(modelID string) (string, error) {
	if !ValidModelID(modelID) {
		return "", errors.New("invalid local model id")
	}
	slug := sanitizeModelFilename(modelID)
	if slug == "" || slug == "." || slug == ".." || strings.ContainsAny(slug, `/\`) {
		return "", errors.New("invalid local model filename slug")
	}
	return slug, nil
}

// BenchmarkHistory reads the local rolling empirical benchmark history file
// (`$LOCALMODELS_STATE/library/bench-history/<model>.json`) directly in pure Go
// without spawning Python. Missing history returns an empty entries slice.
func (l *Library) BenchmarkHistory(modelID string) (wire.LocalModelBenchHistory, error) {
	slug, err := libraryJobSlug(modelID)
	if err != nil {
		return wire.LocalModelBenchHistory{}, err
	}
	empty := wire.LocalModelBenchHistory{
		ModelID: modelID,
		Entries: []wire.LocalModelBenchHistoryEntry{},
	}
	if l == nil {
		return empty, nil
	}
	tool := l.currentTool()
	if tool == nil || strings.TrimSpace(tool.StateDirectory) == "" {
		return empty, nil
	}
	maxBytes := int64(defaultBenchMaxHistoryBytes)
	if l.bench != nil && l.bench.cfg.MaxHistoryBytes > 0 {
		maxBytes = l.bench.cfg.MaxHistoryBytes
	}
	historyPath := filepath.Join(filepath.Clean(tool.StateDirectory), "library", "bench-history", slug+".json")
	return readBenchHistoryFile(historyPath, modelID, maxBytes)
}

func readBenchHistoryFile(path, modelID string, maxBytes int64) (wire.LocalModelBenchHistory, error) {
	empty := wire.LocalModelBenchHistory{
		ModelID: modelID,
		Entries: []wire.LocalModelBenchHistoryEntry{},
	}
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return empty, nil
		}
		return wire.LocalModelBenchHistory{}, fmt.Errorf("stat bench history: %w", err)
	}
	if !info.Mode().IsRegular() {
		return wire.LocalModelBenchHistory{}, errors.New("bench history path is not a regular file")
	}
	if info.Size() > maxBytes {
		return wire.LocalModelBenchHistory{}, errors.New("bench history file exceeds size limit")
	}
	raw, err := readBounded(path, maxBytes+1)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return empty, nil
		}
		return wire.LocalModelBenchHistory{}, fmt.Errorf("read bench history: %w", err)
	}
	if int64(len(raw)) > maxBytes {
		return wire.LocalModelBenchHistory{}, errors.New("bench history file exceeds size limit")
	}

	var doc struct {
		Schema    string `json:"schema"`
		Model     string `json:"model"`
		UpdatedAt string `json:"updated_at"`
		Entries   []struct {
			PrefillTokS           *float64 `json:"prefill_tok_s"`
			DecodeTokS            *float64 `json:"decode_tok_s"`
			TtftMs                *float64 `json:"ttft_ms"`
			TtfoMs                *float64 `json:"ttfo_ms"`
			ContextTokens         *int64   `json:"context_tokens"`
			DeployedContextTokens int64    `json:"deployed_context_tokens"`
			Engine                string   `json:"engine"`
			EngineVersion         string   `json:"engine_version"`
			Timestamp             string   `json:"timestamp"`
			Validity              string   `json:"validity"`
			Confidence            string   `json:"confidence"`
		} `json:"entries"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return wire.LocalModelBenchHistory{}, fmt.Errorf("decode bench history: %w", err)
	}
	if doc.Schema != benchHistorySchema {
		return wire.LocalModelBenchHistory{}, fmt.Errorf("unexpected bench history schema %q", doc.Schema)
	}

	entries := make([]wire.LocalModelBenchHistoryEntry, 0, min(len(doc.Entries), defaultBenchMaxHistoryEntries))
	for _, rawEntry := range doc.Entries {
		if rawEntry.DeployedContextTokens < 1 {
			continue
		}
		engine := clip(strings.TrimSpace(rawEntry.Engine), 64)
		engineVersion := clip(strings.TrimSpace(rawEntry.EngineVersion), 128)
		ts := clip(strings.TrimSpace(rawEntry.Timestamp), 64)
		if engine == "" || engineVersion == "" || ts == "" {
			continue
		}
		validity := strings.TrimSpace(rawEntry.Validity)
		if validity != "valid" && validity != "degraded" && validity != "invalid" {
			continue
		}
		confidence := strings.TrimSpace(rawEntry.Confidence)
		if confidence != "high" && confidence != "medium" && confidence != "low" {
			continue
		}
		var ctxTokens *uint64
		if rawEntry.ContextTokens != nil && *rawEntry.ContextTokens >= 0 {
			v := uint64(*rawEntry.ContextTokens)
			ctxTokens = &v
		}
		entries = append(entries, wire.LocalModelBenchHistoryEntry{
			PrefillTokS:           sanitizeNonNegativeFloat(rawEntry.PrefillTokS),
			DecodeTokS:            sanitizeNonNegativeFloat(rawEntry.DecodeTokS),
			TtftMs:                sanitizeNonNegativeFloat(rawEntry.TtftMs),
			TtfoMs:                sanitizeNonNegativeFloat(rawEntry.TtfoMs),
			ContextTokens:         ctxTokens,
			DeployedContextTokens: uint64(rawEntry.DeployedContextTokens),
			Engine:                engine,
			EngineVersion:         engineVersion,
			Timestamp:             ts,
			Validity:              validity,
			Confidence:            confidence,
		})
	}
	if len(entries) > defaultBenchMaxHistoryEntries {
		entries = entries[len(entries)-defaultBenchMaxHistoryEntries:]
	}
	return wire.LocalModelBenchHistory{
		ModelID:   modelID,
		UpdatedAt: clip(strings.TrimSpace(doc.UpdatedAt), 64),
		Entries:   entries,
	}, nil
}

func sanitizeNonNegativeFloat(value *float64) *float64 {
	if value == nil || math.IsNaN(*value) || math.IsInf(*value, 0) || *value < 0 {
		return nil
	}
	v := *value
	return &v
}

func writeBenchCancelFile(stateDir, modelID, runID string) {
	if strings.TrimSpace(stateDir) == "" {
		return
	}
	slug, err := libraryJobSlug(modelID)
	if err != nil {
		return
	}
	jobsDir := filepath.Join(filepath.Clean(stateDir), "library", "jobs")
	if err := os.MkdirAll(jobsDir, 0o700); err != nil {
		return
	}
	target := filepath.Join(jobsDir, slug+".cancel")
	if info, statErr := os.Lstat(target); statErr == nil && !info.Mode().IsRegular() {
		return
	}
	tmp, err := os.CreateTemp(jobsDir, slug+".cancel.*")
	if err != nil {
		return
	}
	tmpPath := tmp.Name()
	content := strings.TrimSpace(runID)
	_, writeErr := tmp.WriteString(content)
	closeErr := tmp.Close()
	if writeErr != nil || closeErr != nil {
		_ = os.Remove(tmpPath)
		return
	}
	_ = os.Chmod(tmpPath, 0o600)
	if err := os.Rename(tmpPath, target); err != nil {
		_ = os.Remove(tmpPath)
	}
}

func removeBenchCancelFile(stateDir, modelID string) {
	if strings.TrimSpace(stateDir) == "" {
		return
	}
	slug, err := libraryJobSlug(modelID)
	if err != nil {
		return
	}
	target := filepath.Join(filepath.Clean(stateDir), "library", "jobs", slug+".cancel")
	if info, statErr := os.Lstat(target); statErr == nil && info.Mode().IsRegular() {
		_ = os.Remove(target)
	}
}

// cleanupStaleBenchFiles removes a leftover kind=="bench" job lock file if and
// only if its recorded PID matches the terminated benchmark subprocess.
func cleanupStaleBenchFiles(stateDir, modelID string, pid int) {
	if strings.TrimSpace(stateDir) == "" || pid <= 0 {
		return
	}
	slug, err := libraryJobSlug(modelID)
	if err != nil {
		return
	}
	jobPath := filepath.Join(filepath.Clean(stateDir), "library", "jobs", slug+".json")
	info, err := os.Lstat(jobPath)
	if err != nil || !info.Mode().IsRegular() {
		return
	}
	var doc struct {
		Kind string `json:"kind"`
		PID  int    `json:"pid"`
	}
	if err := decodeJSONFileRetry(jobPath, maxDiskJobBytes, &doc); err != nil {
		return
	}
	if strings.TrimSpace(doc.Kind) == "bench" && doc.PID == pid {
		_ = os.Remove(jobPath)
	}
}
