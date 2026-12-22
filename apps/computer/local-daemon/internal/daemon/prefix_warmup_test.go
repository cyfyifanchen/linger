package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func seedPinnedSkills(cache *native.PinnedMinimalSkillsCache, model string, entries []native.PiSkillEntry) {
	gen := cache.Reserve(model)
	cache.Commit(model, gen, entries)
}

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

func writeWarmupSkillFixture(t *testing.T, workspaceDir, name, description string) {
	t.Helper()
	skillDir := filepath.Join(workspaceDir, ".agents", "skills", name)
	if err := os.MkdirAll(skillDir, 0o700); err != nil {
		t.Fatal(err)
	}
	content := fmt.Sprintf("---\nname: %s\ndescription: %q\n---\n# %s\n", name, description, name)
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestPrefixWarmupRunnerPinsCommonMinimalSkills(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/conn/static-prefixes/v1" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"version":                          1,
			"marker":                           lingercontext.StaticPrefixEndMarker,
			"compact_max_context_tokens":       128 * 1024,
			"minimal_max_context_tokens":       32 * 1024,
			"local_minimal_max_context_tokens": 64 * 1024,
			"prefixes": map[string]any{
				"meta":      map[string]any{"full": "META-FULL", "compact": "META-COMPACT", "minimal": "META-MINIMAL"},
				"alter_ego": map[string]any{"full": "ALTER-FULL", "compact": "ALTER-COMPACT", "minimal": "ALTER-MINIMAL"},
			},
		})
	}))
	defer server.Close()

	contextViewsDir := t.TempDir()
	universal := make([]native.PiSkillEntry, 13)
	for i := range universal {
		name := fmt.Sprintf("skill-%02d", i+1)
		universal[i] = native.PiSkillEntry{Name: name, Hint: "Hint for " + name}
	}
	for _, entry := range universal {
		writeWarmupSkillFixture(t, filepath.Join(contextViewsDir, "view-general", "workspace"), entry.Name, entry.Hint+".")
		writeWarmupSkillFixture(t, filepath.Join(contextViewsDir, "view-anotherme", "workspace"), entry.Name, entry.Hint+".")
	}
	for _, extra := range []string{"extra-1", "extra-2", "extra-3"} {
		writeWarmupSkillFixture(t, filepath.Join(contextViewsDir, "view-anotherme", "workspace"), extra, "Extra "+extra+".")
	}
	writeWarmupSkillFixture(t, filepath.Join(contextViewsDir, "view-outlier", "workspace"), "skill-01", "Hint for skill-01.")

	const model24K = "localmodels-lib-qwen4/Qwen4-24K"
	cache := native.NewPinnedMinimalSkillsCache()
	seedPinnedSkills(cache, model24K, []native.PiSkillEntry{{Name: "stale", Hint: "Stale"}})

	var seenInstructions []string
	var failSecond bool
	runner := &PrefixWarmupRunner{
		ContentURL: func() string { return server.URL + "/conn" },
		PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
			return lingercontext.ProviderInstallation{ExecutablePath: "/usr/local/bin/pi"}, true
		},
		ManagedMCPExtension: "/opt/tools/pi-mcp.mjs",
		ToolGuide:           "ToolGuide",
		TeamHubCLI:          true,
		ContextViewsDir:     contextViewsDir,
		PinnedSkills:        cache,
		HTTPClient:          server.Client(),
		RunWarmup: func(_ context.Context, _ native.Profile, _ string, instructionsFile, model, _ string, _ native.StrataPinSpec, _ json.RawMessage) error {
			// Pin must be cleared before warmup completes so no Run observes an unconfirmed pin.
			if got := cache.Get(model); got != nil {
				t.Fatalf("cache should be cleared during warmup, got %#v", got)
			}
			data, err := os.ReadFile(instructionsFile)
			if err != nil {
				return err
			}
			seenInstructions = append(seenInstructions, string(data))
			if failSecond && len(seenInstructions) == 2 {
				return errors.New("polystrata prefill failed")
			}
			return nil
		},
	}

	baseGuides := lingercontext.PiDaemonStaticGuides(nil, "ToolGuide", "", true, true, true, false)
	wantSkillBlock := native.FormatPiMinimalSkillIndex(universal)
	wantGuidesWithSkills := append(append([]string(nil), baseGuides...), wantSkillBlock)

	// 1. Minimal local 24K warmup pins the 13 common skills before StaticPrefixEndMarker
	// in both linger-meta and linger-alter-ego, and publishes them only after success.
	done, err := runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:       "qwen4-24k",
		PiModel:       model24K,
		Engine:        "polystrata",
		ContextTokens: 24 * 1024,
	})
	if err != nil || !done {
		t.Fatalf("24K Warmup = (%t, %v), want (true, nil)", done, err)
	}
	if len(seenInstructions) != 2 {
		t.Fatalf("24K warmup calls = %d, want 2", len(seenInstructions))
	}
	wantMeta := lingercontext.AssembleWarmupSystemPrompt("META-MINIMAL", wantGuidesWithSkills)
	wantAlter := lingercontext.AssembleWarmupSystemPrompt("ALTER-MINIMAL", wantGuidesWithSkills)
	if seenInstructions[0] != wantMeta || seenInstructions[1] != wantAlter {
		t.Fatalf("24K instructions mismatch:\ngot[0]=%q\nwant[0]=%q\ngot[1]=%q\nwant[1]=%q",
			seenInstructions[0], wantMeta, seenInstructions[1], wantAlter)
	}
	if got := cache.Get(model24K); !reflect.DeepEqual(got, universal) {
		t.Fatalf("published pinned skills = %#v, want %#v", got, universal)
	}

	// 2. Startup deferral (ContentURL not ready yet) preserves a valid persisted pin.
	deferredRunner := *runner
	deferredRunner.ContentURL = func() string { return "" }
	done, err = deferredRunner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:       "qwen4-24k",
		PiModel:       model24K,
		Engine:        "polystrata",
		ContextTokens: 24 * 1024,
	})
	if err != nil || done {
		t.Fatalf("deferred Warmup = (%t, %v), want (false, nil)", done, err)
	}
	if got := cache.Get(model24K); !reflect.DeepEqual(got, universal) {
		t.Fatalf("deferred warmup unexpectedly cleared persisted pin: %#v", got)
	}

	// 3. Warmup error clears PinnedSkills and leaves it cleared.
	seenInstructions = nil
	failSecond = true
	done, err = runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:       "qwen4-24k",
		PiModel:       model24K,
		Engine:        "polystrata",
		ContextTokens: 24 * 1024,
	})
	if err == nil || done {
		t.Fatalf("failing Warmup = (%t, %v), want (false, error)", done, err)
	}
	if got := cache.Get(model24K); got != nil {
		t.Fatalf("cache after failed warmup = %#v, want nil", got)
	}
	failSecond = false

	// 4. Unsupported bundle (404) clears stale pins immediately.
	seedPinnedSkills(cache, model24K, universal)
	earlyFailRunner := *runner
	earlyFailRunner.ContentURL = func() string { return server.URL + "/missing" }
	done, err = earlyFailRunner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:       "qwen4-24k",
		PiModel:       model24K,
		Engine:        "polystrata",
		ContextTokens: 24 * 1024,
	})
	if err != nil || !done {
		t.Fatalf("404 Warmup = (%t, %v), want (true, nil)", done, err)
	}
	if got := cache.Get(model24K); got != nil {
		t.Fatalf("cache after 404 unsupported warmup = %#v, want nil", got)
	}

	// 5. Compact/Full models (> 64K) do NOT include <skills> and clear any prior pin.
	const model128K = "localmodels-lib-qwen4/Qwen4-128K"
	seedPinnedSkills(cache, model128K, universal)
	seenInstructions = nil
	done, err = runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:       "qwen4-128k",
		PiModel:       model128K,
		Engine:        "polystrata",
		ContextTokens: 128 * 1024,
	})
	if err != nil || !done {
		t.Fatalf("128K Warmup = (%t, %v), want (true, nil)", done, err)
	}
	if len(seenInstructions) != 2 ||
		seenInstructions[0] != lingercontext.AssembleWarmupSystemPrompt("META-COMPACT", baseGuides) ||
		seenInstructions[1] != lingercontext.AssembleWarmupSystemPrompt("ALTER-COMPACT", baseGuides) {
		t.Fatalf("128K warmup unexpectedly included skills: %#v", seenInstructions)
	}
	if got := cache.Get(model128K); got != nil {
		t.Fatalf("128K cache = %#v, want nil", got)
	}

	// 6. DisableMicroPrefix=true on 24K omits <skills> and clears pin.
	seedPinnedSkills(cache, model24K, universal)
	runner.DisableMicroPrefix = true
	seenInstructions = nil
	done, err = runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:       "qwen4-24k",
		PiModel:       model24K,
		Engine:        "polystrata",
		ContextTokens: 24 * 1024,
	})
	if err != nil || !done {
		t.Fatalf("DisableMicroPrefix Warmup = (%t, %v), want (true, nil)", done, err)
	}
	if len(seenInstructions) != 2 ||
		seenInstructions[0] != lingercontext.AssembleWarmupSystemPrompt("META-MINIMAL", baseGuides) ||
		seenInstructions[1] != lingercontext.AssembleWarmupSystemPrompt("ALTER-MINIMAL", baseGuides) {
		t.Fatalf("DisableMicroPrefix warmup unexpectedly included skills: %#v", seenInstructions)
	}
	if got := cache.Get(model24K); got != nil {
		t.Fatalf("DisableMicroPrefix cache = %#v, want nil", got)
	}
}

