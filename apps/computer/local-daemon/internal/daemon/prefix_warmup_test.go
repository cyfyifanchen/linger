package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestPrefixWarmupRunnerPrerequisitesAndUnsupported(t *testing.T) {
	var fetches atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/token-a/static-prefixes/v1" {
			fetches.Add(1)
			http.NotFound(w, r)
			return
		}
		http.NotFound(w, r)
	}))
	defer server.Close()

	contentURL := ""
	piInstall := lingercontext.ProviderInstallation{}
	piReady := false
	var invoked atomic.Int32

	runner := &PrefixWarmupRunner{
		ContentURL: func() string { return contentURL },
		PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
			return piInstall, piReady
		},
		ManagedMCPExtension: "/opt/tools/pi-mcp.mjs",
		HTTPClient:          server.Client(),
		RunWarmup: func(context.Context, native.Profile, string, string, string, string, native.StrataPinSpec, json.RawMessage) error {
			invoked.Add(1)
			return nil
		},
	}

	target := localmodels.PrefixWarmupTarget{
		ModelID:       "qwen3-4b",
		PiModel:       "localmodels/qwen3-4b",
		Engine:        "polystrata",
		ContextTokens: 65536,
	}

	done, err := runner.Warmup(t.Context(), target)
	if err != nil || done {
		t.Fatalf("missing ContentURL: Warmup = (%t, %v), want (false, nil)", done, err)
	}

	contentURL = server.URL + "/token-a"
	done, err = runner.Warmup(t.Context(), target)
	if err != nil || done {
		t.Fatalf("missing Pi: Warmup = (%t, %v), want (false, nil)", done, err)
	}

	piReady = true
	piInstall = lingercontext.ProviderInstallation{ExecutablePath: "/usr/local/bin/pi"}
	done, err = runner.Warmup(t.Context(), target)
	if err != nil || !done {
		t.Fatalf("404 bundle: Warmup = (%t, %v), want (true, nil)", done, err)
	}
	done, err = runner.Warmup(t.Context(), target)
	if err != nil || !done {
		t.Fatalf("second 404 bundle: Warmup = (%t, %v), want (true, nil)", done, err)
	}
	if fetches.Load() != 2 {
		t.Fatalf("404 fetch count = %d, want 2 (uncached)", fetches.Load())
	}
	if invoked.Load() != 0 {
		t.Fatalf("invoked = %d, want 0 when unsupported", invoked.Load())
	}
}

func TestPrefixWarmupRunnerRejectsInvalidV1Bundle(t *testing.T) {
	for _, tc := range []struct {
		name    string
		payload map[string]any
	}{
		{
			name: "non_positive_compact_threshold",
			payload: map[string]any{
				"version":                    1,
				"marker":                     lingercontext.StaticPrefixEndMarker,
				"compact_max_context_tokens": 0,
				"prefixes": map[string]any{
					"meta":      map[string]any{"full": "META", "compact": "META"},
					"alter_ego": map[string]any{"full": "ALTER", "compact": "ALTER"},
				},
			},
		},
		{
			name: "empty_marker",
			payload: map[string]any{
				"version":                    1,
				"marker":                     "   ",
				"compact_max_context_tokens": 128 * 1024,
				"prefixes": map[string]any{
					"meta":      map[string]any{"full": "META", "compact": "META"},
					"alter_ego": map[string]any{"full": "ALTER", "compact": "ALTER"},
				},
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/conn/static-prefixes/v1" {
					http.NotFound(w, r)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(tc.payload)
			}))
			defer server.Close()

			var invoked atomic.Int32
			runner := &PrefixWarmupRunner{
				ContentURL: func() string { return server.URL + "/conn" },
				PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
					return lingercontext.ProviderInstallation{ExecutablePath: "/usr/local/bin/pi"}, true
				},
				ManagedMCPExtension: "/opt/tools/pi-mcp.mjs",
				HTTPClient:          server.Client(),
				RunWarmup: func(context.Context, native.Profile, string, string, string, string, native.StrataPinSpec, json.RawMessage) error {
					invoked.Add(1)
					return nil
				},
			}

			done, err := runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
				ModelID:       "qwen3-4b",
				PiModel:       "localmodels/qwen3-4b",
				Engine:        "polystrata",
				ContextTokens: 65536,
			})
			if err == nil || done {
				t.Fatalf("Warmup = (%t, %v), want (false, non-nil error)", done, err)
			}
			if invoked.Load() != 0 {
				t.Fatalf("invoked = %d, want 0 for invalid bundle", invoked.Load())
			}
		})
	}
}

