package plugins

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/zalando/go-keyring"
)

// Unit tests must never modify the developer's system keychain.
func TestMain(m *testing.M) {
	keyring.MockInit()
	prepareVault = func() error { return nil }
	if len(os.Args) == 2 && os.Args[1] == "blocked-vault-test" {
		time.Sleep(time.Minute)
		os.Exit(1)
	}
	if len(os.Args) == 2 && os.Args[1] == "plugin-vault-test" {
		if RunVaultHelper(os.Stdin, os.Stdout) != nil {
			os.Exit(1)
		}
		os.Exit(0)
	}
	accessVault = systemVault
	os.Exit(m.Run())
}

func TestCredentialMigrationAndRestart(t *testing.T) {
	opts := Options{StateDirectory: t.TempDir()}
	m := NewManager(opts)
	legacy := []byte(`{"schema":"linger.local-plugins/v1","plugins":{"demo":{"enabled":true,"env":{"TOKEN":"old-value"}}}}`)
	if err := os.WriteFile(m.storePath(), legacy, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := m.readStore(); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(m.storePath())
	if err != nil || bytes.Contains(data, []byte("old-value")) {
		t.Fatal("unprotected credential")
	}
	state, err := NewManager(opts).readStore()
	if err != nil || state.Plugins["demo"].Env["TOKEN"] != "old-value" {
		t.Fatal("lost migrated entry")
	}
	if err := keyring.Delete(pluginVaultName, m.keyAccount()); err != nil {
		t.Fatal(err)
	}
	if cached, err := m.readStore(); err != nil || cached.Plugins["demo"].Env["TOKEN"] != "old-value" {
		t.Fatal("warm read queried the vault")
	}
	if cold, err := NewManager(opts).readStore(); err != nil || cold.Plugins["demo"].locked == nil || cold.Plugins["demo"].enabled() {
		t.Fatal("cold start authorized inaccessible credentials")
	}
	after, _ := os.ReadFile(m.storePath())
	if !bytes.Equal(after, data) {
		t.Fatal("replaced inaccessible settings")
	}
}

func TestClearLastCredential(t *testing.T) {
	m := NewManager(Options{StateDirectory: t.TempDir()})
	if err := m.writeStore(storedState{Plugins: map[string]storedPluginEntry{"one": {Env: map[string]string{"TOKEN": "private"}}}}); err != nil {
		t.Fatal(err)
	}
	state, err := m.readStore()
	if err != nil {
		t.Fatal(err)
	}
	delete(state.Plugins, "one")
	if err := m.writeStore(state); err != nil {
		t.Fatal(err)
	}
	if _, err := keyring.Get(pluginVaultName, m.keyAccount()); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatal("key retained after last credential cleared")
	}
	if _, err := m.readStore(); err != nil {
		t.Fatal(err)
	}
}

func TestVaultTimeoutReapsHelper(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	cmd := exec.Command(os.Args[0], "blocked-vault-test")
	if _, err := runVaultProcess(ctx, cmd, "open", "unused"); err == nil || cmd.ProcessState == nil || ctx.Err() == nil {
		t.Fatal("vault timeout did not reap its process")
	}
}

func TestCredentialHelperThroughPrivatePipes(t *testing.T) {
	m := NewManager(Options{StateDirectory: t.TempDir()})
	ctx, cancel := context.WithTimeout(t.Context(), vaultTimeout)
	defer cancel()
	key, err := runVaultProcess(ctx, exec.Command(os.Args[0], "plugin-vault-test"), "create", m.keyAccount())
	if err != nil || len(key) != 32 {
		t.Fatalf("private helper failed: %v", err)
	}
}

func TestVaultParentUsesExecutable(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("Darwin process identity")
	}
	t.Setenv("PATH", "/bin")
	for _, name := range []string{"sleep", "/bin/echo"} {
		t.Run(filepath.Base(name), func(t *testing.T) {
			cmd := exec.CommandContext(t.Context(), "sleep", "30")
			cmd.Args[0] = name
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
			want, err := os.Stat(cmd.Path)
			if err != nil {
				t.Fatal(err)
			}
			got, err := vaultParent(cmd.Process.Pid)
			if err != nil || !os.SameFile(got, want) {
				t.Fatalf("expected the executable regardless of the process name: %v", err)
			}
		})
	}
}

