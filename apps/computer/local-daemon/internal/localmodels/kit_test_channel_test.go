package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

func TestKitTestChannelPolicyAndNormalization(t *testing.T) {
	for _, raw := range []string{"test", "TEST", " Test "} {
		got, ok := NormalizeKitChannel(raw)
		if !ok || got != KitChannelTest {
			t.Fatalf("NormalizeKitChannel(%q) = (%q, %v), want (%q, true)", raw, got, ok, KitChannelTest)
		}
		if persisted, okPersisted := NormalizePersistedKitChannel(raw); okPersisted || persisted != "" {
			t.Fatalf("NormalizePersistedKitChannel(%q) = (%q, %v), want (\"\", false)", raw, persisted, okPersisted)
		}
		allowed := AllowedChannelsForPolicy(raw)
		if !slices.Equal(allowed, []string{KitChannelTest}) {
			t.Fatalf("AllowedChannelsForPolicy(%q) = %v, want [test]", raw, allowed)
		}
	}
	if got, ok := NormalizePersistedKitChannel("next"); !ok || got != KitChannelNext {
		t.Fatalf("NormalizePersistedKitChannel(next) = (%q, %v), want (next, true)", got, ok)
	}
	if got, ok := NormalizePersistedKitChannel("stable"); !ok || got != KitChannelStable {
		t.Fatalf("NormalizePersistedKitChannel(stable) = (%q, %v), want (stable, true)", got, ok)
	}

	if got := UnrecognizedKitUpdateChannelEnv(nil); got != "" {
		t.Fatalf("UnrecognizedKitUpdateChannelEnv(nil) = %q, want empty", got)
	}
	if got := UnrecognizedKitUpdateChannelEnv(map[string]string{EnvLocalModelsUpdateChannel: "test"}); got != "" {
		t.Fatalf("UnrecognizedKitUpdateChannelEnv(test) = %q, want empty", got)
	}
	if got := UnrecognizedKitUpdateChannelEnv(map[string]string{EnvLocalModelsUpdateChannel: " bogus "}); got != "bogus" {
		t.Fatalf("UnrecognizedKitUpdateChannelEnv(bogus) = %q, want bogus", got)
	}

	// LINGER_LOCALMODELS_UPDATE_CHANNEL=test overrides Desktop channel and configured channel.
	if got := ResolveConfiguredKitChannel("stable", map[string]string{
		EnvDesktopUpdateChannel:     "canary",
		EnvLocalModelsUpdateChannel: "test",
	}); got != KitChannelTest {
		t.Fatalf("ResolveConfiguredKitChannel explicit test env = %q, want test", got)
	}

	// LINGER_UPDATE_CHANNEL=test must fail closed to stable (test is localmodels-only).
	if got := ResolveConfiguredKitChannel("next", map[string]string{
		EnvDesktopUpdateChannel: "test",
	}); got != KitChannelStable {
		t.Fatalf("ResolveConfiguredKitChannel desktop env test must fail closed to stable, got %q", got)
	}

	// Invalid LINGER_LOCALMODELS_UPDATE_CHANNEL fails closed to stable.
	if got := ResolveConfiguredKitChannel("test", map[string]string{
		EnvLocalModelsUpdateChannel: "nightly",
	}); got != KitChannelStable {
		t.Fatalf("ResolveConfiguredKitChannel invalid env must fail closed to stable, got %q", got)
	}

	// Test policy accepts test channel for prerelease and formal versions on any baseline,
	// and rejects stable/next; stable/next policies reject test.
	for _, ver := range []string{"0.2.7.dev1", "0.2.7rc1", "0.2.7-test.1", "0.2.7"} {
		for _, base := range []string{"", "0.2.6", "0.2.6.dev5"} {
			if !IsChannelAllowedForPolicy(KitChannelTest, ver, base, KitChannelTest) {
				t.Fatalf("expected test policy to allow test version %q over %q", ver, base)
			}
			if IsChannelAllowedForPolicy(KitChannelTest, ver, base, KitChannelStable) {
				t.Fatalf("default stable policy must reject test version %q over %q", ver, base)
			}
			if IsChannelAllowedForPolicy(KitChannelTest, ver, base, KitChannelNext) {
				t.Fatalf("next policy must reject test version %q over %q", ver, base)
			}
		}
	}
	if IsChannelAllowedForPolicy(KitChannelStable, "0.2.7", "0.2.6", KitChannelTest) {
		t.Fatal("test policy must reject stable channel manifests")
	}
	if IsChannelAllowedForPolicy(KitChannelNext, "0.2.7rc1", "0.2.6", KitChannelTest) {
		t.Fatal("test policy must reject next channel manifests")
	}
}

func TestKitUpdaterTestChannelExclusiveResolutionAndPrereleases(t *testing.T) {
	versions := []string{"0.2.7.dev1", "0.2.7rc1", "0.2.7-test.1"}
	for _, ver := range versions {
		t.Run(ver, func(t *testing.T) {
			env := setupKitUpdaterTestEnv(t, "0.2.6")
			rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
			kit := buildRunnableV2ThinKitArchive(t, ver, strings.Repeat("a", 40), rt, fakeKitPythonConfig{})
			rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelTest, 600, kit, nil)

			var mu sync.Mutex
			var requestedPaths []string
			ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				requestedPaths = append(requestedPaths, r.URL.Path)
				mu.Unlock()
				switch r.URL.Path {
				case "/cli/localmodels/channels/v4/test/manifest.json":
					_, _ = w.Write(rawManifest)
				case "/cli/localmodels/channels/v4/test/manifest.json.sig":
					_, _ = w.Write([]byte(sig))
				default:
					http.NotFound(w, r)
				}
			}))
			defer ts.Close()

			var logBuf bytes.Buffer
			logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
			updater := NewKitUpdater(KitUpdaterOptions{
				ToolHandle:         env.handle,
				BundledTool:        env.bundled,
				ToolsRoot:          env.toolsRoot,
				StateDirectory:     env.stateDir,
				BaseDirectory:      env.baseDir,
				ComputerID:         "comp-test-channel",
				LingerVersion:      "0.2.8",
				DaemonVersion:      "0.90.0",
				Environment:        map[string]string{EnvLocalModelsUpdateChannel: KitChannelTest},
				PublicKeys:         env.signer.publicKeys(),
				HTTPClient:         newRoutedTLSClient(ts),
				DisableNpmFallback: false,
				DisableAutoCheck:   true,
				Logger:             logger,
			})
			defer updater.Close()

			st, err := updater.Check(context.Background(), KitCheckOptions{})
			if err != nil {
				t.Fatalf("Check(%s): %v", ver, err)
			}
			if st.State != KitUpdateStateAvailable || st.Channel != KitChannelTest || st.AvailableVersion != ver {
				t.Fatalf("unexpected status: %+v", st)
			}
			mu.Lock()
			paths := slices.Clone(requestedPaths)
			mu.Unlock()
			wantPaths := []string{
				"/cli/localmodels/channels/v4/test/manifest.json",
				"/cli/localmodels/channels/v4/test/manifest.json.sig",
			}
			if !slices.Equal(paths, wantPaths) {
				t.Fatalf("requested paths = %v, want %v", paths, wantPaths)
			}
			logs := logBuf.String()
			if !strings.Contains(logs, "localmodels.kit_update.test_channel_override_active") ||
				!strings.Contains(logs, "localmodels.kit_update.test_channel_check") {
				t.Fatalf("expected structured test-channel logs, got:\n%s", logs)
			}
		})
	}
}