func TestPrefixWarmupRunnerSelectsVariantAndCleansTempDir(t *testing.T) {
	var fetchesA atomic.Int32
	var fetchesB atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/conn-a/static-prefixes/v1":
			fetchesA.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"version":                    1,
				"marker":                     lingercontext.StaticPrefixEndMarker,
				"compact_max_context_tokens": 128 * 1024,
				"prefixes": map[string]any{
					"meta":      map[string]any{"full": "META-FULL-A", "compact": "META-COMPACT-A"},
					"alter_ego": map[string]any{"full": "ALTER-FULL-A", "compact": "ALTER-COMPACT-A"},
				},
			})
		case "/conn-b/static-prefixes/v1":
			fetchesB.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"version":                    1,
				"marker":                     lingercontext.StaticPrefixEndMarker,
				"compact_max_context_tokens": 128 * 1024,
				"prefixes": map[string]any{
					"meta":      map[string]any{"full": "META-FULL-B", "compact": "META-COMPACT-B"},
					"alter_ego": map[string]any{"full": "ALTER-FULL-B", "compact": "ALTER-COMPACT-B"},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	type recordedCall struct {
		profile      native.Profile
		dir          string
		instructions string
		model        string
		pin          native.StrataPinSpec
		mcpConfig    json.RawMessage
	}
	var calls []recordedCall
	tempBase := filepath.Join(t.TempDir(), "op-tmp")
	contentURL := server.URL + "/conn-a"
	serviceCommand := []string{"/opt/bin/linger-computer", "--config", "/etc/c.json"}
	const toolGuide = "ToolGuide"
	const hostGuide = "HostEnvironmentGuide"

	runner := &PrefixWarmupRunner{
		ContentURL: func() string { return contentURL },
		PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
			return lingercontext.ProviderInstallation{
				ExecutablePath: "/usr/local/bin/pi",
				Environment:    map[string]string{"FOO": "bar"},
			}, true
		},
		ManagedMCPExtension:  "/opt/tools/pi-mcp.mjs",
		ServiceCommand:       serviceCommand,
		ToolGuide:            toolGuide,
		HostEnvironmentGuide: hostGuide,
		TeamHubCLI:           true,
		TempBase:             tempBase,
		HTTPClient:           server.Client(),
		RunWarmup: func(_ context.Context, profile native.Profile, dir, instructionsFile, model, _ string, pin native.StrataPinSpec, mcpConfig json.RawMessage) error {
			content, err := os.ReadFile(instructionsFile)
			if err != nil {
				t.Fatal(err)
			}
			calls = append(calls, recordedCall{
				profile:      profile,
				dir:          dir,
				instructions: string(content),
				model:        model,
				pin:          pin,
				mcpConfig:    append(json.RawMessage(nil), mcpConfig...),
			})
			return nil
		},
	}

	guides := lingercontext.PiDaemonStaticGuides(serviceCommand, toolGuide, hostGuide, true, true, true, false)

	// <= 128K selects compact variants.
	done, err := runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:       "model-compact",
		PiModel:       "localmodels/model-compact",
		Engine:        "polystrata",
		ContextTokens: 128 * 1024,
	})
	if err != nil || !done {
		t.Fatalf("compact Warmup = (%t, %v)", done, err)
	}
	if len(calls) != 2 {
		t.Fatalf("compact calls = %d, want 2", len(calls))
	}
	if calls[0].pin != (native.StrataPinSpec{Name: "linger-meta", PrefillOnly: true, Resident: "ram", Anchor: lingercontext.StaticPrefixEndMarker}) {
		t.Fatalf("unexpected meta pin: %+v", calls[0].pin)
	}
	if calls[1].pin != (native.StrataPinSpec{Name: "linger-alter-ego", PrefillOnly: true, Resident: "ram", Anchor: lingercontext.StaticPrefixEndMarker}) {
		t.Fatalf("unexpected alter-ego pin: %+v", calls[1].pin)
	}
	wantMetaCompact := lingercontext.AssembleWarmupSystemPrompt("META-COMPACT-A", guides)
	wantAlterCompact := lingercontext.AssembleWarmupSystemPrompt("ALTER-COMPACT-A", guides)
	if calls[0].instructions != wantMetaCompact || calls[1].instructions != wantAlterCompact {
		t.Fatalf("compact instructions mismatch:\ngot[0]=%q\nwant[0]=%q\ngot[1]=%q\nwant[1]=%q",
			calls[0].instructions, wantMetaCompact, calls[1].instructions, wantAlterCompact)
	}
	if calls[0].profile.Env["FOO"] != "bar" || calls[0].profile.ManagedMCPExtension != "/opt/tools/pi-mcp.mjs" {
		t.Fatalf("unexpected profile: %+v", calls[0].profile)
	}
	// Temp workDir must be removed once Warmup finishes.
	if _, err := os.Stat(calls[0].dir); !os.IsNotExist(err) {
		t.Fatalf("expected temp dir %s removed, stat err = %v", calls[0].dir, err)
	}

	// Second call fetches fresh bundle; > 128K uses full variants.
	calls = nil
	done, err = runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:       "model-full",
		PiModel:       "localmodels/model-full",
		Engine:        "strata",
		ContextTokens: 256 * 1024,
	})
	if err != nil || !done {
		t.Fatalf("full Warmup = (%t, %v)", done, err)
	}
	if fetchesA.Load() != 2 {
		t.Fatalf("fetchesA = %d, want 2 (uncached)", fetchesA.Load())
	}
	if calls[0].instructions != lingercontext.AssembleWarmupSystemPrompt("META-FULL-A", guides) ||
		calls[1].instructions != lingercontext.AssembleWarmupSystemPrompt("ALTER-FULL-A", guides) {
		t.Fatalf("full instructions mismatch: %#v", calls)
	}

	// New ContentURL fetches fresh bundle.
	contentURL = server.URL + "/conn-b"
	calls = nil
	done, err = runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:       "model-b",
		PiModel:       "localmodels/model-b",
		Engine:        "polystrata",
		ContextTokens: 0,
	})
	if err != nil || !done || fetchesB.Load() != 1 {
		t.Fatalf("reconnect Warmup = (%t, %v, fetchesB=%d)", done, err, fetchesB.Load())
	}
	if !strings.HasPrefix(calls[0].instructions, "META-FULL-B") {
		t.Fatalf("expected conn-b bundle after URL change, got %q", calls[0].instructions)
	}
}