func TestPrefixWarmupRunnerFencesSupersededAndCanceledWarmups(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/conn/static-prefixes/v1" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"version":                          1,
			"marker":                           lingercontext.StaticPrefixEndMarker,
			"compact_max_context_tokens":       128 * 1024,
			"minimal_max_context_tokens":       32 * 1024,
			"local_minimal_max_context_tokens": 64 * 1024,
			"prefixes": map[string]any{
				"meta":      map[string]any{"full": "META-FULL", "compact": "META-COMPACT", "minimal": "META-MINIMAL"},
				"alter_ego": map[string]any{"full": "ALTER-FULL", "compact": "ALTER-COMPACT", "minimal": "ALTER-MINIMAL"},
			},
		})
	}))
	defer server.Close()

	oldViews := t.TempDir()
	writeWarmupSkillFixture(t, filepath.Join(oldViews, "view-1", "workspace"), "old-skill", "Old skill.")
	newViews := t.TempDir()
	writeWarmupSkillFixture(t, filepath.Join(newViews, "view-1", "workspace"), "new-skill", "New skill.")

	const model = "localmodels-lib-qwen4/Qwen4-24K"
	cache := native.NewPinnedMinimalSkillsCache()
	inFirstRun := make(chan struct{})
	releaseFirstRun := make(chan struct{})

	firstRunner := &PrefixWarmupRunner{
		ContentURL: func() string { return server.URL + "/conn" },
		PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
			return lingercontext.ProviderInstallation{ExecutablePath: "/usr/local/bin/pi"}, true
		},
		ManagedMCPExtension: "/opt/tools/pi-mcp.mjs",
		ContextViewsDir:     oldViews,
		PinnedSkills:        cache,
		HTTPClient:          server.Client(),
		RunWarmup: func(context.Context, native.Profile, string, string, string, string, native.StrataPinSpec, json.RawMessage) error {
			select {
			case <-inFirstRun:
			default:
				close(inFirstRun)
			}
			<-releaseFirstRun
			return nil
		},
	}

	firstDone := make(chan error, 1)
	go func() {
		_, err := firstRunner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
			ModelID:       "qwen4",
			PiModel:       model,
			Engine:        "polystrata",
			ContextTokens: 24 * 1024,
		})
		firstDone <- err
	}()
	<-inFirstRun

	// Superseding warmup completes with new-skill before the first finishes.
	secondRunner := &PrefixWarmupRunner{
		ContentURL: func() string { return server.URL + "/conn" },
		PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
			return lingercontext.ProviderInstallation{ExecutablePath: "/usr/local/bin/pi"}, true
		},
		ManagedMCPExtension: "/opt/tools/pi-mcp.mjs",
		ContextViewsDir:     newViews,
		PinnedSkills:        cache,
		HTTPClient:          server.Client(),
		RunWarmup: func(context.Context, native.Profile, string, string, string, string, native.StrataPinSpec, json.RawMessage) error {
			return nil
		},
	}
	if done, err := secondRunner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
		ModelID:       "qwen4",
		PiModel:       model,
		Engine:        "polystrata",
		ContextTokens: 24 * 1024,
	}); err != nil || !done {
		t.Fatalf("second Warmup = (%t, %v)", done, err)
	}

	// Release first warmup; its stale Commit must not overwrite second warmup's pin.
	close(releaseFirstRun)
	if err := <-firstDone; err != nil {
		t.Fatalf("first Warmup err = %v", err)
	}
	wantNew := []native.PiSkillEntry{{Name: "new-skill", Hint: "New skill"}}
	if got := cache.Get(model); !reflect.DeepEqual(got, wantNew) {
		t.Fatalf("superseded warmup overwrote newer pin: got %#v, want %#v", got, wantNew)
	}

	// A warmup whose ctx is canceled while RunWarmup returns nil must NOT commit.
	canceledCtx, cancel := context.WithCancel(t.Context())
	canceledRunner := &PrefixWarmupRunner{
		ContentURL: func() string { return server.URL + "/conn" },
		PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
			return lingercontext.ProviderInstallation{ExecutablePath: "/usr/local/bin/pi"}, true
		},
		ManagedMCPExtension: "/opt/tools/pi-mcp.mjs",
		ContextViewsDir:     oldViews,
		PinnedSkills:        cache,
		HTTPClient:          server.Client(),
		RunWarmup: func(context.Context, native.Profile, string, string, string, string, native.StrataPinSpec, json.RawMessage) error {
			cancel()
			return nil
		},
	}
	done, err := canceledRunner.Warmup(canceledCtx, localmodels.PrefixWarmupTarget{
		ModelID:       "qwen4",
		PiModel:       model,
		Engine:        "polystrata",
		ContextTokens: 24 * 1024,
	})
	if done || !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled Warmup = (%t, %v), want (false, context.Canceled)", done, err)
	}
	if got := cache.Get(model); got != nil {
		t.Fatalf("canceled warmup committed pin: %#v", got)
	}
}