func TestKitUpdaterTestChannelDoesNotFallbackOn404Or500(t *testing.T) {
	for _, statusCode := range []int{http.StatusNotFound, http.StatusInternalServerError} {
		t.Run(http.StatusText(statusCode), func(t *testing.T) {
			env := setupKitUpdaterTestEnv(t, "0.2.6")
			var mu sync.Mutex
			var requestedPaths []string
			var npmHits atomic.Int32
			ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				requestedPaths = append(requestedPaths, r.URL.Path)
				mu.Unlock()
				if strings.Contains(r.URL.Path, "@simplexai/localmodels") {
					npmHits.Add(1)
				}
				if r.URL.Path == "/cli/localmodels/channels/v4/test/manifest.json" {
					w.WriteHeader(statusCode)
					return
				}
				t.Errorf("unexpected fallback request to %s", r.URL.Path)
				http.NotFound(w, r)
			}))
			defer ts.Close()

			var logBuf bytes.Buffer
			logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
			updater := NewKitUpdater(KitUpdaterOptions{
				ToolHandle:         env.handle,
				BundledTool:        env.bundled,
				ToolsRoot:          env.toolsRoot,
				StateDirectory:     env.stateDir,
				BaseDirectory:      env.baseDir,
				ComputerID:         "comp-test-no-fallback",
				LingerVersion:      "0.2.8",
				DaemonVersion:      "0.90.0",
				Environment:        map[string]string{EnvLocalModelsUpdateChannel: KitChannelTest},
				PublicKeys:         env.signer.publicKeys(),
				HTTPClient:         newRoutedTLSClient(ts),
				NpmRegistries:      []string{"https://registry.npmjs.org"},
				DisableNpmFallback: false,
				DisableAutoCheck:   true,
				Logger:             logger,
			})
			defer updater.Close()

			st, err := updater.Check(context.Background(), KitCheckOptions{})
			if err == nil || st.State != KitUpdateStateFailed {
				t.Fatalf("expected explicit failure without fallback, got st=%+v err=%v", st, err)
			}
			if npmHits.Load() != 0 {
				t.Fatalf("expected 0 npm fallback requests for test channel, got %d", npmHits.Load())
			}
			mu.Lock()
			paths := slices.Clone(requestedPaths)
			mu.Unlock()
			if !slices.Equal(paths, []string{"/cli/localmodels/channels/v4/test/manifest.json"}) {
				t.Fatalf("unexpected fallback paths probed: %v", paths)
			}
			if !strings.Contains(logBuf.String(), "localmodels.kit_update.test_channel_fetch_failed") {
				t.Fatalf("expected test_channel_fetch_failed log, got:\n%s", logBuf.String())
			}
		})
	}
}

func TestKitUpdaterTestChannelEnforcesSignatureChannelAndCompat(t *testing.T) {
	t.Run("tampered_signature_rejected", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.6")
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
		kit := buildRunnableV2ThinKitArchive(t, "0.2.7-test.1", strings.Repeat("b", 40), rt, fakeKitPythonConfig{})
		rawManifest, _ := signV2KitManifestForArchive(t, env.signer, KitChannelTest, 610, kit, nil)

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/test/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/v4/test/manifest.json.sig":
				_, _ = w.Write([]byte("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=="))
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:       env.handle,
			BundledTool:      env.bundled,
			ToolsRoot:        env.toolsRoot,
			LingerVersion:    "0.2.8",
			DaemonVersion:    "0.90.0",
			Environment:      map[string]string{EnvLocalModelsUpdateChannel: KitChannelTest},
			PublicKeys:       env.signer.publicKeys(),
			HTTPClient:       newRoutedTLSClient(ts),
			DisableAutoCheck: true,
		})
		defer updater.Close()

		st, err := updater.Check(context.Background(), KitCheckOptions{})
		if err == nil || st.State != KitUpdateStateFailed || st.ErrorCode != string(ErrCodeInvalidSignature) {
			t.Fatalf("expected invalid_signature failure, got st=%+v err=%v", st, err)
		}
	})

	t.Run("channel_mismatch_rejected", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.6")
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
		kit := buildRunnableV2ThinKitArchive(t, "0.2.7rc1", strings.Repeat("c", 40), rt, fakeKitPythonConfig{})
		// Manifest signed as "next" but served under channels/v4/test/.
		rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelNext, 611, kit, nil)

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/test/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/v4/test/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:       env.handle,
			BundledTool:      env.bundled,
			ToolsRoot:        env.toolsRoot,
			LingerVersion:    "0.2.8",
			DaemonVersion:    "0.90.0",
			Environment:      map[string]string{EnvLocalModelsUpdateChannel: KitChannelTest},
			PublicKeys:       env.signer.publicKeys(),
			HTTPClient:       newRoutedTLSClient(ts),
			DisableAutoCheck: true,
		})
		defer updater.Close()

		st, err := updater.Check(context.Background(), KitCheckOptions{})
		if err == nil || st.State != KitUpdateStateFailed || st.ErrorCode != "channel_mismatch" {
			t.Fatalf("expected channel_mismatch failure, got st=%+v err=%v", st, err)
		}
	})

	t.Run("min_linger_version_and_cli_contract_enforced", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.6")
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
		kit := buildRunnableV2ThinKitArchive(t, "0.2.7-test.2", strings.Repeat("d", 40), rt, fakeKitPythonConfig{})
		rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelTest, 612, kit, func(doc map[string]any) {
			compat := doc["compatibility"].(map[string]any)
			compat["minLingerVersion"] = "0.9.0"
		})

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/test/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/v4/test/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:       env.handle,
			BundledTool:      env.bundled,
			ToolsRoot:        env.toolsRoot,
			LingerVersion:    "0.2.8",
			DaemonVersion:    "0.90.0",
			Environment:      map[string]string{EnvLocalModelsUpdateChannel: KitChannelTest},
			PublicKeys:       env.signer.publicKeys(),
			HTTPClient:       newRoutedTLSClient(ts),
			DisableAutoCheck: true,
		})
		defer updater.Close()

		st, err := updater.Check(context.Background(), KitCheckOptions{})
		if err != nil {
			t.Fatalf("Check returned error: %v", err)
		}
		if st.State != KitUpdateStateIncompatible || st.IncompatibleReason != string(ErrCodeIncompatibleLingerVersion) || st.MinLingerVersion != "0.9.0" {
			t.Fatalf("expected incompatible minLingerVersion, got %+v", st)
		}
	})
}