func TestPrefixWarmupRunnerSelectsMinimalVariantWithCompactFallback(t *testing.T) {
	includeMinimal := true
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/conn/static-prefixes/v1" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		meta := map[string]any{"full": "META-FULL", "compact": "META-COMPACT"}
		alter := map[string]any{"full": "ALTER-FULL", "compact": "ALTER-COMPACT"}
		payload := map[string]any{
			"version":                    1,
			"marker":                     lingercontext.StaticPrefixEndMarker,
			"compact_max_context_tokens": 128 * 1024,
			"prefixes": map[string]any{
				"meta":      meta,
				"alter_ego": alter,
			},
		}
		if includeMinimal {
			meta["minimal"] = "META-MINIMAL"
			alter["minimal"] = "ALTER-MINIMAL"
			payload["minimal_max_context_tokens"] = 16 * 1024
		}
		_ = json.NewEncoder(w).Encode(payload)
	}))
	defer server.Close()

	var instructions []string
	runner := &PrefixWarmupRunner{
		ContentURL: func() string { return server.URL + "/conn" },
		PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
			return lingercontext.ProviderInstallation{ExecutablePath: "/usr/local/bin/pi"}, true
		},
		ManagedMCPExtension: "/opt/tools/pi-mcp.mjs",
		ToolGuide:           "ToolGuide",
		TeamHubCLI:          true,
		HTTPClient:          server.Client(),
		RunWarmup: func(_ context.Context, _ native.Profile, _ string, instructionsFile, _, _ string, _ native.StrataPinSpec, _ json.RawMessage) error {
			data, err := os.ReadFile(instructionsFile)
			if err != nil {
				return err
			}
			instructions = append(instructions, string(data))
			return nil
		},
	}

	guides := lingercontext.PiDaemonStaticGuides(nil, "ToolGuide", "", true, true, true, false)
	done, err := runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:       "model-16k",
		PiModel:       "localmodels/model-16k",
		Engine:        "polystrata",
		ContextTokens: 16 * 1024,
	})
	if err != nil || !done || len(instructions) != 2 {
		t.Fatalf("minimal Warmup = (%t, %v, len=%d)", done, err, len(instructions))
	}
	if instructions[0] != lingercontext.AssembleWarmupSystemPrompt("META-MINIMAL", guides) ||
		instructions[1] != lingercontext.AssembleWarmupSystemPrompt("ALTER-MINIMAL", guides) {
		t.Fatalf("expected minimal prefixes, got %#v", instructions)
	}

	// Older Agent Service omits minimal variants: daemon safely falls back to compact.
	includeMinimal = false
	instructions = nil
	done, err = runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:       "model-16k",
		PiModel:       "localmodels/model-16k",
		Engine:        "polystrata",
		ContextTokens: 16 * 1024,
	})
	if err != nil || !done || len(instructions) != 2 {
		t.Fatalf("fallback Warmup = (%t, %v, len=%d)", done, err, len(instructions))
	}
	if instructions[0] != lingercontext.AssembleWarmupSystemPrompt("META-COMPACT", guides) ||
		instructions[1] != lingercontext.AssembleWarmupSystemPrompt("ALTER-COMPACT", guides) {
		t.Fatalf("expected compact fallback, got %#v", instructions)
	}
}

