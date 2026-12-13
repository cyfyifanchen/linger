package native

import (
	"log/slog"
	"path/filepath"
	"strings"
)

// antigravityResidents keys each `agy acp` process by its Context key: parked,
// or held while its tree is not yet confirmed gone.
var antigravityResidents = newResidentTable[*acpProcess]("antigravity")

// antigravityResidentStore is the Antigravity resident table as the
// cross-provider stop functions see it.
func antigravityResidentStore() residentStore { return antigravityResidents }

// antigravityResidentKey returns the Context key for residency, or empty when
// the launch is non-resident.
func antigravityResidentKey(profile Profile) string {
	return strings.TrimSpace(profile.ContextKey)
}

func cleanAntigravityRuntimeHome(home string) string {
	trimmed := strings.TrimSpace(home)
	if trimmed == "" {
		return ""
	}
	return filepath.Clean(trimmed)
}

// StopParkedAntigravityResidentsForCredentials invalidates in-flight parking
// and stops every parked Antigravity resident process when Antigravity's
// authentication or installation state changes.
func StopParkedAntigravityResidentsForCredentials() error {
	_, err := antigravityResidents.invalidateAll("credentials_changed", slog.Default())
	return err
}

// StopParkedAntigravityResidentForHome stops any parked Antigravity resident
// process bound to home before its seeded credentials or settings change.
func StopParkedAntigravityResidentForHome(home string) error {
	clean := cleanAntigravityRuntimeHome(home)
	if clean == "" {
		return nil
	}
	_, err := antigravityResidents.stopWhere("credentials_changed", func(p *acpProcess) bool {
		return p.runtimeHome == clean
	}, slog.Default())
	return err
}