func TestKitUpdaterTestChannelRolloutKillSwitchAndPartialBypass(t *testing.T) {
	t.Run("kill_switch_percent_zero_still_blocks", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.6")
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
		kit := buildRunnableV2ThinKitArchive(t, "0.2.7-test.3", strings.Repeat("e", 40), rt, fakeKitPythonConfig{})
		rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelTest, 620, kit, func(doc map[string]any) {
			doc["rollout"] = map[string]any{"percent": 0, "salt": "kill-switch"}
		})

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/test/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/v4/test/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:       env.handle,
			BundledTool:      env.bundled,
			ToolsRoot:        env.toolsRoot,
			ComputerID:       "comp-test-kill",
			LingerVersion:    "0.2.8",
			DaemonVersion:    "0.90.0",
			Environment:      map[string]string{EnvLocalModelsUpdateChannel: KitChannelTest},
			PublicKeys:       env.signer.publicKeys(),
			HTTPClient:       newRoutedTLSClient(ts),
			DisableAutoCheck: true,
		})
		defer updater.Close()

		st, err := updater.Check(context.Background(), KitCheckOptions{})
		if err != nil {
			t.Fatalf("Check: %v", err)
		}
		if st.State != KitUpdateStateUpToDate || st.Channel != KitChannelTest {
			t.Fatalf("expected kill-switch rollout.percent=0 to yield up_to_date with channel=test, got %+v", st)
		}
	})

	t.Run("partial_rollout_bypassed_for_explicit_test_override", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.6")
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
		kit := buildRunnableV2ThinKitArchive(t, "0.2.7-test.4", strings.Repeat("f", 40), rt, fakeKitPythonConfig{})
		// Empty ComputerID is always excluded by IsInRollout for 1..99% partial rollouts.
		rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelTest, 621, kit, func(doc map[string]any) {
			doc["rollout"] = map[string]any{"percent": 1, "salt": "partial-test"}
		})

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/test/manifest.json":
				_, _ = w.Write(rawManifest)
			case "/cli/localmodels/channels/v4/test/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		var logBuf bytes.Buffer
		logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:       env.handle,
			BundledTool:      env.bundled,
			ToolsRoot:        env.toolsRoot,
			ComputerID:       "",
			LingerVersion:    "0.2.8",
			DaemonVersion:    "0.90.0",
			Environment:      map[string]string{EnvLocalModelsUpdateChannel: KitChannelTest},
			PublicKeys:       env.signer.publicKeys(),
			HTTPClient:       newRoutedTLSClient(ts),
			DisableAutoCheck: true,
			Logger:           logger,
		})
		defer updater.Close()

		st, err := updater.Check(context.Background(), KitCheckOptions{})
		if err != nil {
			t.Fatalf("Check: %v", err)
		}
		if st.State != KitUpdateStateAvailable || st.AvailableVersion != "0.2.7-test.4" || st.Channel != KitChannelTest {
			t.Fatalf("expected partial rollout bypassed on explicit test channel, got %+v", st)
		}
		if !strings.Contains(logBuf.String(), "localmodels.kit_update.test_channel_rollout_bypassed") {
			t.Fatalf("expected test_channel_rollout_bypassed log, got:\n%s", logBuf.String())
		}
	})
}

func TestKitUpdaterInvalidChannelEnvLogsWarningAndFallsBackToStable(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.2.6")
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	kit := buildRunnableV2ThinKitArchive(t, "0.2.7", strings.Repeat("1", 40), rt, fakeKitPythonConfig{})
	rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 630, kit, nil)

	var testHits atomic.Int32
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "/test/") {
			testHits.Add(1)
		}
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/stable/manifest.json":
			_, _ = w.Write(rawManifest)
		case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:       env.handle,
		BundledTool:      env.bundled,
		ToolsRoot:        env.toolsRoot,
		LingerVersion:    "0.2.8",
		DaemonVersion:    "0.90.0",
		Environment:      map[string]string{EnvLocalModelsUpdateChannel: "bogus-channel"},
		PublicKeys:       env.signer.publicKeys(),
		HTTPClient:       newRoutedTLSClient(ts),
		DisableAutoCheck: true,
		Logger:           logger,
	})
	defer updater.Close()

	st, err := updater.Check(context.Background(), KitCheckOptions{})
	if err != nil {
		t.Fatalf("Check: %v", err)
	}
	if st.State != KitUpdateStateAvailable || st.Channel != KitChannelStable || st.AvailableVersion != "0.2.7" {
		t.Fatalf("expected fail-closed stable check, got %+v", st)
	}
	if testHits.Load() != 0 {
		t.Fatalf("invalid env must not probe test channel, got %d hits", testHits.Load())
	}
	if !strings.Contains(logBuf.String(), "localmodels.kit_update.invalid_channel_env") {
		t.Fatalf("expected invalid_channel_env warning log, got:\n%s", logBuf.String())
	}
}

func TestKitUpdaterDefaultUnsetNeverTouchesTestAndRejectsTestManifest(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.2.6")
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	kit := buildRunnableV2ThinKitArchive(t, "0.2.7-test.5", strings.Repeat("2", 40), rt, fakeKitPythonConfig{})
	rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelTest, 640, kit, nil)

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/0.2.7-test.5/manifest.json":
			_, _ = w.Write(rawManifest)
		case "/cli/localmodels/0.2.7-test.5/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:       env.handle,
		BundledTool:      env.bundled,
		ToolsRoot:        env.toolsRoot,
		LingerVersion:    "0.2.8",
		DaemonVersion:    "0.90.0",
		PublicKeys:       env.signer.publicKeys(),
		HTTPClient:       newRoutedTLSClient(ts),
		DisableAutoCheck: true,
	})
	defer updater.Close()

	// Even when pointed directly at a signed test manifest, default policy rejects it.
	st, err := updater.Check(context.Background(), KitCheckOptions{
		FeedURL: "https://releases.heylinger.com/cli/localmodels/0.2.7-test.5/manifest.json",
	})
	if err == nil || st.State != KitUpdateStateFailed || st.ErrorCode != "channel_disallowed" {
		t.Fatalf("expected channel_disallowed for direct test manifest under default policy, got st=%+v err=%v", st, err)
	}
}