func TestPrefixWarmupRunnerSelectsLocalMinimalThresholdWithFallback(t *testing.T) {
	includeLocalThreshold := true
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/conn/static-prefixes/v1" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		payload := map[string]any{
			"version":                    1,
			"marker":                     lingercontext.StaticPrefixEndMarker,
			"minimal_max_context_tokens": 32 * 1024,
			"compact_max_context_tokens": 128 * 1024,
			"prefixes": map[string]any{
				"meta":      map[string]any{"full": "META-FULL", "compact": "META-COMPACT", "minimal": "META-MINIMAL"},
				"alter_ego": map[string]any{"full": "ALTER-FULL", "compact": "ALTER-COMPACT", "minimal": "ALTER-MINIMAL"},
			},
		}
		if includeLocalThreshold {
			payload["local_minimal_max_context_tokens"] = 64 * 1024
		}
		_ = json.NewEncoder(w).Encode(payload)
	}))
	defer server.Close()

	var instructions []string
	runner := &PrefixWarmupRunner{
		ContentURL: func() string { return server.URL + "/conn" },
		PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
			return lingercontext.ProviderInstallation{ExecutablePath: "/usr/local/bin/pi"}, true
		},
		ManagedMCPExtension: "/opt/tools/pi-mcp.mjs",
		ToolGuide:           "ToolGuide",
		TeamHubCLI:          true,
		HTTPClient:          server.Client(),
		RunWarmup: func(_ context.Context, _ native.Profile, _ string, instructionsFile, _, _ string, _ native.StrataPinSpec, _ json.RawMessage) error {
			data, err := os.ReadFile(instructionsFile)
			if err != nil {
				return err
			}
			instructions = append(instructions, string(data))
			return nil
		},
	}

	guides := lingercontext.PiDaemonStaticGuides(nil, "ToolGuide", "", true, true, true, false)
	wantMinimal := []string{
		lingercontext.AssembleWarmupSystemPrompt("META-MINIMAL", guides),
		lingercontext.AssembleWarmupSystemPrompt("ALTER-MINIMAL", guides),
	}
	wantCompact := []string{
		lingercontext.AssembleWarmupSystemPrompt("META-COMPACT", guides),
		lingercontext.AssembleWarmupSystemPrompt("ALTER-COMPACT", guides),
	}

	// Managed local/BYOK model at 64K uses minimal when local_minimal_max_context_tokens is present.
	instructions = nil
	done, err := runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:       "qwen4",
		PiModel:       "localmodels-lib-qwen4/qwen4",
		Engine:        "polystrata",
		ContextTokens: 64 * 1024,
	})
	if err != nil || !done || len(instructions) != 2 || instructions[0] != wantMinimal[0] || instructions[1] != wantMinimal[1] {
		t.Fatalf("64K managed local Warmup = (%t, %v, %#v), want minimal", done, err, instructions)
	}

	// Managed local/BYOK model at 128K uses compact.
	instructions = nil
	done, err = runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:       "qwen4",
		PiModel:       "localmodels-lib-qwen4/qwen4",
		Engine:        "polystrata",
		ContextTokens: 128 * 1024,
	})
	if err != nil || !done || len(instructions) != 2 || instructions[0] != wantCompact[0] || instructions[1] != wantCompact[1] {
		t.Fatalf("128K managed local Warmup = (%t, %v, %#v), want compact", done, err, instructions)
	}

	// Non-managed model at 64K stays on the 32K minimal threshold -> selects compact.
	instructions = nil
	done, err = runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:       "claude",
		PiModel:       "anthropic/claude-sonnet-4",
		Engine:        "polystrata",
		ContextTokens: 64 * 1024,
	})
	if err != nil || !done || len(instructions) != 2 || instructions[0] != wantCompact[0] || instructions[1] != wantCompact[1] {
		t.Fatalf("64K non-managed Warmup = (%t, %v, %#v), want compact", done, err, instructions)
	}

	// Older Agent Service omitting local_minimal_max_context_tokens falls back to minimal_max_context_tokens (32K).
	includeLocalThreshold = false
	instructions = nil
	done, err = runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:       "qwen4",
		PiModel:       "localmodels-lib-qwen4/qwen4",
		Engine:        "polystrata",
		ContextTokens: 64 * 1024,
	})
	if err != nil || !done || len(instructions) != 2 || instructions[0] != wantCompact[0] || instructions[1] != wantCompact[1] {
		t.Fatalf("64K older-bundle fallback Warmup = (%t, %v, %#v), want compact", done, err, instructions)
	}
	instructions = nil
	done, err = runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:       "qwen4",
		PiModel:       "localmodels-lib-qwen4/qwen4",
		Engine:        "polystrata",
		ContextTokens: 32 * 1024,
	})
	if err != nil || !done || len(instructions) != 2 || instructions[0] != wantMinimal[0] || instructions[1] != wantMinimal[1] {
		t.Fatalf("32K older-bundle fallback Warmup = (%t, %v, %#v), want minimal", done, err, instructions)
	}
}

func TestPrefixWarmupRunnerOpensAndClosesMCPServersOnce(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/conn/static-prefixes/v1" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"version":                    1,
			"marker":                     lingercontext.StaticPrefixEndMarker,
			"compact_max_context_tokens": 128 * 1024,
			"prefixes": map[string]any{
				"meta":      map[string]any{"full": "META", "compact": "META"},
				"alter_ego": map[string]any{"full": "ALTER", "compact": "ALTER"},
			},
		})
	}))
	defer server.Close()

	var opens atomic.Int32
	var closes atomic.Int32
	wantMCP := json.RawMessage(`{"mcpServers":{"computer":{"type":"http","url":"http://127.0.0.1:4321/mcp/warmup","tool_timeout_sec":600}}}`)
	var seenPins []string
	var seenConfigs []string

	runner := &PrefixWarmupRunner{
		ContentURL: func() string { return server.URL + "/conn" },
		PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
			return lingercontext.ProviderInstallation{ExecutablePath: "/usr/local/bin/pi"}, true
		},
		ManagedMCPExtension: "/opt/tools/pi-mcp.mjs",
		HTTPClient:          server.Client(),
		WarmupMCPServers: func(context.Context) (json.RawMessage, func(), error) {
			opens.Add(1)
			return wantMCP, func() { closes.Add(1) }, nil
		},
		RunWarmup: func(_ context.Context, _ native.Profile, _ string, _ string, _, _ string, pin native.StrataPinSpec, mcpConfig json.RawMessage) error {
			if closes.Load() != 0 {
				t.Fatalf("MCP server closed before warm-up pin %s completed", pin.Name)
			}
			seenPins = append(seenPins, pin.Name)
			seenConfigs = append(seenConfigs, string(mcpConfig))
			return nil
		},
	}

	done, err := runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID: "qwen3-4b",
		PiModel: "localmodels/qwen3-4b",
		Engine:  "polystrata",
	})
	if err != nil || !done {
		t.Fatalf("Warmup = (%t, %v), want (true, nil)", done, err)
	}
	if opens.Load() != 1 || closes.Load() != 1 {
		t.Fatalf("WarmupMCPServers opens=%d closes=%d, want 1/1", opens.Load(), closes.Load())
	}
	if strings.Join(seenPins, ",") != "linger-meta,linger-alter-ego" {
		t.Fatalf("pins = %v", seenPins)
	}
	if len(seenConfigs) != 2 || seenConfigs[0] != string(wantMCP) || seenConfigs[1] != string(wantMCP) {
		t.Fatalf("mcpConfigs = %q, want %s for both pins", seenConfigs, wantMCP)
	}
}