type pinnedSkillsTestViews struct{ root string }

func (v pinnedSkillsTestViews) ValidatedView(context.Context, string, json.RawMessage) (lingercontext.ViewRecord, error) {
	return lingercontext.ViewRecord{WorkspacePath: v.root}, nil
}

type pinnedSkillsFakeCLI struct{}

func (pinnedSkillsFakeCLI) Lookup(string, string) (clicredential.Installation, error) {
	return clicredential.Installation{}, nil
}

type pinnedSkillsLocalModels struct {
	*fakeLocalModels
	effectiveWindow int
	managedPiDir    string
}

func (m *pinnedSkillsLocalModels) PiModelEffectiveContextWindow(piModel string) int {
	if localmodels.NormalizeLocalPiModel(piModel) == "localmodels-lib-qwen4/Qwen4-24K" {
		return m.effectiveWindow
	}
	return 0
}

func (m *pinnedSkillsLocalModels) ManagedPiDirFor(piModel string) string {
	if localmodels.NormalizeLocalPiModel(piModel) == "localmodels-lib-qwen4/Qwen4-24K" {
		return m.managedPiDir
	}
	return ""
}

func TestDaemonApplyPinnedMinimalSkills(t *testing.T) {
	serviceCommand := []string{"/opt/linger/bin/linger-computer", "--config", "/etc/linger/config.json"}
	const (
		toolGuide   = "StaticToolGuide"
		teamHubBin  = "/opt/linger/cli"
		staticPart  = "StaticCoreMinimal"
		directModel = "localmodels-lib-qwen4/Qwen4-24K"
		legacyModel = "localmodels-library/localmodels-lib-qwen4/Qwen4-24K"
	)

	pinned := []native.PiSkillEntry{
		{Name: "alpha", Hint: "Alpha workflow"},
		{Name: "beta", Hint: "Beta workflow"},
		{Name: "gamma", Hint: "Gamma workflow"},
	}
	skillBlock := native.FormatPiMinimalSkillIndex(pinned)

	exactWS := t.TempDir()
	for _, entry := range pinned {
		writeWarmupSkillFixture(t, exactWS, entry.Name, entry.Hint+".")
	}
	supersetWS := t.TempDir()
	for _, entry := range pinned {
		writeWarmupSkillFixture(t, supersetWS, entry.Name, entry.Hint+".")
	}
	extraEntries := []native.PiSkillEntry{
		{Name: "extra-1", Hint: "Extra skill one"},
		{Name: "extra-2", Hint: "Extra skill two"},
	}
	for _, entry := range extraEntries {
		writeWarmupSkillFixture(t, supersetWS, entry.Name, entry.Hint+".")
	}
	wantExtraBlock := native.FormatPiAdditionalSkillIndex(extraEntries)

	missingWS := t.TempDir()
	for _, entry := range pinned[1:] {
		writeWarmupSkillFixture(t, missingWS, entry.Name, entry.Hint+".")
	}

	cache := native.NewPinnedMinimalSkillsCache()
	seedPinnedSkills(cache, directModel, pinned)

	newResolver := func(workspace string, discoveredWindow int) lingercontext.ExecutionResolver {
		return lingercontext.ExecutionResolver{
			ServiceCommand: serviceCommand,
			TeamHubCLIBin:  teamHubBin,
			ToolGuide:      toolGuide,
			CLICredentials: pinnedSkillsFakeCLI{},
			Providers: map[string]lingercontext.ProviderInstallation{
				"pi": {
					Type: "pi", ExecutablePath: "/local/bin/pi", ModelGateway: true, APILink: true,
					DefaultModel: directModel,
					ContextWindows: map[string]int{
						directModel: discoveredWindow,
						legacyModel: discoveredWindow,
					},
				},
			},
			WorkspaceGrants: map[string]lingercontext.WorkspaceGrant{
				"grant-local": {GrantID: "grant-local", TenantID: "tenant-acme", Path: workspace},
			},
			Views: pinnedSkillsTestViews{root: workspace},
			Registrations: map[string]lingercontext.RegistrationBinding{
				"reg-pi": {RegistrationID: "reg-pi", TenantID: "tenant-acme", OwnerActorID: "actor-alice", ProviderType: "pi", Status: registration.StatusOnline},
			},
		}
	}

	guides := append(lingercontext.PiDaemonStaticGuides(serviceCommand, toolGuide, "", true, true, true, false), skillBlock)
	warmup := lingercontext.AssembleWarmupSystemPrompt(staticPart, guides)
	warmupBeforeAnchor := strings.TrimSuffix(warmup, lingercontext.StaticPrefixEndMarker)

	piCmd := protocol.Command{
		TenantID: "tenant-acme", AgentID: "agent-1", RegistrationID: "reg-pi", AssignmentRevision: 1,
		WorkspaceGrantID: "grant-local", RuntimeType: "pi", HostAccess: "trusted",
		ContextViewRef: json.RawMessage(`{"receipt_ref":"receipt-1"}`),
	}
	metaReq := func(model string) json.RawMessage {
		return json.RawMessage(`{
			"kind":"run.start",
			"runtime":{"type":"pi","model":"` + model + `"},
			"session_options":{"thread_name":"Meta","base_instructions":"Agent Persona","developer_instructions":"` + staticPart + `\n\n` + lingercontext.StaticPrefixEndMarker + `\n\nDynamicMeta"},
			"session":{},
			"input":{"type":"text","text":"Hi"}
		}`)
	}
	alterReq := func(model string) json.RawMessage {
		return json.RawMessage(`{
			"kind":"run.start",
			"runtime":{"type":"pi","model":"` + model + `"},
			"session_options":{"thread_name":"AlterEgo","base_instructions":"` + staticPart + `\n\n` + lingercontext.StaticPrefixEndMarker + `\n\nDynamicAlterEgo"},
			"session":{},
			"input":{"type":"text","text":"Hi"}
		}`)
	}

	d := &Daemon{
		pinnedMinimalSkills: cache,
		localModels: &pinnedSkillsLocalModels{
			fakeLocalModels: &fakeLocalModels{},
			effectiveWindow: 24 * 1024,
			managedPiDir:    "/tmp/pi-agent",
		},
	}

	// 1. Meta + AlterEgo exact byte-for-byte prefix alignment with warmup.
	for _, tc := range []struct {
		name string
		req  json.RawMessage
	}{
		{"meta_direct", metaReq(directModel)},
		{"alter_ego_direct", alterReq(directModel)},
		{"meta_legacy_selector", metaReq(legacyModel)},
		{"meta_pi_default", metaReq("pi-default")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			spec, err := newResolver(exactWS, 24*1024).Resolve(t.Context(), piCmd, tc.req)
			if err != nil {
				t.Fatal(err)
			}
			d.applyLocalModelPiProfile(&spec)
			spec.ContextWindow = d.resolveLocalModelContextWindowForSpec(spec)
			d.applyPinnedMinimalSkills(&spec)
			if !spec.SkillsIndexed {
				t.Fatalf("%s: SkillsIndexed = false, want true", tc.name)
			}
			if !strings.HasPrefix(spec.SystemPrompt, warmupBeforeAnchor) {
				t.Fatalf("%s warmup prefix mismatch:\nwarmupBeforeAnchor=%q\nsystemPrompt=%q", tc.name, warmupBeforeAnchor, spec.SystemPrompt)
			}
			if gotStatic := spec.SystemPrompt[:spec.StaticPrefixBytes]; gotStatic != strings.TrimSuffix(warmupBeforeAnchor, "\n\n") {
				t.Fatalf("%s StaticPrefixBytes slice mismatch:\ngot=%q\nwant=%q", tc.name, gotStatic, strings.TrimSuffix(warmupBeforeAnchor, "\n\n"))
			}
			if strings.Contains(spec.SystemPrompt, "<additional-skills>") {
				t.Fatalf("%s unexpectedly added <additional-skills>:\n%s", tc.name, spec.SystemPrompt)
			}
		})
	}

	// 2. Superset agent matches exact warmup prefix and appends <additional-skills> after dynamic tail.
	supersetSpec, err := newResolver(supersetWS, 24*1024).Resolve(t.Context(), piCmd, metaReq(directModel))
	if err != nil {
		t.Fatal(err)
	}
	d.applyLocalModelPiProfile(&supersetSpec)
	supersetSpec.ContextWindow = d.resolveLocalModelContextWindowForSpec(supersetSpec)
	d.applyPinnedMinimalSkills(&supersetSpec)
	if !supersetSpec.SkillsIndexed || !strings.HasPrefix(supersetSpec.SystemPrompt, warmupBeforeAnchor) ||
		!strings.HasSuffix(supersetSpec.SystemPrompt, "\n\nDynamicMeta\n\n"+wantExtraBlock) {
		t.Fatalf("superset mismatch: SkillsIndexed=%t prompt=%q", supersetSpec.SkillsIndexed, supersetSpec.SystemPrompt)
	}

	// 3. Live effective posture reloaded at 128K (while stale discovered ContextWindows is 24K):
	// must NOT inject <skills> or set SkillsIndexed=true.
	reloaded128K := &Daemon{
		pinnedMinimalSkills: cache,
		localModels: &pinnedSkillsLocalModels{
			fakeLocalModels: &fakeLocalModels{},
			effectiveWindow: 128 * 1024,
			managedPiDir:    "/tmp/pi-agent",
		},
	}
	spec128K, err := newResolver(exactWS, 24*1024).Resolve(t.Context(), piCmd, metaReq(directModel))
	if err != nil {
		t.Fatal(err)
	}
	reloaded128K.applyLocalModelPiProfile(&spec128K)
	spec128K.ContextWindow = reloaded128K.resolveLocalModelContextWindowForSpec(spec128K)
	reloaded128K.applyPinnedMinimalSkills(&spec128K)
	if spec128K.ContextWindow != 128*1024 || spec128K.SkillsIndexed || strings.Contains(spec128K.SystemPrompt, "<skills>") {
		t.Fatalf("128K live posture should not inject minimal skills: ContextWindow=%d SkillsIndexed=%t prompt=%q",
			spec128K.ContextWindow, spec128K.SkillsIndexed, spec128K.SystemPrompt)
	}

	// 3b. Omitted or "pi-default" model resolves live effective context window via DefaultModel.
	for _, selector := range []string{"pi-default", ""} {
		specDefault128K, err := newResolver(exactWS, 24*1024).Resolve(t.Context(), piCmd, metaReq(selector))
		if err != nil {
			t.Fatal(err)
		}
		reloaded128K.applyLocalModelPiProfile(&specDefault128K)
		specDefault128K.ContextWindow = reloaded128K.resolveLocalModelContextWindowForSpec(specDefault128K)
		reloaded128K.applyPinnedMinimalSkills(&specDefault128K)
		if specDefault128K.ContextWindow != 128*1024 || specDefault128K.SkillsIndexed || strings.Contains(specDefault128K.SystemPrompt, "<skills>") {
			t.Fatalf("selector=%q 128K live posture should resolve via DefaultModel and skip minimal skills: ContextWindow=%d SkillsIndexed=%t",
				selector, specDefault128K.ContextWindow, specDefault128K.SkillsIndexed)
		}
	}

	// 4. DisableMicroPrefix=true on 24K skips pinned minimal skills cleanly.
	disabledDaemon := &Daemon{
		pinnedMinimalSkills: cache,
		localModels: &pinnedSkillsLocalModels{
			fakeLocalModels: &fakeLocalModels{},
			effectiveWindow: 24 * 1024,
			managedPiDir:    "/tmp/pi-agent",
		},
	}
	disabledDaemon.executor.DisableMicroPrefix = true
	specDisabled, err := newResolver(exactWS, 24*1024).Resolve(t.Context(), piCmd, metaReq(directModel))
	if err != nil {
		t.Fatal(err)
	}
	disabledDaemon.applyLocalModelPiProfile(&specDisabled)
	specDisabled.ContextWindow = disabledDaemon.resolveLocalModelContextWindowForSpec(specDisabled)
	disabledDaemon.applyPinnedMinimalSkills(&specDisabled)
	if specDisabled.SkillsIndexed || strings.Contains(specDisabled.SystemPrompt, "<skills>") {
		t.Fatalf("DisableMicroPrefix=true on 24K should skip pinned skills: SkillsIndexed=%t prompt=%q",
			specDisabled.SkillsIndexed, specDisabled.SystemPrompt)
	}

	// 5. Missing skill falls back cleanly without setting SkillsIndexed.
	missingSpec, err := newResolver(missingWS, 24*1024).Resolve(t.Context(), piCmd, metaReq(directModel))
	if err != nil {
		t.Fatal(err)
	}
	d.applyLocalModelPiProfile(&missingSpec)
	missingSpec.ContextWindow = d.resolveLocalModelContextWindowForSpec(missingSpec)
	d.applyPinnedMinimalSkills(&missingSpec)
	if missingSpec.SkillsIndexed || strings.Contains(missingSpec.SystemPrompt, "<skills>") {
		t.Fatalf("missing skill should fall back: SkillsIndexed=%t prompt=%q", missingSpec.SkillsIndexed, missingSpec.SystemPrompt)
	}

	// 6. Concurrent warmup updating PinnedMinimalSkillsCache while authorityRevision
	// bumps during MCP preparation never trips operationPreparationFingerprint.
	resolver := newResolver(exactWS, 24*1024)
	cache.InvalidateAll()
	initialSpec, err := resolver.Resolve(t.Context(), piCmd, metaReq(legacyModel))
	if err != nil {
		t.Fatal(err)
	}
	seedPinnedSkills(cache, directModel, pinned)
	recheckedSpec, err := resolver.Resolve(t.Context(), piCmd, metaReq(legacyModel))
	if err != nil {
		t.Fatal(err)
	}
	wantSpec := bindOperationSpec(piCmd, initialSpec)
	d.applyLocalModelPiProfile(&wantSpec)
	gotSpec := bindOperationSpec(piCmd, recheckedSpec)
	d.applyLocalModelPiProfile(&gotSpec)
	wantFP, err := operationPreparationFingerprint(wantSpec)
	if err != nil {
		t.Fatal(err)
	}
	gotFP, err := operationPreparationFingerprint(gotSpec)
	if err != nil {
		t.Fatal(err)
	}
	if wantFP != gotFP {
		t.Fatalf("concurrent warmup changed preparation fingerprint: want=%s got=%s", wantFP, gotFP)
	}
	wantSpec.ContextWindow = d.resolveLocalModelContextWindowForSpec(wantSpec)
	d.applyPinnedMinimalSkills(&wantSpec)
	if !wantSpec.SkillsIndexed || !strings.HasPrefix(wantSpec.SystemPrompt, warmupBeforeAnchor) {
		t.Fatalf("post-fingerprint applyPinnedMinimalSkills failed: SkillsIndexed=%t prompt=%q", wantSpec.SkillsIndexed, wantSpec.SystemPrompt)
	}

	// 7. reuseOrApplyPinnedMinimalSkills reuses pre-admission result without
	// re-walking .agents/skills, and falls back cleanly when ContextWindow changes.
	reuseWS := t.TempDir()
	for _, entry := range pinned {
		writeWarmupSkillFixture(t, reuseWS, entry.Name, entry.Hint+".")
	}
	baseSpec, err := newResolver(reuseWS, 24*1024).Resolve(t.Context(), piCmd, metaReq(directModel))
	if err != nil {
		t.Fatal(err)
	}
	d.applyLocalModelPiProfile(&baseSpec)
	baseSpec.ContextWindow = d.resolveLocalModelContextWindowForSpec(baseSpec)

	preparedSpec := baseSpec
	prePinnedPrompt := preparedSpec.SystemPrompt
	prePinnedStaticBytes := preparedSpec.StaticPrefixBytes
	d.applyPinnedMinimalSkills(&preparedSpec)
	if !preparedSpec.SkillsIndexed {
		t.Fatal("preparedSpec was not indexed")
	}

	// Remove .agents/skills to prove the unchanged-input path performs zero disk I/O.
	if err := os.RemoveAll(filepath.Join(reuseWS, ".agents")); err != nil {
		t.Fatal(err)
	}
	reusedSpec := baseSpec
	d.reuseOrApplyPinnedMinimalSkills(&reusedSpec, preparedSpec, prePinnedPrompt, prePinnedStaticBytes)
	if !reusedSpec.SkillsIndexed ||
		reusedSpec.SystemPrompt != preparedSpec.SystemPrompt ||
		reusedSpec.StaticPrefixBytes != preparedSpec.StaticPrefixBytes {
		t.Fatalf("reuseOrApplyPinnedMinimalSkills did not reuse pre-admission result: indexed=%t staticBytes=%d",
			reusedSpec.SkillsIndexed, reusedSpec.StaticPrefixBytes)
	}
	if strings.Count(reusedSpec.SystemPrompt, "<skills>") != 1 {
		t.Fatalf("reused prompt double-indexed <skills>:\n%s", reusedSpec.SystemPrompt)
	}

	// Changing ContextWindow to 128K must bypass stale reuse and skip minimal skills.
	grownSpec := baseSpec
	grownSpec.ContextWindow = 128 * 1024
	d.reuseOrApplyPinnedMinimalSkills(&grownSpec, preparedSpec, prePinnedPrompt, prePinnedStaticBytes)
	if grownSpec.SkillsIndexed || strings.Contains(grownSpec.SystemPrompt, "<skills>") {
		t.Fatalf("128K ContextWindow change reused stale minimal skills: indexed=%t prompt=%q",
			grownSpec.SkillsIndexed, grownSpec.SystemPrompt)
	}

	// Conversely, shrinking from 128K (unindexed) to 24K falls back to applyPinnedMinimalSkills.
	for _, entry := range pinned {
		writeWarmupSkillFixture(t, reuseWS, entry.Name, entry.Hint+".")
	}
	prepared128K := baseSpec
	prepared128K.ContextWindow = 128 * 1024
	d.applyPinnedMinimalSkills(&prepared128K)
	shrunkSpec := baseSpec
	shrunkSpec.ContextWindow = 24 * 1024
	d.reuseOrApplyPinnedMinimalSkills(&shrunkSpec, prepared128K, prePinnedPrompt, prePinnedStaticBytes)
	if !shrunkSpec.SkillsIndexed || !strings.HasPrefix(shrunkSpec.SystemPrompt, warmupBeforeAnchor) {
		t.Fatalf("24K fallback did not index minimal skills: indexed=%t prompt=%q",
			shrunkSpec.SkillsIndexed, shrunkSpec.SystemPrompt)
	}
}