func TestKitUpdaterTestChannelSilentAutoUpdateAndActiveLifecycle(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.2.6")
	target := CurrentKitTarget()
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	kit := buildRunnableV2ThinKitArchive(t, "0.2.7-test.6", strings.Repeat("3", 40), rt, fakeKitPythonConfig{})
	rawManifest, sig := signV2KitManifestForArchive(t, env.signer, KitChannelTest, 650, kit, nil)

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/test/manifest.json":
			_, _ = w.Write(rawManifest)
		case "/cli/localmodels/channels/v4/test/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
			_, _ = w.Write(rt.archiveBytes)
		case "/cli/localmodels/" + kit.version + "/" + target + ".tgz":
			_, _ = w.Write(kit.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	// 1. Background auto-update cycle on LINGER_LOCALMODELS_UPDATE_CHANNEL=test silently applies the thin kit.
	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:       env.handle,
		BundledTool:      env.bundled,
		ToolsRoot:        env.toolsRoot,
		StateDirectory:   env.stateDir,
		BaseDirectory:    env.baseDir,
		ComputerID:       "comp-test-auto",
		LingerVersion:    "0.2.8",
		DaemonVersion:    "0.90.0",
		Environment:      map[string]string{EnvLocalModelsUpdateChannel: KitChannelTest},
		PublicKeys:       env.signer.publicKeys(),
		HTTPClient:       newRoutedTLSClient(ts),
		DisableAutoCheck: true,
	})
	defer updater.Close()

	updater.runBackgroundCycle(context.Background())
	st := updater.Status()
	if st.State != KitUpdateStateUpToDate || st.CurrentVersion != "0.2.7-test.6" || st.Channel != KitChannelTest || !st.AutoUpdated {
		t.Fatalf("expected silent auto-update to apply test thin kit, got %+v", st)
	}

	// 2. Restart WITH LINGER_LOCALMODELS_UPDATE_CHANNEL=test keeps the active test kit.
	resTest := ResolveEffectiveKit(env.toolsRoot, env.bundled, ResolveEffectiveKitOptions{
		VerifyKitManifestOptions: VerifyKitManifestOptions{
			PublicKeys:    env.signer.publicKeys(),
			LingerVersion: "0.2.8",
			DaemonVersion: "0.90.0",
		},
		UpdateChannel: KitChannelTest,
		RetireStale:   true,
	})
	if resTest.Origin != KitOriginActive || resTest.Active == nil || resTest.Active.Manifest.Version != "0.2.7-test.6" {
		t.Fatalf("expected active test kit under UpdateChannel=test, got %+v", resTest)
	}

	// 3. Restart WITHOUT env var (back to default stable) retires the test active kit cleanly.
	resStable := ResolveEffectiveKit(env.toolsRoot, env.bundled, ResolveEffectiveKitOptions{
		VerifyKitManifestOptions: VerifyKitManifestOptions{
			PublicKeys:    env.signer.publicKeys(),
			LingerVersion: "0.2.8",
			DaemonVersion: "0.90.0",
		},
		UpdateChannel: KitChannelStable,
		RetireStale:   true,
	})
	if resStable.Origin != KitOriginBundled || !resStable.RetiredStale || resStable.Reason != "active_channel_disallowed" {
		t.Fatalf("expected test active kit retired when env var unset, got %+v", resStable)
	}
	if _, err := ReadVerifiedActiveKit(env.toolsRoot, VerifyKitManifestOptions{PublicKeys: env.signer.publicKeys()}); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected active.json removed after retirement, got err=%v", err)
	}

	// 4. Explicit Apply with Channel=test persists requestedChannel="test" so it survives restart.
	env2 := setupKitUpdaterTestEnv(t, "0.2.6")
	updater2 := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:       env2.handle,
		BundledTool:      env2.bundled,
		ToolsRoot:        env2.toolsRoot,
		StateDirectory:   env2.stateDir,
		BaseDirectory:    env2.baseDir,
		ComputerID:       "comp-test-explicit",
		LingerVersion:    "0.2.8",
		DaemonVersion:    "0.90.0",
		PublicKeys:       env2.signer.publicKeys(),
		HTTPClient:       newRoutedTLSClient(ts),
		DisableAutoCheck: true,
	})
	defer updater2.Close()

	// Reuse the same signer key by setting env.signer on updater2.
	updater2.publicKeys = env.signer.publicKeys()
	applySt, err := updater2.Apply(context.Background(), KitApplyOptions{Channel: KitChannelTest})
	if err != nil {
		t.Fatalf("Apply(Channel=test): %v", err)
	}
	if applySt.State != KitUpdateStateUpToDate || applySt.CurrentVersion != "0.2.7-test.6" {
		t.Fatalf("unexpected Apply(Channel=test) status: %+v", applySt)
	}
	resExplicitRestart := ResolveEffectiveKit(env2.toolsRoot, env2.bundled, ResolveEffectiveKitOptions{
		VerifyKitManifestOptions: VerifyKitManifestOptions{
			PublicKeys:    env.signer.publicKeys(),
			LingerVersion: "0.2.8",
			DaemonVersion: "0.90.0",
		},
		UpdateChannel: KitChannelStable,
		RetireStale:   true,
	})
	if resExplicitRestart.Origin != KitOriginActive || resExplicitRestart.Active == nil || resExplicitRestart.Active.Record.RequestedChannel != KitChannelTest {
		t.Fatalf("expected explicit --channel test active kit to persist across restart, got %+v", resExplicitRestart)
	}
	// Verify JSON roundtrip of KitUpdateStatus preserves channel="test".
	encoded, err := json.Marshal(applySt)
	if err != nil || !strings.Contains(string(encoded), `"channel":"test"`) {
		t.Fatalf("expected serialized status to contain channel=test, got %s err=%v", string(encoded), err)
	}
}

func TestKitUpdaterTestChannelDirectManifestURLRespectsExclusivity(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.2.6")
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	nextKit := buildRunnableV2ThinKitArchive(t, "0.2.7rc1", strings.Repeat("a", 40), rt, fakeKitPythonConfig{})
	nextRaw, nextSig := signV2KitManifestForArchive(t, env.signer, KitChannelNext, 700, nextKit, nil)
	testKit := buildRunnableV2ThinKitArchive(t, "0.2.7-test.9", strings.Repeat("b", 40), rt, fakeKitPythonConfig{})
	testRaw, testSig := signV2KitManifestForArchive(t, env.signer, KitChannelTest, 701, testKit, nil)

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/0.2.7rc1/manifest.json":
			_, _ = w.Write(nextRaw)
		case "/cli/localmodels/0.2.7rc1/manifest.json.sig":
			_, _ = w.Write([]byte(nextSig))
		case "/cli/localmodels/0.2.7-test.9/manifest.json":
			_, _ = w.Write(testRaw)
		case "/cli/localmodels/0.2.7-test.9/manifest.json.sig":
			_, _ = w.Write([]byte(testSig))
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	// 1. LINGER_LOCALMODELS_UPDATE_CHANNEL=test + direct next manifest URL MUST fail closed.
	updaterNextFeed := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:       env.handle,
		BundledTool:      env.bundled,
		ToolsRoot:        env.toolsRoot,
		LingerVersion:    "0.2.8",
		DaemonVersion:    "0.90.0",
		FeedBaseURL:      "https://releases.heylinger.com/cli/localmodels/0.2.7rc1/manifest.json",
		Environment:      map[string]string{EnvLocalModelsUpdateChannel: KitChannelTest},
		PublicKeys:       env.signer.publicKeys(),
		HTTPClient:       newRoutedTLSClient(ts),
		DisableAutoCheck: true,
	})
	defer updaterNextFeed.Close()

	st, err := updaterNextFeed.Check(context.Background(), KitCheckOptions{})
	if err == nil || st.State != KitUpdateStateFailed || st.ErrorCode != "channel_disallowed" {
		t.Fatalf("expected direct next manifest to fail with channel_disallowed under test override, got st=%+v err=%v", st, err)
	}

	// 2. Explicit --channel test + direct next manifest URL MUST fail closed with channel_mismatch.
	updaterExplicitTest := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:       env.handle,
		BundledTool:      env.bundled,
		ToolsRoot:        env.toolsRoot,
		LingerVersion:    "0.2.8",
		DaemonVersion:    "0.90.0",
		PublicKeys:       env.signer.publicKeys(),
		HTTPClient:       newRoutedTLSClient(ts),
		DisableAutoCheck: true,
	})
	defer updaterExplicitTest.Close()

	stMismatch, err := updaterExplicitTest.Check(context.Background(), KitCheckOptions{
		Channel: KitChannelTest,
		FeedURL: "https://releases.heylinger.com/cli/localmodels/0.2.7rc1/manifest.json",
	})
	if err == nil || stMismatch.State != KitUpdateStateFailed || stMismatch.ErrorCode != "channel_mismatch" {
		t.Fatalf("expected direct next manifest under explicit --channel test to fail with channel_mismatch, got st=%+v err=%v", stMismatch, err)
	}

	// 3. LINGER_LOCALMODELS_UPDATE_CHANNEL=test + direct test manifest URL succeeds.
	updaterTestFeed := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:       env.handle,
		BundledTool:      env.bundled,
		ToolsRoot:        env.toolsRoot,
		LingerVersion:    "0.2.8",
		DaemonVersion:    "0.90.0",
		FeedBaseURL:      "https://releases.heylinger.com/cli/localmodels/0.2.7-test.9/manifest.json",
		Environment:      map[string]string{EnvLocalModelsUpdateChannel: KitChannelTest},
		PublicKeys:       env.signer.publicKeys(),
		HTTPClient:       newRoutedTLSClient(ts),
		DisableAutoCheck: true,
	})
	defer updaterTestFeed.Close()

	stTest, err := updaterTestFeed.Check(context.Background(), KitCheckOptions{})
	if err != nil {
		t.Fatalf("Check direct test manifest: %v", err)
	}
	if stTest.State != KitUpdateStateAvailable || stTest.Channel != KitChannelTest || stTest.AvailableVersion != "0.2.7-test.9" {
		t.Fatalf("unexpected direct test manifest status: %+v", stTest)
	}
}