func TestPrefixWarmupRunnerPassesWindowsGitBashQueryParamWhenNegotiated(t *testing.T) {
	var seenQueries []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/conn/static-prefixes/v1" {
			http.NotFound(w, r)
			return
		}
		seenQueries = append(seenQueries, r.URL.RawQuery)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"version":                    1,
			"marker":                     lingercontext.StaticPrefixEndMarker,
			"compact_max_context_tokens": 128 * 1024,
			"prefixes": map[string]any{
				"meta":      map[string]any{"full": "META", "compact": "META"},
				"alter_ego": map[string]any{"full": "ALTER", "compact": "ALTER"},
			},
		})
	}))
	defer server.Close()

	var report *bool
	var seenBashPaths []string
	runner := &PrefixWarmupRunner{
		ContentURL: func() string { return server.URL + "/conn" },
		PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
			return lingercontext.ProviderInstallation{ExecutablePath: "/usr/local/bin/pi"}, true
		},
		ManagedMCPExtension:  "/opt/tools/pi-mcp.mjs",
		WindowsGitBashPath:   `C:\Linger\resources\runtime\git-bash\bin\bash.exe`,
		WindowsGitBashReport: func() *bool { return report },
		HTTPClient:           server.Client(),
		RunWarmup: func(_ context.Context, profile native.Profile, _ string, _ string, _, _ string, _ native.StrataPinSpec, _ json.RawMessage) error {
			seenBashPaths = append(seenBashPaths, profile.WindowsGitBashPath)
			return nil
		},
	}

	if done, err := runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{ModelID: "m1", PiModel: "localmodels/m1", Engine: "polystrata"}); err != nil || !done {
		t.Fatalf("unnegotiated Warmup = (%t, %v)", done, err)
	}
	disabled := false
	report = &disabled
	if done, err := runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{ModelID: "m1", PiModel: "localmodels/m1", Engine: "polystrata"}); err != nil || !done {
		t.Fatalf("windows_git_bash=0 Warmup = (%t, %v)", done, err)
	}
	enabled := true
	report = &enabled
	if done, err := runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{ModelID: "m1", PiModel: "localmodels/m1", Engine: "polystrata"}); err != nil || !done {
		t.Fatalf("windows_git_bash=1 Warmup = (%t, %v)", done, err)
	}

	if len(seenQueries) != 3 || seenQueries[0] != "" || seenQueries[1] != "windows_git_bash=0" || seenQueries[2] != "windows_git_bash=1" {
		t.Fatalf("queries = %q, want [\"\", \"windows_git_bash=0\", \"windows_git_bash=1\"]", seenQueries)
	}
	if len(seenBashPaths) != 6 || seenBashPaths[0] != "" || seenBashPaths[2] != "" || seenBashPaths[4] != runner.WindowsGitBashPath {
		t.Fatalf("profile WindowsGitBashPaths = %q", seenBashPaths)
	}
}

