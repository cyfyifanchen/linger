package native

import (
	"encoding/json"
	"errors"
	"log/slog"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
)

// acpExternalResidents keys each external ACP 1.0 CLI process by
// `<pluginID>\x00<contextKey>`.
var acpExternalResidents = newResidentTable[*acpProcess]("acp")

func acpExternalResidentStore() residentStore { return acpExternalResidents }

func acpExternalResidentKey(profile Profile) string {
	ctxKey := strings.TrimSpace(profile.ContextKey)
	if ctxKey == "" {
		return ""
	}
	pluginID := strings.TrimSpace(profile.PluginID)
	if pluginID == "" {
		return ctxKey
	}
	return pluginID + "\x00" + ctxKey
}

// StopParkedExternalACPResidents stops any parked external ACP resident
// processes matching pluginID (or all external ACP residents when pluginID is
// empty) for reason.
func StopParkedExternalACPResidents(pluginID, reason string) error {
	id := strings.TrimSpace(pluginID)
	if id == "" {
		_, err := acpExternalResidents.invalidateAll(reason, slog.Default())
		return err
	}
	prefix := id + "\x00"
	_, err := acpExternalResidents.stopWhere(reason, func(p *acpProcess) bool {
		return p.res.key == id || strings.HasPrefix(p.res.key, prefix)
	}, slog.Default())
	return err
}

func newExternalACPRuntime(profile Profile) Runtime {
	displayName := strings.TrimSpace(profile.PluginName)
	if displayName == "" {
		displayName = "ACP"
	}
	launchArgs := slices.Clone(profile.PluginArgs)
	dialect := &acpDialect{
		ID:           "acp",
		DisplayName:  displayName,
		DefaultModel: "acp-default",
		TurnIDPrefix: "acp-turn-",
		TextIDPrefix: "acp-text-",
		CallIDPrefix: "acp-call-",
		Residents:    acpExternalResidents,
		ResidentKey:  acpExternalResidentKey,
		FormatPrompt: func(prompt string, spec RunSpec, resumed bool) string {
			if !resumed {
				return acpBuildSystemInstructionsPrompt(prompt, spec, false)
			}
			// A resumed session can remember revoked Skills and stale tool failures.
			// Include only current names, never server URLs, commands or credentials.
			index := profile.PluginSkillPrompt
			if index == "" {
				index = "<plugin_skills>No local plugin Skills are active.</plugin_skills>"
			}
			_, servers, _ := decodeMCPDocument(mcpNamespace(spec.MCPServers))
			names, _ := json.Marshal(acpServerNames(servers))
			index += "\nConfigured MCP servers for this turn: " + string(names) + ". Check the current tools before relying on earlier availability or failures."
			return acpBuildSystemInstructionsPrompt(prompt, RunSpec{SystemPrompt: index}, false)
		},
		ResolveProgram: func(p Profile) (string, error) {
			prog := strings.TrimSpace(p.Program)
			if prog == "" {
				return "", errors.New(displayName + " executable path is required")
			}
			if filepath.IsAbs(prog) {
				return prog, nil
			}
			return exec.LookPath(prog)
		},
		PrepareLaunch: func(_ RunSpec, _ Profile) ([]string, *AntigravityHookEndpoint, string, string, string, error) {
			return slices.Clone(launchArgs), nil, "", "", "", nil
		},
	}
	return newACPRuntime(profile, dialect)
}
