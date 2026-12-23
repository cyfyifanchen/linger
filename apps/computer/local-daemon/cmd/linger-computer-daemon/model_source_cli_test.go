package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

func TestModelSourceCLICheckModelsApplyAndStatus(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/chat/completions":
			if r.Header.Get("Authorization") != "Bearer sk-cli-test" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"OK"}}]}`)
		case "/v1/models":
			_, _ = io.WriteString(w, `{"data":[{"id":"demo-model","name":"Demo","context_length":65536}]}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	t.Setenv("PATH", t.TempDir())
	stdinDoc, _ := json.Marshal(map[string]any{
		"baseUrl":  upstream.URL,
		"path":     "/v1",
		"endpoint": "/chat/completions",
		"protocol": "openai-chat",
		"apiKey":   "sk-cli-test",
		"modelId":  "demo-model",
	})

	// 1. check
	var out bytes.Buffer
	code := runModelSourceCLI(t.Context(), []string{"check", "--state-dir", stateDir, "--config-stdin", "--json"}, nil, bytes.NewReader(stdinDoc), &out)
	if code != 0 {
		t.Fatalf("check exited %d: %s", code, out.String())
	}
	var checkDoc map[string]any
	if err := json.Unmarshal(out.Bytes(), &checkDoc); err != nil || checkDoc["ok"] != true || checkDoc["model_id"] != "demo-model" {
		t.Fatalf("unexpected check output: %s", out.String())
	}

	// 2. models
	out.Reset()
	code = runModelSourceCLI(t.Context(), []string{"models", "--state-dir", stateDir, "--config-stdin", "--json"}, nil, bytes.NewReader(stdinDoc), &out)
	if code != 0 {
		t.Fatalf("models exited %d: %s", code, out.String())
	}
	var modelsDoc map[string]any
	if err := json.Unmarshal(out.Bytes(), &modelsDoc); err != nil || modelsDoc["ok"] != true {
		t.Fatalf("unexpected models output: %s", out.String())
	}

	// 3. apply --mode byok
	out.Reset()
	code = runModelSourceCLI(t.Context(), []string{"apply", "--state-dir", stateDir, "--mode", "byok", "--runtime", "pi", "--config-stdin", "--json"}, nil, bytes.NewReader(stdinDoc), &out)
	if code != 0 {
		t.Fatalf("apply exited %d: %s", code, out.String())
	}
	var applyDoc map[string]any
	if err := json.Unmarshal(out.Bytes(), &applyDoc); err != nil || applyDoc["mode"] != "byok" || applyDoc["runtime"] != "pi" || applyDoc["runtime_model"] != "localmodels-byok/demo-model" {
		t.Fatalf("unexpected apply output: %s", out.String())
	}
	if strings.Contains(out.String(), "sk-cli-test") {
		t.Fatalf("API key leaked to CLI stdout: %s", out.String())
	}

	// 4. status
	out.Reset()
	code = runModelSourceCLI(t.Context(), []string{"status", "--state-dir", stateDir, "--json"}, nil, nil, &out)
	if code != 0 {
		t.Fatalf("status exited %d: %s", code, out.String())
	}
	var statusDoc map[string]any
	if err := json.Unmarshal(out.Bytes(), &statusDoc); err != nil || statusDoc["mode"] != "byok" || statusDoc["runtime"] != "pi" {
		t.Fatalf("unexpected status output: %s", out.String())
	}

	// 5. apply --mode subscription
	out.Reset()
	code = runModelSourceCLI(t.Context(), []string{"apply", "--state-dir", stateDir, "--mode", "subscription", "--runtime", "claude", "--json"}, nil, nil, &out)
	if code != 0 {
		t.Fatalf("subscription apply exited %d: %s", code, out.String())
	}
	if !strings.Contains(out.String(), `"mode":"subscription"`) {
		t.Fatalf("unexpected subscription output: %s", out.String())
	}

	// 6. apply --mode subscription --runtime antigravity round-trips through status and ReadOverlay
	out.Reset()
	code = runModelSourceCLI(t.Context(), []string{"apply", "--state-dir", stateDir, "--mode", "subscription", "--runtime", "antigravity", "--json"}, nil, nil, &out)
	if code != 0 {
		t.Fatalf("antigravity subscription apply exited %d: %s", code, out.String())
	}
	var agyDoc map[string]any
	if err := json.Unmarshal(out.Bytes(), &agyDoc); err != nil || agyDoc["mode"] != "subscription" || agyDoc["runtime"] != "antigravity" {
		t.Fatalf("unexpected antigravity subscription output: %s", out.String())
	}
	if overlay := localmodels.ReadOverlay(stateDir); overlay == nil || overlay.Mode != "subscription" || overlay.Runtime != "antigravity" {
		t.Fatalf("ReadOverlay after antigravity apply = %+v, want subscription/antigravity", overlay)
	}
}

