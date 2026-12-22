package localmodels

import (
	"log/slog"
	"path/filepath"
	"strings"
	"time"
)

type engineRejection struct {
	Failures   int       `json:"failures"`
	RetryAfter time.Time `json:"retry_after"`
	Suppressed bool      `json:"suppressed"`
}

type engineRejections map[string]engineRejection

func (l *Library) engineUpgradeBlocked(target engineTarget) bool {
	l.engines.policyMu.Lock()
	defer l.engines.policyMu.Unlock()
	path := filepath.Join(l.currentTool().StateDirectory, "engine-upgrade-rejected.json")
	versions := readEngineState[engineRejections](path)[target.modelID]
	entry := versions[target.version]
	return entry.Suppressed || l.now().Before(entry.RetryAfter)
}

type engineOutcome int

const (
	engineSucceeded engineOutcome = iota
	engineTransientFailure
	engineRejected
)

// A new target starts with its own retry budget. A manual success can clear
// a permanent rejection, even after the daemon has restarted.
func (l *Library) recordEngineOutcome(target engineTarget, outcome engineOutcome) {
	tool := l.currentTool()
	if tool == nil || tool.StateDirectory == "" || target.version == "" {
		return
	}
	l.engines.policyMu.Lock()
	defer l.engines.policyMu.Unlock()
	path := filepath.Join(tool.StateDirectory, "engine-upgrade-rejected.json")
	records := readEngineState[engineRejections](path)
	versions := records[target.modelID]
	entry, exists := versions[target.version]
	if outcome == engineSucceeded {
		if !exists {
			return
		}
		delete(versions, target.version)
		if len(versions) == 0 {
			delete(records, target.modelID)
		}
	} else {
		if entry.Suppressed {
			return
		}
		entry.Failures++
		entry.Suppressed = outcome == engineRejected || entry.Failures >= 3
		switch {
		case entry.Suppressed:
			entry.RetryAfter = time.Time{}
		case entry.Failures == 1:
			entry.RetryAfter = l.now().UTC().Add(15 * time.Minute)
		default:
			entry.RetryAfter = l.now().UTC().Add(time.Hour)
		}
		if versions == nil {
			versions = make(engineRejections)
			records[target.modelID] = versions
		}
		versions[target.version] = entry
	}
	if err := writePrivateJSON(path, records); err != nil {
		slog.Warn("local_models.engine_rejections_write_failed", "error", err)
	}
}

func deterministicEngineFailure(code string) bool {
	switch strings.ToUpper(strings.TrimSpace(code)) {
	case "ENGINE_START_FAILED", "HEALTH_CHECK_FAILED", "ENGINE_VERIFY_FAILED", "ENGINE_VERIFICATION_FAILED", "VERIFY_FAILED", "CHECKSUM_MISMATCH", "SHA256_MISMATCH":
		return true
	}
	return false
}