func TestPrefixWarmupRunnerMultiEffortStartPositionDiskPinsAndPreemption(t *testing.T) {
	contentServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/conn/static-prefixes/v1" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"version":                    1,
			"marker":                     lingercontext.StaticPrefixEndMarker,
			"compact_max_context_tokens": 128 * 1024,
			"prefixes": map[string]any{
				"meta":      map[string]any{"full": "META", "compact": "META"},
				"alter_ego": map[string]any{"full": "ALTER", "compact": "ALTER"},
			},
		})
	}))
	defer contentServer.Close()

	var statusHits, propsHits atomic.Int32
	var seenAuth atomic.Value
	var statusMode atomic.Value
	statusMode.Store("start_in_status")
	polyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenAuth.Store(r.Header.Get("Authorization"))
		mode, _ := statusMode.Load().(string)
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/status":
			statusHits.Add(1)
			switch mode {
			case "start_in_status":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"reasoning_effort": map[string]any{
						"effort_position":   "start",
						"default_effort":    "low",
						"supported_efforts": []string{"none", "low", "medium", "high", "xhigh"},
					},
				})
			case "end_in_status":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"reasoning_effort": map[string]any{
						"effort_position":   "end",
						"default_effort":    "low",
						"supported_efforts": []string{"low", "high", "xhigh"},
					},
				})
			case "props_fallback", "legacy_empty":
				_ = json.NewEncoder(w).Encode(map[string]any{"service": "strata"})
			}
		case "/props":
			propsHits.Add(1)
			if mode == "props_fallback" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"reasoning_effort": map[string]any{
						"effort_position":   "start",
						"default_effort":    "low",
						"supported_efforts": []string{"low", "high", "xhigh"},
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"total_slots": 1})
		default:
			http.NotFound(w, r)
		}
	}))
	defer polyServer.Close()

	type warmupCall struct {
		effort string
		pin    native.StrataPinSpec
	}

	makeRunner := func(calls *[]warmupCall, failPin string) *PrefixWarmupRunner {
		return &PrefixWarmupRunner{
			ContentURL: func() string { return contentServer.URL + "/conn" },
			PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
				return lingercontext.ProviderInstallation{ExecutablePath: "/usr/local/bin/pi"}, true
			},
			ManagedMCPExtension: "/opt/tools/pi-mcp.mjs",
			HTTPClient:          contentServer.Client(),
			EndpointHTTPClient:  polyServer.Client(),
			RunWarmup: func(_ context.Context, _ native.Profile, _ string, _ string, _ string, effort string, pin native.StrataPinSpec, _ json.RawMessage) error {
				*calls = append(*calls, warmupCall{effort: effort, pin: pin})
				if failPin != "" && pin.Name == failPin {
					return os.ErrDeadlineExceeded
				}
				return nil
			},
		}
	}

	// 1. effort_position == "start": default low warms into RAM first, then high & xhigh warm into SSD ("disk")
	//    after BeginIdleStep, intersecting with target.Efforts so unused "none"/"medium" are skipped.
	var calls []warmupCall
	var beginIdleCalls atomic.Int32
	done, err := makeRunner(&calls, "").Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:         "qwen4",
		PiModel:         "localmodels/qwen4",
		Engine:          "polystrata",
		EndpointBaseURL: polyServer.URL + "/v1",
		EndpointAPIKey:  "secret-token",
		Efforts:         []string{"low", "high", "xhigh", "high"},
		DefaultEffort:   "low",
		BeginIdleStep: func(parentCtx, _ context.Context) (context.Context, func() bool, func(), error) {
			beginIdleCalls.Add(1)
			return parentCtx, func() bool { return false }, func() {}, nil
		},
	})
	if err != nil || !done {
		t.Fatalf("start position Warmup = (%t, %v)", done, err)
	}
	if seenAuth.Load() != "Bearer secret-token" {
		t.Fatalf("probe Authorization = %v, want Bearer secret-token", seenAuth.Load())
	}
	if statusHits.Load() != 1 || propsHits.Load() != 0 {
		t.Fatalf("probe hits status=%d props=%d, want 1/0", statusHits.Load(), propsHits.Load())
	}
	if beginIdleCalls.Load() != 4 {
		t.Fatalf("BeginIdleStep calls = %d, want 4 (one per non-default disk pin)", beginIdleCalls.Load())
	}
	wantCalls := []warmupCall{
		{effort: "low", pin: native.StrataPinSpec{Name: "linger-meta", PrefillOnly: true, Resident: "ram", Anchor: lingercontext.StaticPrefixEndMarker}},
		{effort: "low", pin: native.StrataPinSpec{Name: "linger-alter-ego", PrefillOnly: true, Resident: "ram", Anchor: lingercontext.StaticPrefixEndMarker}},
		{effort: "high", pin: native.StrataPinSpec{Name: "linger-meta-high", PrefillOnly: true, Resident: "disk", Anchor: lingercontext.StaticPrefixEndMarker}},
		{effort: "high", pin: native.StrataPinSpec{Name: "linger-alter-ego-high", PrefillOnly: true, Resident: "disk", Anchor: lingercontext.StaticPrefixEndMarker}},
		{effort: "xhigh", pin: native.StrataPinSpec{Name: "linger-meta-xhigh", PrefillOnly: true, Resident: "disk", Anchor: lingercontext.StaticPrefixEndMarker}},
		{effort: "xhigh", pin: native.StrataPinSpec{Name: "linger-alter-ego-xhigh", PrefillOnly: true, Resident: "disk", Anchor: lingercontext.StaticPrefixEndMarker}},
	}
	if len(calls) != len(wantCalls) {
		t.Fatalf("calls = %+v, want %d calls", calls, len(wantCalls))
	}
	for i := range wantCalls {
		if calls[i] != wantCalls[i] {
			t.Fatalf("call[%d] = %+v, want %+v", i, calls[i], wantCalls[i])
		}
	}

	// 2. Transient failure on one non-default disk pin does not abort remaining disk pins or fail Warmup.
	calls = nil
	done, err = makeRunner(&calls, "linger-meta-high").Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:         "qwen4",
		PiModel:         "localmodels/qwen4",
		Engine:          "polystrata",
		EndpointBaseURL: polyServer.URL + "/v1",
		Efforts:         []string{"low", "high", "xhigh"},
		DefaultEffort:   "low",
	})
	if err != nil || !done || len(calls) != 6 {
		t.Fatalf("partial disk failure Warmup = (%t, %v, calls=%d), want (true, nil, 6)", done, err, len(calls))
	}

	// 3. effort_position == "end": only the single default RAM pair is warmed.
	statusMode.Store("end_in_status")
	calls = nil
	done, err = makeRunner(&calls, "").Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:         "qwen4",
		PiModel:         "localmodels/qwen4",
		Engine:          "polystrata",
		EndpointBaseURL: polyServer.URL + "/v1",
		Efforts:         []string{"low", "high", "xhigh"},
		DefaultEffort:   "low",
	})
	if err != nil || !done || len(calls) != 2 || calls[0].pin.Resident != "ram" || calls[1].pin.Resident != "ram" {
		t.Fatalf("end position Warmup = (%t, %v, calls=%+v), want 2 RAM calls", done, err, calls)
	}

	// 4. Fallback to /props when /v1/status omits reasoning_effort.
	statusMode.Store("props_fallback")
	propsHits.Store(0)
	calls = nil
	done, err = makeRunner(&calls, "").Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:         "qwen4",
		PiModel:         "localmodels/qwen4",
		Engine:          "polystrata",
		EndpointBaseURL: polyServer.URL + "/v1",
		Efforts:         []string{"low", "xhigh"},
		DefaultEffort:   "low",
	})
	if err != nil || !done || propsHits.Load() != 1 || len(calls) != 4 || calls[2].pin.Name != "linger-meta-xhigh" || calls[2].pin.Resident != "disk" {
		t.Fatalf("props fallback Warmup = (%t, %v, propsHits=%d, calls=%+v)", done, err, propsHits.Load(), calls)
	}

	// 5. Legacy engine omitting reasoning_effort on both /v1/status and /props stays single default RAM warm-up.
	statusMode.Store("legacy_empty")
	calls = nil
	done, err = makeRunner(&calls, "").Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:         "qwen4",
		PiModel:         "localmodels/qwen4",
		Engine:          "polystrata",
		EndpointBaseURL: polyServer.URL + "/v1",
		Efforts:         []string{"low", "high", "xhigh"},
		DefaultEffort:   "low",
	})
	if err != nil || !done || len(calls) != 2 {
		t.Fatalf("legacy empty Warmup = (%t, %v, calls=%+v), want 2 RAM calls", done, err, calls)
	}

	// 6. BeginIdleStep cancellation interrupts background disk pins cleanly without blocking.
	statusMode.Store("start_in_status")
	calls = nil
	cancelCtx, cancel := context.WithCancel(t.Context())
	done, err = makeRunner(&calls, "").Warmup(cancelCtx, localmodels.PrefixWarmupTarget{
		ModelID:         "qwen4",
		PiModel:         "localmodels/qwen4",
		Engine:          "polystrata",
		EndpointBaseURL: polyServer.URL + "/v1",
		Efforts:         []string{"low", "xhigh"},
		DefaultEffort:   "low",
		BeginIdleStep: func(_, waitCtx context.Context) (context.Context, func() bool, func(), error) {
			cancel()
			return nil, nil, nil, waitCtx.Err()
		},
	})
	if err == nil || done || len(calls) != 2 {
		t.Fatalf("cancelled BeginIdleStep Warmup = (%t, %v, calls=%d), want (false, context.Canceled, 2)", done, err, len(calls))
	}

	// 7. Mid-step lease preemption via BeginIdleStep retries cleanly while keeping MCP alive.
	var mcpClosed atomic.Bool
	var diskAttempts atomic.Int32
	stepStarted := make(chan struct{})
	var closeStepStarted sync.Once
	calls = nil
	runner7 := makeRunner(&calls, "")
	runner7.WarmupMCPServers = func(context.Context) (json.RawMessage, func(), error) {
		return json.RawMessage(`{"mcpServers":{}}`), func() { mcpClosed.Store(true) }, nil
	}
	runner7.RunWarmup = func(stepCtx context.Context, _ native.Profile, _ string, _ string, _ string, effort string, pin native.StrataPinSpec, mcpCfg json.RawMessage) error {
		if mcpClosed.Load() || len(mcpCfg) == 0 {
			t.Errorf("MCP was closed or empty during %s", pin.Name)
		}
		calls = append(calls, warmupCall{effort: effort, pin: pin})
		if pin.Name == "linger-meta-xhigh" && diskAttempts.Add(1) == 1 {
			closeStepStarted.Do(func() { close(stepStarted) })
			<-stepCtx.Done()
			return stepCtx.Err()
		}
		return nil
	}
	var preemptOnce atomic.Bool
	done, err = runner7.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:         "qwen4",
		PiModel:         "localmodels/qwen4",
		Engine:          "polystrata",
		EndpointBaseURL: polyServer.URL + "/v1",
		Efforts:         []string{"low", "xhigh"},
		DefaultEffort:   "low",
		BeginIdleStep: func(parentCtx, _ context.Context) (context.Context, func() bool, func(), error) {
			stepCtx, stepCancel := context.WithCancel(parentCtx)
			var preempted atomic.Bool
			if preemptOnce.CompareAndSwap(false, true) {
				go func() {
					select {
					case <-stepStarted:
						preempted.Store(true)
						stepCancel()
					case <-stepCtx.Done():
					}
				}()
			}
			return stepCtx, preempted.Load, stepCancel, nil
		},
	})
	if err != nil || !done || !mcpClosed.Load() {
		t.Fatalf("preempted retry Warmup = (%t, %v, mcpClosed=%t), want (true, nil, true)", done, err, mcpClosed.Load())
	}
	if diskAttempts.Load() != 2 || len(calls) != 5 {
		t.Fatalf("preempted retry diskAttempts=%d len(calls)=%d, want 2 and 5", diskAttempts.Load(), len(calls))
	}
}