func TestPrefixWarmupPreservesPersistedPinOnFetchErrorAndCommitsBeforeDiskEfforts(t *testing.T) {
	const model = "localmodels-lib-qwen4/Qwen4-24K"

	t.Run("transient HTTP 500 preserves persisted pin while 404 invalidates it", func(t *testing.T) {
		persistPath := filepath.Join(t.TempDir(), "state", "pinned-minimal-skills.json")
		cache := native.NewPinnedMinimalSkillsCacheWithPath(persistPath)
		existing := []native.PiSkillEntry{{Name: "persisted-skill", Hint: "Still valid in RAM"}}
		seedPinnedSkills(cache, model, existing)

		var statusCode atomic.Int32
		statusCode.Store(http.StatusInternalServerError)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(int(statusCode.Load()))
		}))
		defer server.Close()

		runner := &PrefixWarmupRunner{
			ContentURL: func() string { return server.URL },
			PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
				return lingercontext.ProviderInstallation{ExecutablePath: "/usr/bin/pi"}, true
			},
			ManagedMCPExtension: "/tmp/linger-mcp.js",
			PinnedSkills:        cache,
			HTTPClient:          server.Client(),
		}

		done, err := runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
			ModelID:       "qwen4",
			PiModel:       model,
			Engine:        "polystrata",
			ContextTokens: 24 * 1024,
		})
		if done || err == nil {
			t.Fatalf("HTTP 500 Warmup = (%t, %v), want (false, error)", done, err)
		}
		if got := cache.Get(model); !reflect.DeepEqual(got, existing) {
			t.Fatalf("HTTP 500 wiped in-memory persisted pin: got=%#v want=%#v", got, existing)
		}
		reloaded := native.NewPinnedMinimalSkillsCacheWithPath(persistPath)
		if got := reloaded.Get(model); !reflect.DeepEqual(got, existing) {
			t.Fatalf("HTTP 500 wiped on-disk persisted pin: got=%#v want=%#v", got, existing)
		}

		statusCode.Store(http.StatusNotFound)
		done, err = runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
			ModelID:       "qwen4",
			PiModel:       model,
			Engine:        "polystrata",
			ContextTokens: 24 * 1024,
		})
		if !done || err != nil {
			t.Fatalf("HTTP 404 Warmup = (%t, %v), want (true, nil)", done, err)
		}
		if got := cache.Get(model); got != nil {
			t.Fatalf("HTTP 404 did not invalidate pin: %#v", got)
		}
	})

	t.Run("RAM pins commit before diskEfforts and survive disk-effort cancellation", func(t *testing.T) {
		viewsDir := t.TempDir()
		wantPinned := []native.PiSkillEntry{
			{Name: "common-a", Hint: "Shared skill alpha"},
			{Name: "common-b", Hint: "Shared skill beta"},
			{Name: "common-c", Hint: "Shared skill gamma"},
		}
		for _, view := range []string{"view-1", "view-2"} {
			for _, entry := range wantPinned {
				writeWarmupSkillFixture(t, filepath.Join(viewsDir, view, "workspace"), entry.Name, entry.Hint+".")
			}
		}

		persistPath := filepath.Join(t.TempDir(), "state", "pinned-minimal-skills.json")
		cache := native.NewPinnedMinimalSkillsCacheWithPath(persistPath)

		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"version":                          1,
				"marker":                           lingercontext.StaticPrefixEndMarker,
				"minimal_max_context_tokens":       16 * 1024,
				"local_minimal_max_context_tokens": 64 * 1024,
				"compact_max_context_tokens":       128 * 1024,
				"prefixes": map[string]any{
					"meta":      map[string]any{"full": "M-Full", "compact": "M-Compact", "minimal": "M-Min"},
					"alter_ego": map[string]any{"full": "A-Full", "compact": "A-Compact", "minimal": "A-Min"},
				},
			})
		}))
		defer server.Close()

		warmupCtx, cancelWarmup := context.WithCancel(t.Context())
		defer cancelWarmup()

		var seenDuringDisk []native.PiSkillEntry
		runner := &PrefixWarmupRunner{
			ContentURL: func() string { return server.URL },
			PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
				return lingercontext.ProviderInstallation{ExecutablePath: "/usr/bin/pi"}, true
			},
			ManagedMCPExtension: "/tmp/linger-mcp.js",
			ContextViewsDir:     viewsDir,
			PinnedSkills:        cache,
			HTTPClient:          server.Client(),
			ProbeEffortMeta: func(context.Context, localmodels.PrefixWarmupTarget) localmodels.PolyStrataReasoningEffortMeta {
				return localmodels.PolyStrataReasoningEffortMeta{
					EffortPosition:   "start",
					DefaultEffort:    "low",
					SupportedEfforts: []string{"low", "high"},
				}
			},
			RunWarmup: func(ctx context.Context, _ native.Profile, _, _, _, _ string, pin native.StrataPinSpec, _ json.RawMessage) error {
				if pin.Resident == "disk" {
					seenDuringDisk = cache.Get(model)
					cancelWarmup()
					return ctx.Err()
				}
				return nil
			},
		}

		done, err := runner.Warmup(warmupCtx, localmodels.PrefixWarmupTarget{
			ModelID:       "qwen4",
			PiModel:       model,
			Engine:        "polystrata",
			ContextTokens: 24 * 1024,
			Efforts:       []string{"low", "high"},
			DefaultEffort: "low",
		})
		if done || !errors.Is(err, context.Canceled) {
			t.Fatalf("disk-canceled Warmup = (%t, %v), want (false, context.Canceled)", done, err)
		}
		if !reflect.DeepEqual(seenDuringDisk, wantPinned) {
			t.Fatalf("RAM pin not committed before diskEfforts started: got=%#v want=%#v", seenDuringDisk, wantPinned)
		}
		if got := cache.Get(model); !reflect.DeepEqual(got, wantPinned) {
			t.Fatalf("disk-effort cancellation discarded RAM pin in memory: got=%#v want=%#v", got, wantPinned)
		}
		reloaded := native.NewPinnedMinimalSkillsCacheWithPath(persistPath)
		if got := reloaded.Get(model); !reflect.DeepEqual(got, wantPinned) {
			t.Fatalf("disk-effort cancellation discarded RAM pin on disk: got=%#v want=%#v", got, wantPinned)
		}
	})
}

