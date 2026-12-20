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
)

func TestBootstrapKitSignedFirstInstallAndOfflineRestart(t *testing.T) {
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
	defer server.Close()
	opts := KitUpdaterOptions{ToolsRoot: filepath.Join(t.TempDir(), "tools", "localmodels"), StateDirectory: env.stateDir, BaseDirectory: env.baseDir, ComputerID: "comp-1", LingerVersion: "0.2.5", DaemonVersion: "0.75.0", UpdateChannel: KitChannelNext, PublicKeys: env.signer.publicKeys(), HTTPClient: newRoutedTLSClient(server), DisableNpmFallback: true}
	opts.PrepareInference = func(context.Context, string, string) (func(), error) {
		return nil, errors.New("unsupported inference version")
	}
	if _, err := BootstrapKit(t.Context(), opts); err == nil || requests.Load() == 0 {
		t.Fatal("incompatible adapter accepted")
	}
	var published int
	opts.PrepareInference = func(ctx context.Context, python, module string) (func(), error) {
		if !filepath.IsAbs(python) || !filepath.IsAbs(module) {
			return nil, errors.New("missing candidate paths")
		}
		return func() { published++ }, nil
	}
	tool, err := BootstrapKit(t.Context(), opts)
	if err != nil {
		t.Fatal(err)
	}
	if tool.StateDirectory != env.stateDir || tool.BaseDirectory != env.baseDir || !tool.installed() || published != 1 {
		t.Fatal("missing initial binding")
	}
	n := requests.Load()
	again, err := BootstrapKit(t.Context(), opts)
	if err != nil || again.Python != tool.Python || requests.Load() != n || published != 2 {
		t.Fatalf("restart should require no network: %+v %v", again, err)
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