func TestResolvePrefixWarmupEffortsEdgeCases(t *testing.T) {
	// Disjoint model and server capabilities: avoid unsupported explicit efforts.
	ram, disk := resolvePrefixWarmupEfforts(
		localmodels.PrefixWarmupTarget{Efforts: []string{"low", "xhigh"}, DefaultEffort: "low"},
		localmodels.PolyStrataReasoningEffortMeta{EffortPosition: "start", SupportedEfforts: []string{"high", "max"}, DefaultEffort: "high"},
	)
	if ram != "" || len(disk) != 0 {
		t.Fatalf("disjoint = (%q, %v), want (\"\", nil)", ram, disk)
	}

	// Partial overlap where model default is unsupported by server: fall back to common effort.
	ram, disk = resolvePrefixWarmupEfforts(
		localmodels.PrefixWarmupTarget{Efforts: []string{"low", "high"}, DefaultEffort: "low"},
		localmodels.PolyStrataReasoningEffortMeta{EffortPosition: "start", SupportedEfforts: []string{"high"}, DefaultEffort: "high"},
	)
	if ram != "high" || len(disk) != 0 {
		t.Fatalf("single overlap = (%q, %v), want (\"high\", nil)", ram, disk)
	}

	// Empty model efforts + omitted server default: do not duplicate unknown default.
	ram, disk = resolvePrefixWarmupEfforts(
		localmodels.PrefixWarmupTarget{},
		localmodels.PolyStrataReasoningEffortMeta{EffortPosition: "start", SupportedEfforts: []string{"low", "high"}},
	)
	if ram != "" || len(disk) != 0 {
		t.Fatalf("missing default = (%q, %v), want (\"\", nil)", ram, disk)
	}

	// Empty model efforts + declared server default: exclude default and none.
	ram, disk = resolvePrefixWarmupEfforts(
		localmodels.PrefixWarmupTarget{},
		localmodels.PolyStrataReasoningEffortMeta{EffortPosition: "start", SupportedEfforts: []string{"off", "high", "max"}, DefaultEffort: "high"},
	)
	if ram != "" || len(disk) != 1 || disk[0] != "max" {
		t.Fatalf("server fallback = (%q, %v), want (\"\", [max])", ram, disk)
	}
}