func TestPinnedMinimalSkillsSurvivesCleanCloseAndEvictsWhenUnavailable(t *testing.T) {
	persistPath := filepath.Join(t.TempDir(), "state", "pinned-minimal-skills.json")

	const localPiModel = "localmodels-lib-qwen4/Qwen4-24K"
	localEntries := []native.PiSkillEntry{{Name: "local-skill", Hint: "Local hint"}}

	cache := native.NewPinnedMinimalSkillsCacheWithPath(persistPath)
	seedPinnedSkills(cache, localPiModel, localEntries)

	invalidate := func(piModel string) {
		if piModel == "" {
			cache.InvalidateAll()
			return
		}
		cache.Invalidate(piModel)
	}
	lib := localmodels.New(localmodels.Options{
		OnPrefixWarmupInvalidated: invalidate,
	})

	// Clean Daemon shutdown must preserve persisted pins on disk while local
	// PolyStrata engines remain running.
	lib.Close()

	reloaded := native.NewPinnedMinimalSkillsCacheWithPath(persistPath)
	if got := reloaded.Get(localPiModel); !reflect.DeepEqual(got, localEntries) {
		t.Fatalf("local pin lost across clean Close: got=%#v want=%#v", got, localEntries)
	}

	// A Refresh reporting an unavailable localmodels library evicts stale pins
	// from both memory and disk.
	lib2 := localmodels.New(localmodels.Options{
		OnPrefixWarmupInvalidated: func(piModel string) {
			if piModel == "" {
				reloaded.InvalidateAll()
				return
			}
			reloaded.Invalidate(piModel)
		},
	})
	defer lib2.Close()
	_ = lib2.Refresh(t.Context())

	reloadedAfterUnavailable := native.NewPinnedMinimalSkillsCacheWithPath(persistPath)
	if got := reloadedAfterUnavailable.Get(localPiModel); got != nil {
		t.Fatalf("local pin survived unavailable Refresh: %#v", got)
	}
}