func TestKitUpdaterTestChannelUpToDateOnBundledReportsTestChannel(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.2.7")
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	olderTestKit := buildRunnableV2ThinKitArchive(t, "0.2.7-test.1", strings.Repeat("c", 40), rt, fakeKitPythonConfig{})
	testRaw, testSig := signV2KitManifestForArchive(t, env.signer, KitChannelTest, 710, olderTestKit, nil)

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/test/manifest.json":
			_, _ = w.Write(testRaw)
		case "/cli/localmodels/channels/v4/test/manifest.json.sig":
			_, _ = w.Write([]byte(testSig))
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:       env.handle,
		BundledTool:      env.bundled,
		ToolsRoot:        env.toolsRoot,
		LingerVersion:    "0.2.8",
		DaemonVersion:    "0.90.0",
		Environment:      map[string]string{EnvLocalModelsUpdateChannel: KitChannelTest},
		PublicKeys:       env.signer.publicKeys(),
		HTTPClient:       newRoutedTLSClient(ts),
		DisableAutoCheck: true,
	})
	defer updater.Close()

	// Seed a stale prior channel to ensure up_to_date overwrites it with "test".
	updater.updateStatus(func(s *KitUpdateStatus) { s.Channel = KitChannelStable })

	st, err := updater.Check(context.Background(), KitCheckOptions{})
	if err != nil {
		t.Fatalf("Check: %v", err)
	}
	if st.State != KitUpdateStateUpToDate || st.Channel != KitChannelTest {
		t.Fatalf("expected up_to_date with channel=test on bundled install, got %+v", st)
	}
}

