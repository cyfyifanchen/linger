package integration_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const localPluginTestFingerprint = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const localPluginTestSecret = "sk-local-plugin-never-stored"

type localPluginComputers struct {
	recordingLocalComputers
	mu         sync.Mutex
	configured []nodeservicesinternal.PluginConfigureRequest
	pluginIDs  []string
}

func (c *localPluginComputers) ConfigureLocalComputerPlugin(
	_ context.Context,
	_ roomagent.ModelSourceTarget,
	pluginID string,
	request nodeservicesinternal.PluginConfigureRequest,
) (nodeservicesinternal.LocalComputerPlugin, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.pluginIDs = append(c.pluginIDs, pluginID)
	c.configured = append(c.configured, request)

	if pluginID != "dsh" {
		return nodeservicesinternal.LocalComputerPlugin{}, &roomagent.PluginError{
			Code:    "LOCAL_PLUGIN_NOT_FOUND",
			Message: "unknown local plugin",
		}
	}
	if request.Fingerprint == nil || *request.Fingerprint != localPluginTestFingerprint {
		return nodeservicesinternal.LocalComputerPlugin{}, &roomagent.PluginError{Code: "LOCAL_PLUGIN_INVALID_CONFIG", Message: "Fingerprint required"}
	}
	if request.Env != nil {
		if key, ok := (*request.Env)["DEEPSEEK_API_KEY"]; ok && key != localPluginTestSecret {
			return nodeservicesinternal.LocalComputerPlugin{}, &roomagent.PluginError{
				Code:    "LOCAL_PLUGIN_AUTH_FAILED",
				Message: "dsh rejected DEEPSEEK_API_KEY (401 Unauthorized)",
			}
		}
	}
	enabled := true
	if request.Enabled != nil {
		enabled = *request.Enabled
	}
	required := true
	isDefault := true
	version := "0.2.2"
	return nodeservicesinternal.LocalComputerPlugin{
		Id:          "dsh",
		Fingerprint: request.Fingerprint,
		Name:        "DeepSeek Harness",
		Source:      nodeservicesinternal.PluginSourceBuiltin,
		Enabled:     enabled,
		Installed:   true,
		Status:      "ready",
		Version:     &version,
		AllowedEnv: []nodeservicesinternal.PluginEnvKeySpec{{
			Key:      "DEEPSEEK_API_KEY",
			Label:    "DeepSeek API key",
			Secret:   true,
			Required: &required,
		}},
		ConfiguredEnvKeys: []string{"DEEPSEEK_API_KEY"},
		Models: []nodeservicesinternal.AgentModel{{
			Id:        "dsh/deepseek-flash",
			Label:     "DeepSeek Harness - DeepSeek Flash",
			IsDefault: &isDefault,
		}},
	}, nil
}

