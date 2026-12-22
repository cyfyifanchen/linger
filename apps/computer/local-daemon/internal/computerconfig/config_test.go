package computerconfig

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func TestLoadReadsOwnerScopedExistingComputerConfig(t *testing.T) {
	root := t.TempDir()
	if err := os.Chmod(root, 0o700); err != nil {
		t.Fatal(err)
	}
	token := testToken("computer-1", "tenant-1", "owner-1")
	tokenPath := filepath.Join(root, "token")
	authPath := filepath.Join(root, "auth.json")
	configPath := filepath.Join(root, "computer.json")
	if err := os.WriteFile(tokenPath, []byte(token), 0o600); err != nil {
		t.Fatal(err)
	}
	encoded := fmt.Sprintf(`{"max_concurrent_operations":1,"runner_id":"computer-1","display_name":"Computer","gateway":{"url":"wss://agent.example.test/v1/runner-gateway","token_file":%q},"state_directory":%q,"codex":{"auth_file":%q},"runtime_paths":{"codex":%q},"workspace_grants":[{"grant_id":"grant-1","tenant_id":"tenant-1","root_path":%q,"mode":"workspace-write","scope":"owner"}]}`, tokenPath, filepath.Join(root, "state"), authPath, filepath.Join(root, "codex"), filepath.Join(root, "workspace"))
	if err := os.WriteFile(configPath, []byte(encoded), 0o600); err != nil {
		t.Fatal(err)
	}
	config, err := Load(configPath, nil)
	if err != nil {
		t.Fatal(err)
	}
	updated, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(updated, &fields); err != nil || fields["max_concurrent_operations"] != nil {
		t.Fatalf("failed to migrate Computer config: %v", err)
	}
	if config.ComputerID != "computer-1" || config.CodexAuthFile != authPath || len(config.Owners) != 1 || config.Owners[0].OwnerActorID != "owner-1" {
		t.Fatalf("config=%+v", config)
	}
	// Account replacement loads the old configuration while setup holds this lock.
	lock, acquired, err := privatefs.AcquireLock(filepath.Join(config.StateDirectory, SetupLockName))
	if err != nil || !acquired {
		t.Fatalf("acquire setup lock: %v", err)
	}
	defer privatefs.ReleaseLock(lock)
	if err := os.WriteFile(configPath, []byte(encoded), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := MigrateSetupConfig(configPath, config.StateDirectory); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(configPath, nil); err != nil {
		t.Fatal(err)
	}
}

func TestLoadRejectsCredentialForAnotherComputer(t *testing.T) {
	root := t.TempDir()
	tokenPath := filepath.Join(root, "token")
	configPath := filepath.Join(root, "computer.json")
	_ = os.WriteFile(tokenPath, []byte(testToken("computer-other", "tenant-1", "owner-1")), 0o600)
	encoded := fmt.Sprintf(`{"runner_id":"computer-1","display_name":"Computer","gateway":{"url":"wss://agent.example.test/v1/runner-gateway","token_file":%q},"state_directory":%q,"workspace_grants":[]}`, tokenPath, root)
	_ = os.WriteFile(configPath, []byte(encoded), 0o600)
	if _, err := Load(configPath, nil); err == nil {
		t.Fatal("cross-Computer credential was accepted")
	}
}

func testToken(computerID, tenantID, ownerID string) string {
	payload := fmt.Sprintf(`{"v":1,"runner_id":%q,"tenant_owners":[{"tenant_id":%q,"owner_actor_id":%q}]}`, computerID, tenantID, ownerID)
	return "sr1." + base64.RawURLEncoding.EncodeToString([]byte(payload)) + ".signature"
}

func TestLoadRejectsPersistedTestChannelAndLogsInvalidChannelEnv(t *testing.T) {
	root := t.TempDir()
	if err := os.Chmod(root, 0o700); err != nil {
		t.Fatal(err)
	}
	tokenPath := filepath.Join(root, "token")
	if err := os.WriteFile(tokenPath, []byte(testToken("computer-1", "tenant-1", "owner-1")), 0o600); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(root, "computer.json")
	writeConfig := func(updateChannel string) {
		t.Helper()
		lm := map[string]any{
			"python":           filepath.Join(root, "python"),
			"module_directory": filepath.Join(root, "modules"),
			"state_directory":  filepath.Join(root, "lm-state"),
			"base_directory":   filepath.Join(root, "lm-base"),
		}
		if updateChannel != "" {
			lm["update_channel"] = updateChannel
		}
		doc := map[string]any{
			"runner_id":        "computer-1",
			"display_name":     "Computer",
			"gateway":          map[string]any{"url": "wss://agent.example.test/v1/runner-gateway", "token_file": tokenPath},
			"state_directory":  filepath.Join(root, "state"),
			"workspace_grants": []any{},
			"local_models":     lm,
		}
		raw, err := json.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(configPath, raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	var logBuf bytes.Buffer
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logBuf, nil)))
	t.Cleanup(func() { slog.SetDefault(prevLogger) })

	// 1. Persisted local_models.update_channel="test" must NOT enable test channel without env opt-in.
	writeConfig(localmodels.KitChannelTest)
	cfg, err := Load(configPath, map[string]string{})
	if err != nil {
		t.Fatalf("Load persisted test channel: %v", err)
	}
	if cfg.LocalModelsUpdateChannel != localmodels.KitChannelStable {
		t.Fatalf("persisted local_models.update_channel=test resolved to %q, want stable", cfg.LocalModelsUpdateChannel)
	}
	if !strings.Contains(logBuf.String(), "localmodels.kit_update.invalid_config_channel") {
		t.Fatalf("expected invalid_config_channel warning, got:\n%s", logBuf.String())
	}

	// 2. Explicit LINGER_LOCALMODELS_UPDATE_CHANNEL=test enables test channel even when computer.json is stable/test.
	cfgEnvTest, err := Load(configPath, map[string]string{
		localmodels.EnvLocalModelsUpdateChannel: localmodels.KitChannelTest,
	})
	if err != nil {
		t.Fatalf("Load with env test: %v", err)
	}
	if cfgEnvTest.LocalModelsUpdateChannel != localmodels.KitChannelTest {
		t.Fatalf("env LINGER_LOCALMODELS_UPDATE_CHANNEL=test resolved to %q, want test", cfgEnvTest.LocalModelsUpdateChannel)
	}

	// 3. Invalid LINGER_LOCALMODELS_UPDATE_CHANNEL logs warning during raw config Load while
	// RuntimeEnvironment still strips every LINGER_* variable for child runtimes.
	logBuf.Reset()
	writeConfig(localmodels.KitChannelNext)
	rawEnv := map[string]string{
		"PATH":                                  "/usr/bin",
		localmodels.EnvLocalModelsUpdateChannel: "bogus-channel",
	}
	cfgInvalid, err := Load(configPath, rawEnv)
	if err != nil {
		t.Fatalf("Load with invalid env channel: %v", err)
	}
	if cfgInvalid.LocalModelsUpdateChannel != localmodels.KitChannelStable {
		t.Fatalf("invalid env channel resolved to %q, want stable", cfgInvalid.LocalModelsUpdateChannel)
	}
	if !strings.Contains(logBuf.String(), "localmodels.kit_update.invalid_channel_env") {
		t.Fatalf("expected invalid_channel_env warning during Load, got:\n%s", logBuf.String())
	}
	childEnv := RuntimeEnvironment(rawEnv, "")
	if childEnv[localmodels.EnvLocalModelsUpdateChannel] != "" {
		t.Fatalf("RuntimeEnvironment leaked %s=%q", localmodels.EnvLocalModelsUpdateChannel, childEnv[localmodels.EnvLocalModelsUpdateChannel])
	}
}