func TestKitUpdaterRollbackRespectsChannelPolicyAfterTestOptOut(t *testing.T) {
	t.Run("env_test_previous_skipped_to_bundled_after_opt_out", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.6")
		target := CurrentKitTarget()
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
		testKit := buildRunnableV2ThinKitArchive(t, "0.2.7-test.1", strings.Repeat("d", 40), rt, fakeKitPythonConfig{})
		testRaw, testSig := signV2KitManifestForArchive(t, env.signer, KitChannelTest, 720, testKit, nil)
		stableKit := buildRunnableV2ThinKitArchive(t, "0.2.8", strings.Repeat("e", 40), rt, fakeKitPythonConfig{})
		stableRaw, stableSig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 721, stableKit, nil)

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/test/manifest.json":
				_, _ = w.Write(testRaw)
			case "/cli/localmodels/channels/v4/test/manifest.json.sig":
				_, _ = w.Write([]byte(testSig))
			case "/cli/localmodels/channels/v4/stable/manifest.json":
				_, _ = w.Write(stableRaw)
			case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
				_, _ = w.Write([]byte(stableSig))
			case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
				_, _ = w.Write(rt.archiveBytes)
			case "/cli/localmodels/" + testKit.version + "/" + target + ".tgz":
				_, _ = w.Write(testKit.archiveBytes)
			case "/cli/localmodels/" + stableKit.version + "/" + target + ".tgz":
				_, _ = w.Write(stableKit.archiveBytes)
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		// 1. Install test kit via env override (RequestedChannel == "").
		testUpdater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:       env.handle,
			BundledTool:      env.bundled,
			ToolsRoot:        env.toolsRoot,
			StateDirectory:   env.stateDir,
			BaseDirectory:    env.baseDir,
			LingerVersion:    "0.2.8",
			DaemonVersion:    "0.90.0",
			Environment:      map[string]string{EnvLocalModelsUpdateChannel: KitChannelTest},
			PublicKeys:       env.signer.publicKeys(),
			HTTPClient:       newRoutedTLSClient(ts),
			DisableAutoCheck: true,
		})
		if _, err := testUpdater.Apply(context.Background(), KitApplyOptions{}); err != nil {
			t.Fatalf("Apply test kit: %v", err)
		}
		testUpdater.Close()

		// 2. Apply newer stable kit so active.json.previous holds the env-installed test snapshot.
		stableUpgrade := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:       env.handle,
			BundledTool:      env.bundled,
			ToolsRoot:        env.toolsRoot,
			StateDirectory:   env.stateDir,
			BaseDirectory:    env.baseDir,
			LingerVersion:    "0.2.8",
			DaemonVersion:    "0.90.0",
			PublicKeys:       env.signer.publicKeys(),
			HTTPClient:       newRoutedTLSClient(ts),
			DisableAutoCheck: true,
		})
		if _, err := stableUpgrade.Apply(context.Background(), KitApplyOptions{Channel: KitChannelStable}); err != nil {
			t.Fatalf("Apply stable kit: %v", err)
		}
		stableUpgrade.Close()

		// 3. Restart on default stable policy (env var removed).
		res := ResolveEffectiveKit(env.toolsRoot, env.bundled, ResolveEffectiveKitOptions{
			VerifyKitManifestOptions: VerifyKitManifestOptions{
				PublicKeys:    env.signer.publicKeys(),
				LingerVersion: "0.2.8",
				DaemonVersion: "0.90.0",
			},
			UpdateChannel: KitChannelStable,
			RetireStale:   true,
		})
		if res.Origin != KitOriginActive || res.Active == nil || res.Active.Manifest.Version != "0.2.8" {
			t.Fatalf("expected active 0.2.8 after restart, got %+v", res)
		}
		restartedHandle := NewToolHandleWithOrigin(res.Tool, res.Origin)
		restartedUpdater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:       restartedHandle,
			BundledTool:      res.BundledTool,
			ToolsRoot:        env.toolsRoot,
			StateDirectory:   env.stateDir,
			BaseDirectory:    env.baseDir,
			LingerVersion:    "0.2.8",
			DaemonVersion:    "0.90.0",
			PublicKeys:       env.signer.publicKeys(),
			HTTPClient:       newRoutedTLSClient(ts),
			DisableAutoCheck: true,
		})
		defer restartedUpdater.Close()

		stBefore := restartedUpdater.Status()
		if !stBefore.RollbackAvailable || stBefore.PreviousVersion != "0.2.6" {
			t.Fatalf("expected rollback target to skip disallowed env test snapshot and point to bundled 0.2.6, got %+v", stBefore)
		}
		rbSt, err := restartedUpdater.Rollback(context.Background())
		if err != nil {
			t.Fatalf("Rollback: %v", err)
		}
		if rbSt.State != KitUpdateStateRolledBack || rbSt.CurrentOrigin != KitOriginBundled || rbSt.CurrentVersion != "0.2.6" || rbSt.RolledBackTo != "0.2.6" {
			t.Fatalf("expected rollback to bundled 0.2.6 (not test 0.2.7-test.1), got %+v", rbSt)
		}
	})

	t.Run("explicit_cli_test_previous_still_allowed_on_rollback", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.6")
		target := CurrentKitTarget()
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
		testKit := buildRunnableV2ThinKitArchive(t, "0.2.7-test.2", strings.Repeat("f", 40), rt, fakeKitPythonConfig{})
		testRaw, testSig := signV2KitManifestForArchive(t, env.signer, KitChannelTest, 730, testKit, nil)
		stableKit := buildRunnableV2ThinKitArchive(t, "0.2.8", strings.Repeat("1", 40), rt, fakeKitPythonConfig{})
		stableRaw, stableSig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 731, stableKit, nil)

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/test/manifest.json":
				_, _ = w.Write(testRaw)
			case "/cli/localmodels/channels/v4/test/manifest.json.sig":
				_, _ = w.Write([]byte(testSig))
			case "/cli/localmodels/channels/v4/stable/manifest.json":
				_, _ = w.Write(stableRaw)
			case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
				_, _ = w.Write([]byte(stableSig))
			case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
				_, _ = w.Write(rt.archiveBytes)
			case "/cli/localmodels/" + testKit.version + "/" + target + ".tgz":
				_, _ = w.Write(testKit.archiveBytes)
			case "/cli/localmodels/" + stableKit.version + "/" + target + ".tgz":
				_, _ = w.Write(stableKit.archiveBytes)
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:       env.handle,
			BundledTool:      env.bundled,
			ToolsRoot:        env.toolsRoot,
			StateDirectory:   env.stateDir,
			BaseDirectory:    env.baseDir,
			LingerVersion:    "0.2.8",
			DaemonVersion:    "0.90.0",
			PublicKeys:       env.signer.publicKeys(),
			HTTPClient:       newRoutedTLSClient(ts),
			DisableAutoCheck: true,
		})
		defer updater.Close()

		// Explicit --channel test persists requestedChannel="test".
		if _, err := updater.Apply(context.Background(), KitApplyOptions{Channel: KitChannelTest}); err != nil {
			t.Fatalf("Apply explicit test: %v", err)
		}
		if _, err := updater.Apply(context.Background(), KitApplyOptions{Channel: KitChannelStable}); err != nil {
			t.Fatalf("Apply stable: %v", err)
		}
		stBefore := updater.Status()
		if !stBefore.RollbackAvailable || stBefore.PreviousVersion != "0.2.7-test.2" {
			t.Fatalf("expected explicit --channel test previous snapshot to remain eligible, got %+v", stBefore)
		}
		rbSt, err := updater.Rollback(context.Background())
		if err != nil {
			t.Fatalf("Rollback: %v", err)
		}
		if rbSt.State != KitUpdateStateRolledBack || rbSt.CurrentOrigin != KitOriginActive || rbSt.CurrentVersion != "0.2.7-test.2" {
			t.Fatalf("expected rollback to explicit test 0.2.7-test.2, got %+v", rbSt)
		}
	})

	t.Run("next_previous_still_allowed_on_rollback_after_switching_to_stable", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.2.6")
		target := CurrentKitTarget()
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
		nextKit := buildRunnableV2ThinKitArchive(t, "0.2.7rc1", strings.Repeat("7", 40), rt, fakeKitPythonConfig{})
		nextRaw, nextSig := signV2KitManifestForArchive(t, env.signer, KitChannelNext, 735, nextKit, nil)
		stableKit := buildRunnableV2ThinKitArchive(t, "0.2.8", strings.Repeat("8", 40), rt, fakeKitPythonConfig{})
		stableRaw, stableSig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 736, stableKit, nil)

		var publishStable atomic.Bool
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/cli/localmodels/channels/v4/next/manifest.json":
				_, _ = w.Write(nextRaw)
			case "/cli/localmodels/channels/v4/next/manifest.json.sig":
				_, _ = w.Write([]byte(nextSig))
			case "/cli/localmodels/channels/v4/stable/manifest.json":
				if !publishStable.Load() {
					http.NotFound(w, r)
					return
				}
				_, _ = w.Write(stableRaw)
			case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
				if !publishStable.Load() {
					http.NotFound(w, r)
					return
				}
				_, _ = w.Write([]byte(stableSig))
			case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
				_, _ = w.Write(rt.archiveBytes)
			case "/cli/localmodels/" + nextKit.version + "/" + target + ".tgz":
				_, _ = w.Write(nextKit.archiveBytes)
			case "/cli/localmodels/" + stableKit.version + "/" + target + ".tgz":
				_, _ = w.Write(stableKit.archiveBytes)
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		// 1. Install next kit under next policy (RequestedChannel == "").
		nextUpdater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         env.handle,
			BundledTool:        env.bundled,
			ToolsRoot:          env.toolsRoot,
			StateDirectory:     env.stateDir,
			BaseDirectory:      env.baseDir,
			LingerVersion:      "0.2.8",
			DaemonVersion:      "0.90.0",
			UpdateChannel:      KitChannelNext,
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		nextSt, err := nextUpdater.Apply(context.Background(), KitApplyOptions{})
		if err != nil || nextSt.CurrentVersion != "0.2.7rc1" {
			t.Fatalf("Apply next kit: st=%+v err=%v", nextSt, err)
		}
		nextUpdater.Close()

		// 2. Publish and apply newer stable kit so active.json.previous holds the next snapshot.
		publishStable.Store(true)
		stableUpgrade := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         env.handle,
			BundledTool:        env.bundled,
			ToolsRoot:          env.toolsRoot,
			StateDirectory:     env.stateDir,
			BaseDirectory:      env.baseDir,
			LingerVersion:      "0.2.8",
			DaemonVersion:      "0.90.0",
			UpdateChannel:      KitChannelStable,
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		stableSt, err := stableUpgrade.Apply(context.Background(), KitApplyOptions{Channel: KitChannelStable})
		if err != nil || stableSt.CurrentVersion != "0.2.8" {
			t.Fatalf("Apply stable kit: st=%+v err=%v", stableSt, err)
		}
		stableUpgrade.Close()

		// 3. Restart on stable policy: previous next snapshot remains inspectable and roll-backable.
		res := ResolveEffectiveKit(env.toolsRoot, env.bundled, ResolveEffectiveKitOptions{
			VerifyKitManifestOptions: VerifyKitManifestOptions{
				PublicKeys:    env.signer.publicKeys(),
				LingerVersion: "0.2.8",
				DaemonVersion: "0.90.0",
			},
			UpdateChannel: KitChannelStable,
			RetireStale:   true,
		})
		if res.Origin != KitOriginActive || res.Active == nil || res.Active.Manifest.Version != "0.2.8" {
			t.Fatalf("expected active 0.2.8 after restart, got %+v", res)
		}
		restartedUpdater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:       NewToolHandleWithOrigin(res.Tool, res.Origin),
			BundledTool:      res.BundledTool,
			ToolsRoot:        env.toolsRoot,
			StateDirectory:   env.stateDir,
			BaseDirectory:    env.baseDir,
			LingerVersion:    "0.2.8",
			DaemonVersion:    "0.90.0",
			UpdateChannel:    KitChannelStable,
			PublicKeys:       env.signer.publicKeys(),
			HTTPClient:       newRoutedTLSClient(ts),
			DisableAutoCheck: true,
		})
		defer restartedUpdater.Close()

		stBefore := restartedUpdater.Status()
		if !stBefore.RollbackAvailable || stBefore.PreviousVersion != "0.2.7rc1" {
			t.Fatalf("expected rollback target to preserve previous next snapshot 0.2.7rc1, got %+v", stBefore)
		}
		rbSt, err := restartedUpdater.Rollback(context.Background())
		if err != nil {
			t.Fatalf("Rollback: %v", err)
		}
		if rbSt.State != KitUpdateStateRolledBack || rbSt.CurrentOrigin != KitOriginActive || rbSt.CurrentVersion != "0.2.7rc1" || rbSt.RolledBackTo != "0.2.7rc1" {
			t.Fatalf("expected rollback to previous next 0.2.7rc1, got %+v", rbSt)
		}
	})
}