func TestModelSourceCLIApplyRuntimePathFlags(t *testing.T) {
	home := t.TempDir()
	stateDir := filepath.Join(home, "runtime", "localmodels", "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	writeExec := func(rel ...string) string {
		t.Helper()
		p := filepath.Join(append([]string{home}, rel...)...)
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("#!/bin/sh\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		return p
	}
	customClaude := writeExec("bin", "claude")
	customAntigravity := writeExec("bin", "agy")
	appBundledPi := writeExec("app", "computer-tools", "bin", "pi")

	var out bytes.Buffer
	code := runModelSourceCLI(t.Context(), []string{
		"apply",
		"--state-dir", stateDir,
		"--mode", "subscription",
		"--runtime", "antigravity",
		"--claude-path", customClaude,
		"--antigravity-path", customAntigravity,
		"--pi-path", appBundledPi,
		"--bundled-pi-path", appBundledPi,
		"--json",
	}, nil, nil, &out)
	if code != 0 {
		t.Fatalf("apply exited %d: %s", code, out.String())
	}
	overlay := localmodels.ReadOverlay(stateDir)
	if overlay == nil {
		t.Fatalf("expected model-source.json written, stdout=%s", out.String())
	}
	if overlay.Runtime != "antigravity" {
		t.Fatalf("overlay.Runtime = %q, want antigravity", overlay.Runtime)
	}
	if overlay.RuntimePaths["claude"] != customClaude {
		t.Fatalf("claude runtime_path = %q, want %q", overlay.RuntimePaths["claude"], customClaude)
	}
	if overlay.RuntimePaths["antigravity"] != customAntigravity {
		t.Fatalf("antigravity runtime_path = %q, want %q", overlay.RuntimePaths["antigravity"], customAntigravity)
	}
	if _, hasPi := overlay.RuntimePaths["pi"]; hasPi {
		t.Fatalf("bundled pi must be excluded from runtime_paths, got %+v", overlay.RuntimePaths)
	}
}

func TestDecodeCLIByokStdinConcurrency(t *testing.T) {
	withConcurrency, err := decodeCLIByokStdin(strings.NewReader(`{"baseUrl":"https://api.example.com","path":"/v1","endpoint":"/chat/completions","protocol":"openai-chat","modelId":"demo","concurrency":6}`))
	if err != nil {
		t.Fatalf("decodeCLIByokStdin with concurrency: %v", err)
	}
	if withConcurrency.Concurrency == nil || *withConcurrency.Concurrency != 6 {
		t.Fatalf("Concurrency = %v, want 6", withConcurrency.Concurrency)
	}

	withoutConcurrency, err := decodeCLIByokStdin(strings.NewReader(`{"baseUrl":"https://api.example.com","path":"/v1","endpoint":"/chat/completions","protocol":"openai-chat","modelId":"demo"}`))
	if err != nil {
		t.Fatalf("decodeCLIByokStdin without concurrency: %v", err)
	}
	if withoutConcurrency.Concurrency != nil {
		t.Fatalf("Concurrency = %v, want nil when omitted", *withoutConcurrency.Concurrency)
	}
}

func TestRemoteKitApplyDoesNotInstallLocalKit(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	state := t.TempDir()
	fixture, err := os.ReadFile("../../internal/localmodels/testdata/model-runtime-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	token := strings.Repeat("c", 43)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token {
			http.Error(w, token, http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/v1/runtimes":
			_, _ = io.WriteString(w, `{"schema":"localmodels.runtimes/v1","models":[`+string(fixture)+`]}`)
		case "/v1/models":
			_, _ = io.WriteString(w, `{"data":[{"id":"qwen3-4b:Q4_K_M","instance_id":"1234567890abcdef1234567890abcdef"}]}`)
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	var out bytes.Buffer
	apply := func(mode, credential string) int {
		out.Reset()
		args := []string{"apply", "--json", "--state-dir", state, "--mode", mode, "--kit-url", server.URL, "--model", "qwen3-4b:Q4_K_M"}
		result := runModelSourceCLI(t.Context(), args, nil, strings.NewReader(credential), &out)
		if strings.Contains(out.String(), token) || strings.Contains(out.String(), credential) {
			t.Fatal("credential exposed in output")
		}
		return result
	}
	if apply("byok", token) == 0 || apply("subscription", token) == 0 || apply("local", strings.Repeat("d", 43)) == 0 || localmodels.ReadOverlay(state) != nil {
		t.Fatal("invalid connection changed the saved source")
	}
	if apply("local", token) != 0 {
		t.Fatal(out.String())
	}
	source := localmodels.ReadOverlay(state)
	if source == nil || source.Mode != "local" || source.Runtime != "pi" || !localmodels.IsRemoteKitModel(source.RuntimeModel) {
		t.Fatal("unexpected saved source")
	}
	if err := ensureInferenceKit(t.Context(), computerconfig.Config{}, "", nil, state, localmodels.NewToolHandle(nil)); err != nil {
		t.Fatal(err)
	}
}