func TestLegacySealedMigration(t *testing.T) {
	opts := Options{StateDirectory: t.TempDir()}
	m := NewManager(opts)
	key, err := m.storeCipher(true, false)
	if err != nil {
		t.Fatal(err)
	}
	plain := []byte(`{"schema":"linger.local-plugins/v1","allow_unverified":true,"plugins":{"demo":{"enabled":true,"env":{"TOKEN":"secret-value"}}}}`)
	raw, err := json.Marshal(sealedStore{Schema: legacySealedSchema, Ciphertext: key.Seal(nil, nil, plain, []byte(legacySealedSchema))})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(m.storePath(), raw, 0600); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		state, err := NewManager(opts).readStore()
		if err != nil || !state.AllowUnverified || !state.Plugins["demo"].enabled() || state.Plugins["demo"].Env["TOKEN"] != "secret-value" {
			t.Fatal("migration lost consent or credential")
		}
	}
	data, err := os.ReadFile(m.storePath())
	if err != nil || !bytes.Contains(data, []byte(sealedSchema)) || bytes.Contains(data, []byte("secret-value")) {
		t.Fatal("incorrect migrated file")
	}
}

func TestProvisionedKeyMustBePrivate(t *testing.T) {
	path := filepath.Join(t.TempDir(), "local-plugins.key")
	if err := os.WriteFile(path, []byte(base64.StdEncoding.EncodeToString(make([]byte, 32))+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if key, err := readFileKey(path); err != nil || len(key) != 32 {
		t.Fatal("private file key rejected")
	}
	if runtime.GOOS == "windows" {
		return
	}
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := readFileKey(path); err == nil {
		t.Fatal("public key file accepted")
	}
}

func lockTestVault(t *testing.T, seed *Manager) func() {
	t.Helper()
	account := seed.keyAccount()
	saved, err := keyring.Get(pluginVaultName, account)
	if err != nil {
		t.Fatal(err)
	}
	if err := keyring.Delete(pluginVaultName, account); err != nil {
		t.Fatal(err)
	}
	return func() {
		if err := keyring.Set(pluginVaultName, account, saved); err != nil {
			t.Fatal(err)
		}
	}
}

func TestLockedCredentialDoesNotSuspendOtherSkills(t *testing.T) {
	opts := Options{StateDirectory: t.TempDir(), PluginsDirectory: t.TempDir()}
	seed := NewManager(opts)
	state := storedState{AllowUnverified: true, Plugins: map[string]storedPluginEntry{}}
	for _, id := range []string{"notes", "sync", "tasks"} {
		pkg := filepath.Join(opts.PluginsDirectory, id)
		dir := filepath.Join(pkg, "skills", id)
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(pkg, "manifest.json"), []byte(`{"id":"`+id+`","name":"Test","allowed_env":[{"key":"TOKEN","label":"Token","secret":true}]}`), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte("---\nname: "+id+"\ndescription: A test\n---\nTest."), 0600); err != nil {
			t.Fatal(err)
		}
		entry := storedPluginEntry{Fingerprint: consent(t, seed, id), Enabled: boolPtrForTest(true)}
		if id != "notes" {
			entry.Env = map[string]string{"TOKEN": "private-value"}
			entry.OAuth = map[string]oauthGrant{"example": {ID: "sample", Refresh: "private-refresh"}}
		}
		state.Plugins[id] = entry
	}
	if err := seed.writeStore(state); err != nil {
		t.Fatal(err)
	}
	unlock := lockTestVault(t, seed)
	cold := NewManager(opts)
	defer cold.Close()
	check := func() {
		t.Helper()
		snap := cold.Discover(t.Context(), nil)
		if snap.PluginInventory == nil || !snap.AllowUnverified || len(snap.Plugins) != 3 || len(snap.Plugins[0].Skills) != 1 || !snap.Plugins[0].Enabled {
			t.Fatal("wrong grant projection while locked")
		}
		for _, diag := range snap.Plugins[1:] {
			if diag.Enabled || diag.Status != "error" || len(diag.Skills) > 0 {
				t.Fatal("locked skill exposed")
			}
		}
	}
	check()
	sync := ConfigureInput{PluginID: "sync", Fingerprint: state.Plugins["sync"].Fingerprint, Enabled: boolPtrForTest(true)}
	if _, err := cold.Configure(t.Context(), sync); err == nil {
		t.Fatal("overwrote locked credentials")
	}
	notes := ConfigureInput{PluginID: "notes", Fingerprint: state.Plugins["notes"].Fingerprint, Enabled: boolPtrForTest(false)}
	if _, err := cold.Configure(t.Context(), notes); err != nil {
		t.Fatal(err)
	}
	notes.Enabled = boolPtrForTest(true)
	if _, err := cold.Configure(t.Context(), notes); err != nil {
		t.Fatal(err)
	}
	unlock()
	check() // No background vault retry until the owner asks.
	if diag, err := cold.Configure(t.Context(), sync); err != nil || !diag.Enabled || len(diag.Skills) != 1 {
		t.Fatalf("owner retry did not recover: %v", err)
	}
	if sibling := cold.MonitorSnapshot(t.Context()).Plugins[2]; !sibling.Enabled || sibling.Status != "ready" || len(sibling.Skills) != 1 {
		t.Fatal("sibling still locked after vault recovery")
	}
	next := NewManager(opts)
	defer next.Close()
	restored, err := next.readStore()
	if err != nil || restored.Plugins["sync"].Env["TOKEN"] != "private-value" || restored.Plugins["sync"].OAuth["example"].Refresh != "private-refresh" {
		t.Fatal("unrelated write damaged locked credentials")
	}
}

func TestSealedCredentialsBoundToPackageAndPlugin(t *testing.T) {
	m := NewManager(Options{StateDirectory: t.TempDir()})
	state := storedState{Plugins: map[string]storedPluginEntry{
		"one": {Fingerprint: "a", Enabled: boolPtrForTest(true), Env: map[string]string{"TOKEN": "one"}},
		"two": {Fingerprint: "b", Enabled: boolPtrForTest(true), Env: map[string]string{"TOKEN": "two"}},
	}}
	if err := m.writeStore(state); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(m.storePath())
	if err != nil {
		t.Fatal(err)
	}
	var disk sealedStore
	if err := json.Unmarshal(data, &disk); err != nil {
		t.Fatal(err)
	}
	moved := disk.Plugins["one"]
	disk.Plugins["copy"] = moved
	moved.Fingerprint = "b"
	disk.Plugins["one"] = moved
	tampered, err := json.Marshal(disk)
	if err != nil {
		t.Fatal(err)
	}
	got, err := m.decodeStore(tampered)
	if err != nil || got.Plugins["one"].enabled() || got.Plugins["copy"].enabled() || got.Plugins["two"].Env["TOKEN"] != "two" {
		t.Fatal("credential binding did not isolate mismatched grants")
	}
}

func TestFileKeyStoreNeverFallsBackToAnotherKey(t *testing.T) {
	opts := Options{StateDirectory: t.TempDir()}
	path := filepath.Join(opts.StateDirectory, "local-plugins.key")
	raw := []byte(base64.StdEncoding.EncodeToString(make([]byte, 32)))
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	m := NewManager(opts)
	state := storedState{Plugins: map[string]storedPluginEntry{"demo": {Enabled: boolPtrForTest(true), Env: map[string]string{"TOKEN": "test"}}}}
	if runtime.GOOS != "linux" {
		// Exercise a provisioned store even on builders without Linux.
		state.sealed, state.keyFile = true, true
	}
	if err := m.writeStore(state); err != nil {
		t.Fatal(err)
	}
	if !m.fileKey {
		t.Fatal("provisioned key not used")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	cold, err := NewManager(opts).readStore()
	if err != nil || cold.Plugins["demo"].locked == nil {
		t.Fatal("lost key did not suspend grant")
	}
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	next := NewManager(opts)
	restored, err := next.readStore()
	if err != nil || restored.Plugins["demo"].Env["TOKEN"] != "test" {
		t.Fatal("could not restore provisioned key")
	}
	delete(restored.Plugins, "demo")
	if err := next.writeStore(restored); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatal("removed owner-managed key file")
	}
}