func TestPrefixWarmupRunnerRequireTransactionalLayerSeparation(t *testing.T) {
	contentServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/conn/static-prefixes/v1" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"version":                    1,
			"marker":                     lingercontext.StaticPrefixEndMarker,
			"compact_max_context_tokens": 128 * 1024,
			"prefixes": map[string]any{
				"meta":      map[string]any{"full": "Meta prefix", "compact": "Meta prefix"},
				"alter_ego": map[string]any{"full": "Alter-ego prefix", "compact": "Alter-ego prefix"},
			},
		})
	}))
	defer contentServer.Close()

	polyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/status" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"reasoning_effort":{"effort_position":"start","default_effort":"low","supported_efforts":["low","xhigh"]}}`))
	}))
	defer polyServer.Close()

	var layer1Pins []native.StrataPinSpec
	var layer2Pins []native.StrataPinSpec
	runner := &PrefixWarmupRunner{
		ContentURL:          func() string { return contentServer.URL + "/conn" },
		ManagedMCPExtension: "/tmp/pi-mcp.mjs",
		PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
			return lingercontext.ProviderInstallation{ExecutablePath: "/tmp/pi"}, true
		},
		TempBase:           t.TempDir(),
		HTTPClient:         contentServer.Client(),
		EndpointHTTPClient: polyServer.Client(),
		RunWarmup: func(_ context.Context, _ native.Profile, _ string, _ string, _ string, _ string, pin native.StrataPinSpec, _ json.RawMessage) error {
			layer1Pins = append(layer1Pins, pin)
			return nil
		},
		RunRoomWarmup: func(_ context.Context, _ native.Profile, _ native.PiPrefixWarmupOptions, _ string, _ string, _ string, pin native.StrataPinSpec, _ json.RawMessage) (int, error) {
			layer2Pins = append(layer2Pins, pin)
			return 250, nil
		},
	}

	done, err := runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:         "qwen4",
		PiModel:         "localmodels/qwen4",
		Engine:          "polystrata",
		EndpointBaseURL: polyServer.URL + "/v1",
		Efforts:         []string{"low", "xhigh"},
		DefaultEffort:   "low",
	})
	if err != nil || !done {
		t.Fatalf("Layer-1 Warmup = (%t, %v), want (true, nil)", done, err)
	}
	if len(layer1Pins) != 4 {
		t.Fatalf("len(layer1Pins) = %d, want 4 (2 ram + 2 disk)", len(layer1Pins))
	}
	for _, pin := range layer1Pins {
		if pin.RequireTransactional {
			t.Fatalf("Layer-1 pin %+v unexpectedly set RequireTransactional=true", pin)
		}
		raw, marshalErr := json.Marshal(pin)
		if marshalErr != nil {
			t.Fatal(marshalErr)
		}
		if strings.Contains(string(raw), "require_transactional") {
			t.Fatalf("Layer-1 pin JSON unexpectedly contained require_transactional: %s", raw)
		}
	}

	tokens, err := runner.WarmupRoomPrefix(t.Context(), RoomPrefixWarmupRequest{
		Model:        "localmodels/qwen4",
		Effort:       "low",
		Engine:       "polystrata",
		WorkingDir:   t.TempDir(),
		SystemPrompt: "Cold Room instructions",
	})
	if err != nil || tokens != 250 {
		t.Fatalf("Layer-2 WarmupRoomPrefix = (%d, %v), want (250, nil)", tokens, err)
	}
	wantLayer2Pin := native.StrataPinSpec{
		Name:                 "linger-room-ephemeral",
		PrefillOnly:          true,
		Resident:             "cache",
		RequireTransactional: true,
	}
	if len(layer2Pins) != 1 || layer2Pins[0] != wantLayer2Pin {
		t.Fatalf("layer2Pins = %+v, want [%+v]", layer2Pins, wantLayer2Pin)
	}
	rawLayer2, err := json.Marshal(layer2Pins[0])
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(rawLayer2), `"require_transactional":true`) {
		t.Fatalf("Layer-2 pin JSON = %s, want require_transactional:true", rawLayer2)
	}
}