func TestPrepareRoomPrefixWarmupTargetAlignsPinnedMinimalSkills(t *testing.T) {
	serviceCommand := []string{"/opt/linger/bin/linger-computer", "--config", "/etc/linger/config.json"}
	const (
		toolGuide  = "StaticToolGuide"
		teamHubBin = "/opt/linger/cli"
		staticPart = "StaticCoreMinimal"
		model64K   = "localmodels-lib-qwen4/Qwen4-64K"
	)

	pinned := []native.PiSkillEntry{
		{Name: "alpha", Hint: "Alpha workflow"},
		{Name: "beta", Hint: "Beta workflow"},
		{Name: "gamma", Hint: "Gamma workflow"},
	}
	extraEntries := []native.PiSkillEntry{
		{Name: "extra-1", Hint: "Extra skill one"},
		{Name: "extra-2", Hint: "Extra skill two"},
	}
	skillBlock := native.FormatPiMinimalSkillIndex(pinned)
	wantExtraBlock := native.FormatPiAdditionalSkillIndex(extraEntries)

	exactWS := t.TempDir()
	for _, entry := range pinned {
		writeWarmupSkillFixture(t, exactWS, entry.Name, entry.Hint+".")
	}
	supersetWS := t.TempDir()
	for _, entry := range pinned {
		writeWarmupSkillFixture(t, supersetWS, entry.Name, entry.Hint+".")
	}
	for _, entry := range extraEntries {
		writeWarmupSkillFixture(t, supersetWS, entry.Name, entry.Hint+".")
	}

	cache := native.NewPinnedMinimalSkillsCache()
	seedPinnedSkills(cache, model64K, pinned)

	newResolver := func(workspace string) lingercontext.ExecutionResolver {
		return lingercontext.ExecutionResolver{
			ServiceCommand: serviceCommand,
			TeamHubCLIBin:  teamHubBin,
			ToolGuide:      toolGuide,
			CLICredentials: pinnedSkillsFakeCLI{},
			Providers: map[string]lingercontext.ProviderInstallation{
				"pi": {
					Type: "pi", ExecutablePath: "/local/bin/pi", ModelGateway: true, APILink: true,
					DefaultModel:   model64K,
					ContextWindows: map[string]int{model64K: 64 * 1024},
				},
			},
			WorkspaceGrants: map[string]lingercontext.WorkspaceGrant{
				"grant-local": {GrantID: "grant-local", TenantID: "tenant-acme", Path: workspace},
			},
			Views: pinnedSkillsTestViews{root: workspace},
			Registrations: map[string]lingercontext.RegistrationBinding{
				"reg-pi": {RegistrationID: "reg-pi", TenantID: "tenant-acme", OwnerActorID: "actor-alice", ProviderType: "pi", Status: registration.StatusOnline},
			},
		}
	}

	guides := append(lingercontext.PiDaemonStaticGuides(serviceCommand, toolGuide, "", true, true, true, false), skillBlock)
	warmup := lingercontext.AssembleWarmupSystemPrompt(staticPart, guides)
	warmupBeforeAnchor := strings.TrimSuffix(warmup, lingercontext.StaticPrefixEndMarker)

	cmd := protocol.Command{
		TenantID:            "tenant-acme",
		AgentID:             "agent-1",
		RegistrationID:      "reg-pi",
		AssignmentRevision:  1,
		WorkspaceGrantID:    "grant-local",
		RuntimeType:         "pi",
		HostAccess:          "trusted",
		ExecutionContextKey: `["meta","agent-1","room","room-64k"]`,
		ContextViewRef:      json.RawMessage(`{"receipt_ref":"receipt-1"}`),
	}
	reqPayload := json.RawMessage(`{
		"kind":"run.start",
		"runtime":{"type":"pi","model":"` + model64K + `"},
		"session_options":{"thread_name":"Meta","base_instructions":"Agent Persona","developer_instructions":"` + staticPart + `\n\n` + lingercontext.StaticPrefixEndMarker + `\n\nDynamicMeta"},
		"session":{},
		"input":{"type":"text","text":"Hi"}
	}`)

	d := &Daemon{
		executor:            provider.Executor{RuntimeHomeRoot: t.TempDir()},
		pinnedMinimalSkills: cache,
	}

	for _, tc := range []struct {
		name           string
		workspace      string
		wantAdditional bool
	}{
		{name: "exact_pinned_skills", workspace: exactWS, wantAdditional: false},
		{name: "superset_extra_skills", workspace: supersetWS, wantAdditional: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			resolved, err := newResolver(tc.workspace).Resolve(t.Context(), cmd, reqPayload)
			if err != nil {
				t.Fatal(err)
			}
			resolved = bindOperationSpec(cmd, resolved)
			resolved.LocalEngine = "polystrata"
			resolved.CreateProviderSessionID = "sess-cold-64k"
			if resolved.StaticPrefixBytes <= 0 {
				t.Fatalf("StaticPrefixBytes = %d, want > 0", resolved.StaticPrefixBytes)
			}

			expected := resolved
			d.applyPinnedMinimalSkills(&expected)
			if !expected.SkillsIndexed {
				t.Fatal("applyPinnedMinimalSkills did not set SkillsIndexed")
			}

			for _, variant := range []struct {
				label string
				spec  provider.OperationSpec
			}{
				{label: "raw_spec", spec: resolved},
				{label: "pre_indexed_spec", spec: expected},
			} {
				t.Run(variant.label, func(t *testing.T) {
					target, ok := d.prepareRoomPrefixWarmupTarget(cmd, variant.spec)
					if !ok {
						t.Fatal("prepareRoomPrefixWarmupTarget returned ok=false, want true")
					}
					if target.req.SkillsDir != "" {
						t.Fatalf("SkillsDir = %q, want empty in minimal skill index mode", target.req.SkillsDir)
					}
					if !target.spec.SkillsIndexed {
						t.Fatal("target.spec.SkillsIndexed = false, want true")
					}
					if target.req.SystemPrompt != expected.SystemPrompt {
						t.Fatalf("Layer-2 SystemPrompt mismatch with applyPinnedMinimalSkills:\ngot=%q\nwant=%q",
							target.req.SystemPrompt, expected.SystemPrompt)
					}
					if !strings.HasPrefix(target.req.SystemPrompt, warmupBeforeAnchor) {
						t.Fatalf("Layer-2 SystemPrompt does not align <skills> before StaticPrefixEndMarker:\nwarmupBeforeAnchor=%q\ngot=%q",
							warmupBeforeAnchor, target.req.SystemPrompt)
					}
					if count := strings.Count(target.req.SystemPrompt, "<skills>"); count != 1 {
						t.Fatalf("<skills> count = %d, want 1 (no tail duplication):\n%s", count, target.req.SystemPrompt)
					}
					if tc.wantAdditional {
						if count := strings.Count(target.req.SystemPrompt, "<additional-skills>"); count != 1 {
							t.Fatalf("<additional-skills> count = %d, want 1:\n%s", count, target.req.SystemPrompt)
						}
						if !strings.HasSuffix(target.req.SystemPrompt, "\n\nDynamicMeta\n\n"+wantExtraBlock) {
							t.Fatalf("superset Layer-2 prompt did not append <additional-skills> at tail:\n%q", target.req.SystemPrompt)
						}
					} else if strings.Contains(target.req.SystemPrompt, "<additional-skills>") {
						t.Fatalf("exact Layer-2 prompt unexpectedly contained <additional-skills>:\n%s", target.req.SystemPrompt)
					}
				})
			}
		})
	}
}