func TestLocalComputerPluginOwnerConfigurationAndAgentPlacement(t *testing.T) {
	allowParallelIntegrationTest(t)

	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(context.Background(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	seedReadyFixtureComputers(t, pool)
	management := &recordingAgentManagement{}
	computers := &localPluginComputers{}
	artifactRoot := integrationArtifactRoot(t)
	application, err := newIntegrationApp(context.Background(), config.ForTest(func(c *config.Config) {
		c.DatabaseURL = databaseURL
		c.SessionTTL = time.Hour
		c.CookieName = "teamhub_session"
		c.TeamHubInternalToken = teamHubInternalToken
		c.NodeServicesInternalToken = nodeServicesInternalToken
		c.AgentRunTokenSecret = agentRunTokenSecret
		c.RoomDocument.RuntimeURL = "http://document-runtime.test"
		c.ArtifactStorageRoot = artifactRoot
	}), withAgentManagement(management), withLocalComputers(computers))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(application.Close)
	server := httptest.NewServer(application.Handler())
	registerIntegrationServerCleanup(t, server)
	env := &testEnv{t: t, databaseURL: databaseURL, pool: pool, server: server, artifactRoot: artifactRoot}
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)

	fingerprint := localPluginTestFingerprint
	plugin, err := (&localPluginComputers{}).ConfigureLocalComputerPlugin(t.Context(), roomagent.ModelSourceTarget{}, "dsh", nodeservicesinternal.PluginConfigureRequest{Fingerprint: &fingerprint})
	if err != nil {
		t.Fatal(err)
	}
	diagnostics := []map[string]any{
		{"type": "codex", "status": "ready", "protocol": "app-server", "checked_at": time.Now().UTC()},
		{"type": "acp", "status": "ready", "protocol": "acp", "checked_at": time.Now().UTC(), "models": plugin.Models},
	}
	status, body := agentRuntimeStateRequest(t, server.Config.Handler, http.MethodPost, "/v0/agent-runtime/local-computers/touch", teamHubInternalToken, map[string]any{
		"computer_id": fixtureComputerID, "status": "online", "seen_at": time.Now().UTC(), "runtimes": []string{"codex", "acp"},
		"runtime_diagnostics": diagnostics, "plugin_inventory": map[string]any{"plugins": []nodeservicesinternal.LocalComputerPlugin{plugin}, "allow_unverified": false},
	})
	if status != http.StatusOK {
		t.Fatalf("record Computer plugin inventory: %d %s", status, body)
	}
	// 1. Inventory lists projected local plugins and namespaced ACP models.
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/local-computers", nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET local-computers: %d %s", status, body)
	}
	var page httpapi.LocalComputerPage
	decode(t, body, &page)
	var found *httpapi.LocalComputer
	for i := range page.Items {
		if page.Items[i].ComputerId == fixtureComputerID {
			found = &page.Items[i]
			break
		}
	}
	if found == nil || found.LocalPlugins == nil || len(*found.LocalPlugins) != 1 || (*found.LocalPlugins)[0].Id != "dsh" || (*found.LocalPlugins)[0].Fingerprint == nil || *(*found.LocalPlugins)[0].Fingerprint != localPluginTestFingerprint {
		t.Fatalf("expected projected dsh plugin in LocalComputerPage, got %+v", found)
	}

	endpoint := "/v0/tenants/" + acmeTenant + "/local-computers/" + fixtureComputerID + "/local-plugins/dsh"

	// 2. Executable fields (command/args) are strictly rejected at the HTTP boundary.
	status, _, body = env.request(alice, http.MethodPost, endpoint, map[string]any{
		"enabled": true,
		"command": "/bin/sh",
		"args":    []string{"-c", "id"},
	}, "")
	if status != http.StatusBadRequest {
		t.Fatalf("expected 400 on executable command field, got %d %s", status, body)
	}

	// 3. Non-owner Tenant member receives 403 LOCAL_PLUGIN_FORBIDDEN before touching the Computer.
	status, _, body = env.request(bob, http.MethodPost, endpoint, map[string]any{
		"enabled":     true,
		"fingerprint": localPluginTestFingerprint,
		"env":         map[string]any{"DEEPSEEK_API_KEY": localPluginTestSecret},
	}, "")
	if status != http.StatusForbidden || !containsJSONText(body, "LOCAL_PLUGIN_FORBIDDEN") {
		t.Fatalf("expected 403 LOCAL_PLUGIN_FORBIDDEN for non-owner, got %d %s", status, body)
	}

	// 4. Owner configures data-only env key; secret never echoes in response or persists in PostgreSQL.
	status, _, body = env.request(alice, http.MethodPost, endpoint, map[string]any{
		"enabled":     true,
		"fingerprint": localPluginTestFingerprint,
		"env":         map[string]any{"DEEPSEEK_API_KEY": localPluginTestSecret},
	}, "")
	if status != http.StatusOK || !containsJSONText(body, `"id":"dsh"`) || containsJSONText(body, localPluginTestSecret) {
		t.Fatalf("owner configure dsh: %d %s", status, body)
	}
	var rawDiagnostics string
	if err := pool.QueryRow(t.Context(), `SELECT jsonb_build_array(runtime_diagnostics,plugin_inventory)::text FROM local_computers WHERE computer_id = $1`, fixtureComputerID).Scan(&rawDiagnostics); err != nil {
		t.Fatal(err)
	}
	if containsJSONText([]byte(rawDiagnostics), localPluginTestSecret) {
		t.Fatal("secret API key leaked into stored Computer inventory")
	}

	// 5. Invalid credentials return structured 502 LOCAL_PLUGIN_AUTH_FAILED.
	status, _, body = env.request(alice, http.MethodPost, endpoint, map[string]any{
		"enabled":     true,
		"fingerprint": localPluginTestFingerprint,
		"env":         map[string]any{"DEEPSEEK_API_KEY": "wrong-key"},
	}, "")
	if status != http.StatusBadGateway || !containsJSONText(body, "LOCAL_PLUGIN_AUTH_FAILED") {
		t.Fatalf("expected 502 LOCAL_PLUGIN_AUTH_FAILED, got %d %s", status, body)
	}

	// 6. Agent registration accepts local_runtime_type = "acp" and model = "dsh/deepseek-flash".
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":         "DeepSeek Reviewer",
		"instructions": "Review code carefully.",
		"runtime": map[string]any{
			"model": "dsh/deepseek-flash",
			"placement": map[string]any{
				"type":               "local",
				"computer_id":        fixtureComputerID,
				"runtime_type":       "acp",
				"workspace_grant_id": "grant_files",
			},
		},
	}, "create-acp-agent")
	if status != http.StatusCreated || !containsJSONText(body, `"runtime_type":"acp"`) || !containsJSONText(body, `"model":"dsh/deepseek-flash"`) {
		t.Fatalf("create ACP agent: %d %s", status, body)
	}

	// 7. Offline Computer refuses local plugin configuration with 503 LOCAL_COMPUTER_OFFLINE.
	if _, err := pool.Exec(t.Context(), `UPDATE local_computers SET status = 'offline' WHERE computer_id = $1`, fixtureComputerID); err != nil {
		t.Fatal(err)
	}
	status, _, body = env.request(alice, http.MethodPost, endpoint, map[string]any{"enabled": false}, "")
	if status != http.StatusServiceUnavailable || !containsJSONText(body, "LOCAL_COMPUTER_OFFLINE") {
		t.Fatalf("expected 503 LOCAL_COMPUTER_OFFLINE for offline computer, got %d %s", status, body)
	}
}