func TestKitUpdaterCachedTestCandidateDoesNotLeakIntoDefaultApply(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.2.6")
	target := CurrentKitTarget()
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	testKit := buildRunnableV2ThinKitArchive(t, "0.2.7-test.1", strings.Repeat("a", 40), rt, fakeKitPythonConfig{})
	testRaw, testSig := signV2KitManifestForArchive(t, env.signer, KitChannelTest, 740, testKit, nil)
	stableKit := buildRunnableV2ThinKitArchive(t, "0.2.6", strings.Repeat("b", 40), rt, fakeKitPythonConfig{})
	stableRaw, stableSig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 741, stableKit, nil)

	var testDownloadHits atomic.Int32
	var stableCheckHits atomic.Int32
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/test/manifest.json":
			_, _ = w.Write(testRaw)
		case "/cli/localmodels/channels/v4/test/manifest.json.sig":
			_, _ = w.Write([]byte(testSig))
		case "/cli/localmodels/channels/v4/stable/manifest.json":
			stableCheckHits.Add(1)
			_, _ = w.Write(stableRaw)
		case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
			_, _ = w.Write([]byte(stableSig))
		case "/cli/localmodels/" + testKit.version + "/" + target + ".tgz":
			testDownloadHits.Add(1)
			_, _ = w.Write(testKit.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		LingerVersion:      "0.2.8",
		DaemonVersion:      "0.90.0",
		UpdateChannel:      KitChannelStable,
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	// 1. Explicit --channel test check caches a test candidate on the stable daemon.
	checkSt, err := updater.Check(context.Background(), KitCheckOptions{
		Channel: KitChannelTest,
	})
	if err != nil || checkSt.State != KitUpdateStateAvailable || checkSt.AvailableVersion != "0.2.7-test.1" || checkSt.Channel != KitChannelTest {
		t.Fatalf("explicit test Check failed: st=%+v err=%v", checkSt, err)
	}

	// 2. Subsequent channel-less Apply (ordinary --apply or remote apply) must NOT reuse the cached
	// test candidate and must reset status.Channel from stale "test" back to "stable".
	applySt, err := updater.Apply(context.Background(), KitApplyOptions{})
	if err != nil {
		t.Fatalf("channel-less Apply returned error: %v", err)
	}
	if applySt.State != KitUpdateStateUpToDate || applySt.Channel != KitChannelStable || applySt.CurrentVersion != "0.2.6" || applySt.CurrentOrigin != KitOriginBundled {
		t.Fatalf("expected channel-less Apply to re-check stable, reset channel to stable, and stay on bundled 0.2.6, got %+v", applySt)
	}
	if stableCheckHits.Load() == 0 {
		t.Fatal("expected channel-less Apply to perform a fresh stable check")
	}
	if testDownloadHits.Load() != 0 {
		t.Fatalf("cached test kit must never be downloaded by channel-less Apply, got %d hits", testDownloadHits.Load())
	}
}

func TestKitUpdaterRestartPreservesBundledRollbackOverUnacknowledgedAutoUpdate(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.2.6")
	target := CurrentKitTarget()
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	testKit := buildRunnableV2ThinKitArchive(t, "0.2.7-test.1", strings.Repeat("c", 40), rt, fakeKitPythonConfig{})
	testRaw, testSig := signV2KitManifestForArchive(t, env.signer, KitChannelTest, 750, testKit, nil)
	stableKit := buildRunnableV2ThinKitArchive(t, "0.2.8", strings.Repeat("d", 40), rt, fakeKitPythonConfig{})
	stableRaw, stableSig := signV2KitManifestForArchive(t, env.signer, KitChannelStable, 751, stableKit, nil)

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/test/manifest.json":
			_, _ = w.Write(testRaw)
		case "/cli/localmodels/channels/v4/test/manifest.json.sig":
			_, _ = w.Write([]byte(testSig))
		case "/cli/localmodels/channels/v4/stable/manifest.json":
			_, _ = w.Write(stableRaw)
		case "/cli/localmodels/channels/v4/stable/manifest.json.sig":
			_, _ = w.Write([]byte(stableSig))
		case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
			_, _ = w.Write(rt.archiveBytes)
		case "/cli/localmodels/" + testKit.version + "/" + target + ".tgz":
			_, _ = w.Write(testKit.archiveBytes)
		case "/cli/localmodels/" + stableKit.version + "/" + target + ".tgz":
			_, _ = w.Write(stableKit.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	// 1. Env-configured test install (RequestedChannel == "").
	testUpdater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:       env.handle,
		BundledTool:      env.bundled,
		ToolsRoot:        env.toolsRoot,
		StateDirectory:   env.stateDir,
		BaseDirectory:    env.baseDir,
		ComputerID:       "comp-hydrate-rollback",
		LingerVersion:    "0.2.8",
		DaemonVersion:    "0.90.0",
		Environment:      map[string]string{EnvLocalModelsUpdateChannel: KitChannelTest},
		PublicKeys:       env.signer.publicKeys(),
		HTTPClient:       newRoutedTLSClient(ts),
		DisableAutoCheck: true,
	})
	if _, err := testUpdater.Apply(context.Background(), KitApplyOptions{}); err != nil {
		t.Fatalf("Apply env test kit: %v", err)
	}
	testUpdater.Close()

	// 2. Background stable auto-update upgrades 0.2.7-test.1 -> 0.2.8 and persists
	// an unacknowledged LastAutoUpdate record with PreviousVersion="0.2.7-test.1".
	stableUpdater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:       env.handle,
		BundledTool:      env.bundled,
		ToolsRoot:        env.toolsRoot,
		StateDirectory:   env.stateDir,
		BaseDirectory:    env.baseDir,
		ComputerID:       "comp-hydrate-rollback",
		LingerVersion:    "0.2.8",
		DaemonVersion:    "0.90.0",
		UpdateChannel:    KitChannelStable,
		PublicKeys:       env.signer.publicKeys(),
		HTTPClient:       newRoutedTLSClient(ts),
		DisableAutoCheck: true,
	})
	stableUpdater.runBackgroundCycle(context.Background())
	stableUpdater.Close()

	prefs, err := ReadAutoUpdatePrefs(env.toolsRoot)
	if err != nil || prefs.LastAutoUpdate == nil || prefs.LastAutoUpdate.Acknowledged || prefs.LastAutoUpdate.PreviousVersion != "0.2.7-test.1" {
		t.Fatalf("expected unacknowledged LastAutoUpdate recording historical 0.2.7-test.1, got prefs=%+v err=%v", prefs, err)
	}

	// 3. Restart on stable policy: hydrated status must advertise bundled 0.2.6 (matching Rollback), not 0.2.7-test.1.
	res := ResolveEffectiveKit(env.toolsRoot, env.bundled, ResolveEffectiveKitOptions{
		VerifyKitManifestOptions: VerifyKitManifestOptions{
			PublicKeys:    env.signer.publicKeys(),
			LingerVersion: "0.2.8",
			DaemonVersion: "0.90.0",
		},
		UpdateChannel: KitChannelStable,
		RetireStale:   true,
	})
	if res.Origin != KitOriginActive || res.Active == nil || res.Active.Manifest.Version != "0.2.8" {
		t.Fatalf("expected active 0.2.8 after restart, got %+v", res)
	}
	restarted := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:       NewToolHandleWithOrigin(res.Tool, res.Origin),
		BundledTool:      res.BundledTool,
		ToolsRoot:        env.toolsRoot,
		StateDirectory:   env.stateDir,
		BaseDirectory:    env.baseDir,
		ComputerID:       "comp-hydrate-rollback",
		LingerVersion:    "0.2.8",
		DaemonVersion:    "0.90.0",
		UpdateChannel:    KitChannelStable,
		PublicKeys:       env.signer.publicKeys(),
		HTTPClient:       newRoutedTLSClient(ts),
		DisableAutoCheck: true,
	})
	defer restarted.Close()

	if !restarted.status.AutoUpdated || !restarted.status.RollbackAvailable || restarted.status.PreviousVersion != "0.2.6" {
		t.Fatalf("hydrated status advertised wrong rollback version: %+v", restarted.status)
	}
	st := restarted.Status()
	if !st.AutoUpdated || !st.RollbackAvailable || st.PreviousVersion != "0.2.6" {
		t.Fatalf("Status() advertised wrong rollback version: %+v", st)
	}
	rbSt, err := restarted.Rollback(context.Background())
	if err != nil {
		t.Fatalf("Rollback: %v", err)
	}
	if rbSt.CurrentOrigin != KitOriginBundled || rbSt.CurrentVersion != "0.2.6" {
		t.Fatalf("expected rollback to restore bundled 0.2.6, got %+v", rbSt)
	}
}

