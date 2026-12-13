package native

import (
	"slices"
	"strings"
)

// acpShape captures the launch-baked configuration of a running ACP child
// process. Only a process with a non-nil shape is eligible for residency.
type acpShape struct {
	dialectID   string
	execPath    string
	args        string
	cwd         string
	env         string
	auth        string
	skills      string
	agentID     string
	hookDir     string
	runtimeHome string
	mcp         string
	mcpEligible bool
}

// acpShapeEnv drops temporary-directory variables because reused turns inherit
// the spawning turn's retained process temp directory.
func acpShapeEnv(env []string) []string {
	out := make([]string, 0, len(env))
	for _, entry := range env {
		name, _, _ := strings.Cut(entry, "=")
		switch strings.ToUpper(name) {
		case "TMPDIR", "TMP", "TEMP":
			continue
		}
		out = append(out, entry)
	}
	return out
}

func acpShapeFor(
	dialectID, program string,
	args []string,
	profile Profile,
	spec RunSpec,
	authFingerprint, hookDir, cleanHome, mcpShape string,
	mcpEligible bool,
) *acpShape {
	return &acpShape{
		dialectID:   dialectID,
		execPath:    program,
		args:        strings.Join(args, "\x00"),
		cwd:         spec.Dir,
		env:         strings.Join(acpShapeEnv(childEnvironment(profile.Env)), "\x00"),
		auth:        authFingerprint,
		skills:      profile.ResidentSkillDigest,
		agentID:     profile.AgentID,
		hookDir:     hookDir,
		runtimeHome: cleanHome,
		mcp:         mcpShape,
		mcpEligible: mcpEligible,
	}
}

// differsBase names the launch-baked fields that prevent a parked process from
// serving want, in deterministic reporting order.
func (s *acpShape) differsBase(want *acpShape) []string {
	var fields []string
	add := func(differs bool, name string) {
		if differs {
			fields = append(fields, name)
		}
	}
	add(s.dialectID != want.dialectID || s.execPath != want.execPath, "exec_path")
	add(s.cwd != want.cwd, "cwd")
	add(s.env != want.env, "env")
	add(s.auth != want.auth, "auth")
	add(s.skills != want.skills, "skills")
	add(s.agentID != want.agentID, "agent_id")
	add(s.hookDir != want.hookDir, "hook_dir")
	add(s.runtimeHome != want.runtimeHome, "runtime_home")
	if s.hookDir == want.hookDir && s.runtimeHome == want.runtimeHome && s.args != want.args {
		fields = append(fields, "args")
	}
	return fields
}

// acpMismatch builds the resident reuse predicate for an ACP dialect. An
// unbound prestart serves repeated prepares and a first Run; a post-turn
// resident serves only the same session, MCP set, and reversible model and
// thinking state.
func acpMismatch(
	residents *residentTable[*acpProcess],
	defaultModelSentinel string,
	want *acpShape,
	spec RunSpec,
) func(*acpProcess) []string {
	isDefaultModel := func(m string) bool {
		return m == "" || (defaultModelSentinel != "" && m == defaultModelSentinel)
	}
	return func(p *acpProcess) []string {
		if p.shape == nil || !p.caps.supportsResidency() {
			return []string{"shape"}
		}
		fields := p.shape.differsBase(want)
		if residents != nil && p.res.hasEpoch && p.res.epoch != residents.currentEpoch() && !slices.Contains(fields, "auth") {
			fields = append(fields, "auth")
		}
		p.mu.Lock()
		sessionID := p.sessionID
		defaultModel := p.defaultModel
		defaultEffort := p.defaultEffort
		explicitModelSet := p.explicitModelSet
		explicitEffortSet := p.explicitEffortSet
		p.mu.Unlock()

		if p.res.isPrestart() {
			return fields
		}
		if spec.ResumeID == "" || spec.ResumeID != sessionID {
			fields = append(fields, "session")
		}
		if spec.providerPrepare() {
			return fields
		}
		if !want.mcpEligible || !p.shape.mcpEligible || p.shape.mcp != want.mcp {
			fields = append(fields, "mcp")
		}
		if isDefaultModel(spec.Model) && explicitModelSet && defaultModel == "" {
			fields = append(fields, "model")
		}
		effectiveModel := spec.Model
		if isDefaultModel(effectiveModel) {
			effectiveModel = defaultModel
		}
		// Switching models preserves any explicit thought_level override on the
		// server, so clearing Effort can only revert in place when returning to
		// the session's initial model whose default effort was observed.
		if spec.Effort == "" && explicitEffortSet && (defaultEffort == "" || defaultModel == "" || effectiveModel != defaultModel) {
			fields = append(fields, "thinking")
		}
		return fields
	}
}
