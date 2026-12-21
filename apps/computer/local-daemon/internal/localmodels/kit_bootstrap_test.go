package localmodels

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitfixture"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
)

func signedBootstrapOptions(t *testing.T) (KitUpdaterOptions, *atomic.Int32) {
	t.Helper()
	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
	arch := buildRunnableKitArchive(t, MinimumInferenceKitVersion, strings.Repeat("9", 40), fakeKitPythonConfig{})
	raw, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 122, arch, nil, nil)
	var requests atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		switch {
		case r.URL.Path == "/cli/localmodels/channels/next/manifest.json":
			_, _ = w.Write(raw)
		case r.URL.Path == "/cli/localmodels/channels/next/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		case strings.HasSuffix(r.URL.Path, ".tgz"):
			_, _ = w.Write(arch.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	opts := KitUpdaterOptions{ToolsRoot: filepath.Join(t.TempDir(), "tools", "localmodels"), StateDirectory: env.stateDir, BaseDirectory: env.baseDir, ComputerID: "comp-1", LingerVersion: "0.2.5", DaemonVersion: "0.75.0", UpdateChannel: KitChannelNext, PublicKeys: env.signer.publicKeys(), HTTPClient: newRoutedTLSClient(server), DisableNpmFallback: true}
	return opts, &requests
}

func TestOfflineKitRecoveryRestoresPolicyOnConfigFailure(t *testing.T) {
	opts, _ := signedBootstrapOptions(t)
	opts.ToolHandle = NewToolHandle(nil)
	opts.Library = New(Options{ToolHandle: opts.ToolHandle, JobDirectory: t.TempDir()})
	defer opts.Library.Close()
	previous := kitpolicy.Snapshot()
	t.Cleanup(previous.Activate)
	python, module := kitfixture.Paths(t)
	candidate, err := PrepareInferenceKit(t.Context(), python, module)
	if err != nil {
		t.Fatal(err)
	}
	opts.PrepareInference = func(context.Context, string, string) (*kitpolicy.Prepared, error) {
		return candidate, nil
	}
	blocked := errors.New("config busy")
	opts.UpdateComputerConfig = func(string, string) error {
		if kitpolicy.Current() != candidate.Policy || opts.ToolHandle.Current() == nil {
			t.Error("offline recovery persisted an unverified Kit")
		}
		return blocked
	}
	updater := NewKitUpdater(opts)
	defer updater.Close()
	if _, err := updater.Apply(t.Context(), KitApplyOptions{}); !errors.Is(err, blocked) {
		t.Fatalf("expected config failure, got %v", err)
	}
	if kitpolicy.Current() != previous.Policy || opts.ToolHandle.Current() != nil {
		t.Fatal("failed first install left the candidate active")
	}
	blocked = nil
	if _, err := updater.Apply(t.Context(), KitApplyOptions{}); err != nil || kitpolicy.Current() != candidate.Policy || opts.ToolHandle.Current() == nil {
		t.Fatalf("failed to recover after config became writable: %v", err)
	}
}

func TestBootstrapKitSignedFirstInstallAndOfflineRestart(t *testing.T) {
	opts, requests := signedBootstrapOptions(t)
	opts.PrepareInference = func(context.Context, string, string) (*kitpolicy.Prepared, error) {
		return nil, errors.New("unsupported inference version")
	}
	if _, err := BootstrapKit(t.Context(), opts); err == nil || requests.Load() == 0 {
		t.Fatal("incompatible adapter accepted")
	}
	var published int
	opts.PrepareInference = func(ctx context.Context, python, module string) (*kitpolicy.Prepared, error) {
		if !filepath.IsAbs(python) || !filepath.IsAbs(module) {
			return nil, errors.New("missing candidate paths")
		}
		return &kitpolicy.Prepared{Policy: kitpolicy.Current(), Activate: func() { published++ }}, nil
	}
	tool, err := BootstrapKit(t.Context(), opts)
	if err != nil {
		t.Fatal(err)
	}
	if tool.StateDirectory != opts.StateDirectory || tool.BaseDirectory != opts.BaseDirectory || !tool.installed() || published != 1 {
		t.Fatal("missing initial binding")
	}
	n := requests.Load()
	again, err := BootstrapKit(t.Context(), opts)
	if err != nil || again.Python != tool.Python || requests.Load() != n || published != 2 {
		t.Fatalf("restart should require no network: %+v %v", again, err)
	}
}

func TestInferenceKitRollbackAvailability(t *testing.T) {
	for _, tc := range []struct {
		bundled, previous string
	}{
		{"0.2.5", MinimumInferenceKitVersion},
		{MinimumInferenceKitVersion, "0.2.5"},
	} {
		t.Run(tc.bundled, func(t *testing.T) {
			env := setupKitUpdaterTestEnv(t, tc.bundled)
			snapshot := func(version, digit string) (ActiveKitSnapshot, *Tool) {
				sha, commit := strings.Repeat(digit, 64), strings.Repeat(digit, 40)
				dir, py, module, digest := createFakeKitDir(t, env.toolsRoot, sha, version, commit)
				raw, sig := buildSignedTestManifest(t, env.signer, KitChannelNext, version, sha, commit, digest, "0.2.2")
				return ActiveKitSnapshot{
					ManifestRaw: string(raw), Signature: sig, Target: CurrentKitTarget(),
					KitDir: dir, UpdatedAt: "2026-12-06T01:02:03Z",
				}, &Tool{Python: py, ModuleDirectory: module, StateDirectory: env.stateDir, BaseDirectory: env.baseDir}
			}
			current, tool := snapshot("0.2.7", "a")
			prev, _ := snapshot(tc.previous, "b")
			env.handle.SwapWithOrigin(tool, KitOriginActive)
			updater := NewKitUpdater(KitUpdaterOptions{
				ToolHandle: env.handle, BundledTool: env.bundled, ToolsRoot: env.toolsRoot,
				StateDirectory: env.stateDir, BaseDirectory: env.baseDir,
				LingerVersion: "0.2.5", DaemonVersion: "0.75.0", UpdateChannel: KitChannelNext,
				PublicKeys: env.signer.publicKeys(), PrepareInference: PrepareInferenceKit, DisableAutoCheck: true,
			})
			defer updater.Close()
			check := func(previous *ActiveKitSnapshot, want string) {
				t.Helper()
				if err := WriteActiveKitRecord(env.toolsRoot, ActiveKitRecord{
					Schema: ActiveKitRecordSchema, ManifestRaw: current.ManifestRaw, Signature: current.Signature,
					Target: current.Target, KitDir: current.KitDir, UpdatedAt: current.UpdatedAt, Previous: previous,
				}); err != nil {
					t.Fatal(err)
				}
				st := updater.Status()
				if st.RollbackAvailable != (want == MinimumInferenceKitVersion) || st.PreviousVersion != want {
					t.Errorf("target %q: rollback available=%t, version=%q", want, st.RollbackAvailable, st.PreviousVersion)
				}
			}
			check(nil, tc.bundled)
			check(&prev, tc.previous)
		})
	}
}

func TestPrepareInferenceKitRejectsOldAndInvalidCandidates(t *testing.T) {
	dir := t.TempDir()
	pkg := filepath.Join(dir, "localmodels")
	if err := os.Mkdir(pkg, 0700); err != nil {
		t.Fatal(err)
	}
	python := filepath.Join(dir, "python")
	if err := os.WriteFile(filepath.Join(pkg, "inference.py"), []byte("def main(): return 1"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, version := range []string{"", "invalid", "0.2.4", "0.2.5rc1", "0.2.5-rc.1", MinimumInferenceKitVersion, "0.2.5", "0.3.0"} {
		if err := os.WriteFile(filepath.Join(pkg, "__init__.py"), []byte(`__version__ = "`+version+`"`), 0600); err != nil {
			t.Fatal(err)
		}
		_, err := PrepareInferenceKit(t.Context(), python, dir)
		if err == nil {
			t.Fatalf("accepted broken Kit %q", version)
		}
		blocked := strings.Contains(err.Error(), MinimumInferenceKitVersion)
		if want := version == "" || version == "invalid" || version == "0.2.4" || version == "0.2.5rc1" || version == "0.2.5-rc.1" || version == "0.2.5"; blocked != want {
			t.Errorf("wrong Kit gate for %q: %v", version, err)
		}
	}
}