func TestKitUpdaterEnvTestApplyAfterExplicitCheckDoesNotPersistAcrossRestart(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.2.6")
	target := CurrentKitTarget()
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	testKit := buildRunnableV2ThinKitArchive(t, "0.2.7-test.1", strings.Repeat("e", 40), rt, fakeKitPythonConfig{})
	testRaw, testSig := signV2KitManifestForArchive(t, env.signer, KitChannelTest, 760, testKit, nil)

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/test/manifest.json":
			_, _ = w.Write(testRaw)
		case "/cli/localmodels/channels/v4/test/manifest.json.sig":
			_, _ = w.Write([]byte(testSig))
		case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
			_, _ = w.Write(rt.archiveBytes)
		case "/cli/localmodels/" + testKit.version + "/" + target + ".tgz":
			_, _ = w.Write(testKit.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	// Daemon started with LINGER_LOCALMODELS_UPDATE_CHANNEL=test.
	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:       env.handle,
		BundledTool:      env.bundled,
		ToolsRoot:        env.toolsRoot,
		StateDirectory:   env.stateDir,
		BaseDirectory:    env.baseDir,
		LingerVersion:    "0.2.8",
		DaemonVersion:    "0.90.0",
		Environment:      map[string]string{EnvLocalModelsUpdateChannel: KitChannelTest},
		PublicKeys:       env.signer.publicKeys(),
		HTTPClient:       newRoutedTLSClient(ts),
		DisableAutoCheck: true,
	})
	defer updater.Close()

	// 1. Metadata check with explicit Channel="test" caches cand.channelReq="test".
	checkSt, err := updater.Check(context.Background(), KitCheckOptions{Channel: KitChannelTest})
	if err != nil || checkSt.State != KitUpdateStateAvailable || checkSt.AvailableVersion != "0.2.7-test.1" {
		t.Fatalf("Check(Channel=test) failed: st=%+v err=%v", checkSt, err)
	}

	// 2. Ordinary channel-less Apply reuses the candidate without persisting requestedChannel="test".
	applySt, err := updater.Apply(context.Background(), KitApplyOptions{})
	if err != nil || applySt.State != KitUpdateStateUpToDate || applySt.CurrentVersion != "0.2.7-test.1" {
		t.Fatalf("Apply(empty channel) failed: st=%+v err=%v", applySt, err)
	}
	active, err := ReadVerifiedActiveKit(env.toolsRoot, VerifyKitManifestOptions{
		PublicKeys:    env.signer.publicKeys(),
		LingerVersion: "0.2.8",
		DaemonVersion: "0.90.0",
	})
	if err != nil {
		t.Fatalf("ReadVerifiedActiveKit: %v", err)
	}
	if active.Record.RequestedChannel != "" {
		t.Fatalf("env-only Apply after Check(--channel test) must not persist requestedChannel, got %q", active.Record.RequestedChannel)
	}

	// 3. Restarting without LINGER_LOCALMODELS_UPDATE_CHANNEL retires the test kit cleanly.
	restartRes := ResolveEffectiveKit(env.toolsRoot, env.bundled, ResolveEffectiveKitOptions{
		VerifyKitManifestOptions: VerifyKitManifestOptions{
			PublicKeys:    env.signer.publicKeys(),
			LingerVersion: "0.2.8",
			DaemonVersion: "0.90.0",
		},
		UpdateChannel: KitChannelStable,
		RetireStale:   true,
	})
	if restartRes.Origin != KitOriginBundled || !restartRes.RetiredStale || restartRes.Reason != "active_channel_disallowed" {
		t.Fatalf("expected test kit retired after removing env var, got %+v", restartRes)
	}
}

func TestKitUpdaterPreservesNextCacheReuseWhileBlockingTestCacheLeak(t *testing.T) {
	env := setupKitUpdaterTestEnv(t, "0.2.6")
	target := CurrentKitTarget()
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20260325.1a2b3c4d", fakeKitPythonConfig{})
	nextKit := buildRunnableV2ThinKitArchive(t, "0.2.7rc1", strings.Repeat("f", 40), rt, fakeKitPythonConfig{})
	nextRaw, nextSig := signV2KitManifestForArchive(t, env.signer, KitChannelNext, 770, nextKit, nil)

	var nextCheckHits atomic.Int32
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/next/manifest.json":
			nextCheckHits.Add(1)
			_, _ = w.Write(nextRaw)
		case "/cli/localmodels/channels/v4/next/manifest.json.sig":
			_, _ = w.Write([]byte(nextSig))
		case "/cli/localmodels/python/" + rt.version + "/" + target + ".tgz":
			_, _ = w.Write(rt.archiveBytes)
		case "/cli/localmodels/" + nextKit.version + "/" + target + ".tgz":
			_, _ = w.Write(nextKit.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	// Stable daemon: Check(--channel next) followed by channel-less Apply preserves legacy next-cache reuse.
	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		LingerVersion:      "0.2.8",
		DaemonVersion:      "0.90.0",
		UpdateChannel:      KitChannelStable,
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	checkSt, err := updater.Check(context.Background(), KitCheckOptions{Channel: KitChannelNext})
	if err != nil || checkSt.State != KitUpdateStateAvailable || checkSt.AvailableVersion != "0.2.7rc1" {
		t.Fatalf("Check(Channel=next) failed: st=%+v err=%v", checkSt, err)
	}
	applySt, err := updater.Apply(context.Background(), KitApplyOptions{})
	if err != nil || applySt.State != KitUpdateStateUpToDate || applySt.CurrentVersion != "0.2.7rc1" || applySt.Channel != KitChannelNext {
		t.Fatalf("expected channel-less Apply after Check(--channel next) to preserve legacy next cache reuse, got st=%+v err=%v", applySt, err)
	}
	if nextCheckHits.Load() != 1 {
		t.Fatalf("expected cached next manifest to be fetched once and reused, got %d", nextCheckHits.Load())
	}
}
