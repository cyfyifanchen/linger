package plugins

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestImportedSkillSurvivesDiscoveryAndOwnerChanges(t *testing.T) {
	opts := Options{PluginsDirectory: t.TempDir(), StateDirectory: t.TempDir()}
	content := []byte("---\nname: sample\ndescription: >-\n  Two lines\n  of text.\n---\nDo something.")
	icon := `<svg><path fill="url(#gradient)"/></svg>`
	metadata, err := json.Marshal(map[string]any{
		"icon":   []byte(icon),
		"skills": []any{map[string]any{"markdown": content, "sizes": []int{len(content)}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	manifest, err := ImportManifest(bytes.NewReader(metadata))
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(opts.PluginsDirectory, "sample")
	skill := filepath.Join(dir, "skills", "sample", "SKILL.md")
	if err := os.MkdirAll(filepath.Dir(skill), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(skill, content, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), manifest, 0o600); err != nil {
		t.Fatal(err)
	}

	m := NewManager(opts)
	defer m.Close()
	installed := m.MonitorSnapshot(t.Context())
	if len(installed.Plugins) != 1 || installed.Plugins[0].Description != "Two lines of text." || installed.Plugins[0].IconSvg != icon {
		t.Fatalf("import and discovery disagree: %+v", installed.Plugins)
	}
	for _, enabled := range []bool{true, false, true} {
		if _, err := m.Configure(t.Context(), ConfigureInput{PluginID: "sample", Fingerprint: installed.Plugins[0].Fingerprint, Enabled: &enabled}); err != nil {
			t.Fatal(err)
		}
		if got := m.MonitorSnapshot(t.Context()).Plugins[0].Enabled; got != enabled {
			t.Fatalf("published enabled = %v, want %v", got, enabled)
		}
	}

	restarted := NewManager(opts)
	defer restarted.Close()
	if !restarted.MonitorSnapshot(t.Context()).Plugins[0].Enabled {
		t.Fatal("reviewed Skill was not restored")
	}
	if err := os.WriteFile(skill, append(content, '!'), 0o600); err != nil {
		t.Fatal(err)
	}
	if !restarted.MonitorSnapshot(t.Context()).Plugins[0].Enabled {
		t.Fatal("monitor unexpectedly rescanned the bundle between sweeps")
	}
	restarted.lastScan = time.Now().Add(-time.Minute)
	if restarted.MonitorSnapshot(t.Context()).Plugins[0].Enabled {
		t.Fatal("periodic integrity check did not suspend a changed Skill")
	}
}

func TestSkillAuthorizationOrigins(t *testing.T) {
	spec := Spec{ID: "calendar", Name: "Calendar", Skills: []SkillSpec{{Name: "calendar", Description: "Calendar access"}}}
	spec.Authorization = &CLIAuthorization{Origins: []string{"https://LOGIN.example.org/"}}
	normalized, err := normalizeLocalSpec(spec, nil)
	if err != nil || normalized.Authorization.Origins[0] != "https://login.example.org" {
		t.Fatalf("invalid origin normalization: %v", err)
	}
	for _, raw := range []string{"http://login.example.org", "https://login.example.org/other", "https://*.example.org", "https://localhost", "https://127.0.0.1", "https://a.local", "https://login.example.org:8080", "https://a@example.org", "https://login.example.org/"} {
		spec.Authorization = &CLIAuthorization{Origins: []string{"https://login.example.org", raw}}
		if _, err := normalizeLocalSpec(spec, nil); err == nil {
			t.Errorf("accepted %q", raw)
		}
	}
	spec.Skills = nil
	spec.Command = "test"
	spec.Authorization = &CLIAuthorization{Origins: []string{"https://login.example.org"}}
	if _, err := normalizeLocalSpec(spec, nil); err == nil {
		t.Error("accepted origins without a Skill")
	}
}

func TestMonitorSeparatesDependencyCacheFromReviewedContent(t *testing.T) {
	opts := Options{StateDirectory: t.TempDir(), PluginsDirectory: t.TempDir()}
	write := func(name, value string) {
		t.Helper()
		file := filepath.Join(opts.PluginsDirectory, "notes", name)
		if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("manifest.json", `{"id":"notes","name":"Notes","authorization":{"origins":["https://login.example.org"]},"allowed_env":[{"key":"TOKEN","label":"Key","secret":true}]}`)
	write("skills/notes/SKILL.md", "---\nname: notes\ndescription: Test notes\n---\nTest.")
	write(dependencies+"/.bin/notes", "launcher")
	module := dependencies + "/demo/dist/"
	write(module+"entry.js", "original")
	m := NewManager(opts)
	defer m.Close()
	fp := consent(t, m, "notes")
	state := storedState{Plugins: map[string]storedPluginEntry{"notes": {Fingerprint: fp, Enabled: boolPtrForTest(true), Env: map[string]string{"TOKEN": "test"}, OAuth: map[string]oauthGrant{"demo": {ID: "original"}}}}}
	if err := m.writeStore(state); err != nil {
		t.Fatal(err)
	}
	check := func(m *Manager, enabled bool) {
		t.Helper()
		m.lastScan = time.Time{}
		got := m.MonitorSnapshot(t.Context()).Plugins[0]
		if got.Enabled != enabled || (got.Fingerprint == fp) != enabled || (len(got.AuthorizationOrigins) == 1) != enabled {
			t.Fatalf("mismatched grant: %+v", got)
		}
	}
	check(m, true)
	before := m.active["notes"].spec.verifiedAt
	write(module+".cache", "transient")
	write(dependencies+"/.cache/data", "transient")
	check(m, true)
	if m.active["notes"].spec.verifiedAt != before {
		t.Fatal("warm probe repeated full dependency verification")
	}
	if diag, err := m.Configure(t.Context(), ConfigureInput{PluginID: "notes", Fingerprint: fp, Enabled: boolPtrForTest(true)}); err != nil || len(diag.AuthorizationOrigins) != 1 || len(diag.Skills) != 1 {
		t.Fatalf("owner response lost mounted Skill authorization: %v", err)
	}
	cold := NewManager(opts)
	defer cold.Close()
	check(cold, true)
	restored, err := cold.readStore()
	if err != nil || restored.Plugins["notes"].Env["TOKEN"] != "test" || restored.Plugins["notes"].OAuth["demo"].ID != "original" {
		t.Fatal("cache write lost credentials")
	}
	write(dependencies+"/.bin/notes", "changed")
	check(m, false)
	write(dependencies+"/.bin/notes", "launcher")
	check(m, true)
	write(module+"entry.js", "changed")
	if m.Discover(t.Context(), nil).Plugins[0].Enabled {
		t.Fatal("explicit discovery missed dependency change")
	}
	item := cold.active["notes"]
	item.spec.verifiedAt = time.Now().Add(-dependencyCheckInterval)
	cold.active["notes"] = item
	check(cold, false)
}