func TestPrefixWarmupCancelBeforeClearIfGenAndSuperseded404(t *testing.T) {
	const model = "localmodels-lib-qwen4/Qwen4-24K"

	t.Run("canceling ctx before ClearIfGen preserves persisted pin without calling RunWarmup", func(t *testing.T) {
		persistPath := filepath.Join(t.TempDir(), "state", "pinned-minimal-skills.json")
		cache := native.NewPinnedMinimalSkillsCacheWithPath(persistPath)
		existing := []native.PiSkillEntry{{Name: "persisted-skill", Hint: "Still valid across restart"}}
		seedPinnedSkills(cache, model, existing)

		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"version":                          1,
				"marker":                           lingercontext.StaticPrefixEndMarker,
				"minimal_max_context_tokens":       16 * 1024,
				"local_minimal_max_context_tokens": 64 * 1024,
				"compact_max_context_tokens":       128 * 1024,
				"prefixes": map[string]any{
					"meta":      map[string]any{"full": "M-Full", "compact": "M-Compact", "minimal": "M-Min"},
					"alter_ego": map[string]any{"full": "A-Full", "compact": "A-Compact", "minimal": "A-Min"},
				},
			})
		}))
		defer server.Close()

		warmupCtx, cancelWarmup := context.WithCancel(t.Context())
		defer cancelWarmup()

		var runCalls atomic.Int32
		runner := &PrefixWarmupRunner{
			ContentURL: func() string { return server.URL },
			PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
				return lingercontext.ProviderInstallation{ExecutablePath: "/usr/bin/pi"}, true
			},
			ManagedMCPExtension: "/tmp/linger-mcp.js",
			PinnedSkills:        cache,
			HTTPClient:          server.Client(),
			WarmupMCPServers: func(context.Context) (json.RawMessage, func(), error) {
				cancelWarmup()
				return nil, nil, nil
			},
			RunWarmup: func(context.Context, native.Profile, string, string, string, string, native.StrataPinSpec, json.RawMessage) error {
				runCalls.Add(1)
				return nil
			},
		}

		done, err := runner.Warmup(warmupCtx, localmodels.PrefixWarmupTarget{
			ModelID:       "qwen4",
			PiModel:       model,
			Engine:        "polystrata",
			ContextTokens: 24 * 1024,
		})
		if done || !errors.Is(err, context.Canceled) {
			t.Fatalf("canceled Warmup = (%t, %v), want (false, context.Canceled)", done, err)
		}
		if runCalls.Load() != 0 {
			t.Fatalf("RunWarmup calls = %d, want 0", runCalls.Load())
		}
		if got := cache.Get(model); !reflect.DeepEqual(got, existing) {
			t.Fatalf("in-memory persisted pin wiped on cancel before ClearIfGen: got=%#v want=%#v", got, existing)
		}
		reloaded := native.NewPinnedMinimalSkillsCacheWithPath(persistPath)
		if got := reloaded.Get(model); !reflect.DeepEqual(got, existing) {
			t.Fatalf("on-disk persisted pin wiped on cancel before ClearIfGen: got=%#v want=%#v", got, existing)
		}
	})

	t.Run("superseded HTTP 404 uses ClearIfGen and does not wipe a newer committed pin", func(t *testing.T) {
		persistPath := filepath.Join(t.TempDir(), "state", "pinned-minimal-skills.json")
		cache := native.NewPinnedMinimalSkillsCacheWithPath(persistPath)

		reqStarted := make(chan struct{})
		release404 := make(chan struct{})
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			close(reqStarted)
			<-release404
			http.NotFound(w, r)
		}))
		defer server.Close()

		runner := &PrefixWarmupRunner{
			ContentURL: func() string { return server.URL },
			PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
				return lingercontext.ProviderInstallation{ExecutablePath: "/usr/bin/pi"}, true
			},
			ManagedMCPExtension: "/tmp/linger-mcp.js",
			PinnedSkills:        cache,
			HTTPClient:          server.Client(),
		}

		type warmupResult struct {
			done bool
			err  error
		}
		resCh := make(chan warmupResult, 1)
		go func() {
			done, err := runner.Warmup(t.Context(), localmodels.PrefixWarmupTarget{
				ModelID:       "qwen4",
				PiModel:       model,
				Engine:        "polystrata",
				ContextTokens: 24 * 1024,
			})
			resCh <- warmupResult{done: done, err: err}
		}()

		<-reqStarted
		// A newer generation reserves and commits before the older 404 returns.
		newerEntries := []native.PiSkillEntry{{Name: "newer-skill", Hint: "Committed by newer generation"}}
		seedPinnedSkills(cache, model, newerEntries)

		close(release404)
		res := <-resCh
		if !res.done || res.err != nil {
			t.Fatalf("superseded 404 Warmup = (%t, %v), want (true, nil)", res.done, res.err)
		}
		if got := cache.Get(model); !reflect.DeepEqual(got, newerEntries) {
			t.Fatalf("superseded 404 wiped newer pin in memory: got=%#v want=%#v", got, newerEntries)
		}
		reloaded := native.NewPinnedMinimalSkillsCacheWithPath(persistPath)
		if got := reloaded.Get(model); !reflect.DeepEqual(got, newerEntries) {
			t.Fatalf("superseded 404 wiped newer pin on disk: got=%#v want=%#v", got, newerEntries)
		}
	})

	t.Run("already-canceled ctx returns before calling Reserve", func(t *testing.T) {
		cache := native.NewPinnedMinimalSkillsCache()
		existingGen := cache.Reserve(model)

		canceledCtx, cancel := context.WithCancel(t.Context())
		cancel()

		runner := &PrefixWarmupRunner{
			ContentURL: func() string { return "http://127.0.0.1:1" },
			PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
				return lingercontext.ProviderInstallation{ExecutablePath: "/usr/bin/pi"}, true
			},
			ManagedMCPExtension: "/tmp/linger-mcp.js",
			PinnedSkills:        cache,
		}
		done, err := runner.Warmup(canceledCtx, localmodels.PrefixWarmupTarget{
			ModelID:       "qwen4",
			PiModel:       model,
			Engine:        "polystrata",
			ContextTokens: 24 * 1024,
		})
		if done || !errors.Is(err, context.Canceled) {
			t.Fatalf("already-canceled Warmup = (%t, %v), want (false, context.Canceled)", done, err)
		}
		// If Warmup had called Reserve, existingGen would be invalidated.
		want := []native.PiSkillEntry{{Name: "active-gen-skill", Hint: "Still owned by existingGen"}}
		if !cache.Commit(model, existingGen, want) {
			t.Fatal("already-canceled Warmup bumped generation via Reserve")
		}
		if got := cache.Get(model); !reflect.DeepEqual(got, want) {
			t.Fatalf("cache.Get = %#v, want %#v", got, want)
		}
	})
}
