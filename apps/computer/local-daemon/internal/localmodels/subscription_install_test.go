package localmodels

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitfixture"
)

func TestSubscriptionLockMatchesKit(t *testing.T) {
	if *kitfixture.Checkout == "" {
		t.Skip("requires -kit-checkout")
	}
	data, err := os.ReadFile(filepath.Join(*kitfixture.Checkout, "localmodels", "runtime-lock.json"))
	if err != nil {
		t.Fatal(err)
	}
	var want subscriptionPins
	if json.Unmarshal(data, &want) != nil || !reflect.DeepEqual(want, subscription) {
		t.Fatal("refresh subscription-lock.json from the release runtime-lock.json versions and artifacts")
	}
}

func TestSubscriptionInstallPrivateAndVerified(t *testing.T) {
	dir := t.TempDir()
	src, bin := filepath.Join(dir, "runtime.go"), filepath.Join(dir, "runtime.exe")
	if err := os.WriteFile(src, []byte(`package main
import "fmt"
func main(){fmt.Println("runtime 1.2.3")}
`), 0600); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.CommandContext(t.Context(), "go", "build", "-o", bin, src).CombinedOutput(); err != nil {
		t.Fatalf("build fixture: %s %v", out, err)
	}
	binary, err := os.ReadFile(bin)
	if err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{"codex", "claude", "antigravity"} {
		t.Run(kind, func(t *testing.T) {
			root := t.TempDir()
			parent := filepath.Join(root, "tools", kind)
			name := runtimeBinaryName(kind)
			if runtime.GOOS == "windows" {
				name += ".exe"
			}
			if kind == "codex" {
				name = "package/vendor/test/bin/" + name
			} else if kind == "claude" {
				name = "bin/" + name
			}
			data := binary
			item := subscriptionArtifact{Algorithm: "sha256", Format: "binary", Executable: name, MaxBytes: int64(len(binary)) + 1024, Digest: fmt.Sprintf("%x", sha256.Sum256(data))}
			if kind != "claude" {
				var buf bytes.Buffer
				gz := gzip.NewWriter(&buf)
				tw := tar.NewWriter(gz)
				archiveName := name
				if name == "agy" {
					archiveName = "antigravity"
				}
				if err := tw.WriteHeader(&tar.Header{Name: archiveName, Size: int64(len(data)), Mode: 0700}); err != nil {
					t.Fatal(err)
				}
				if _, err := tw.Write(data); err != nil {
					t.Fatal(err)
				}
				if err := tw.Close(); err != nil {
					t.Fatal(err)
				}
				if err := gz.Close(); err != nil {
					t.Fatal(err)
				}
				data = buf.Bytes()
				item.Format = "tar"
				item.Algorithm = "sha512"
				item.Digest = fmt.Sprintf("%x", sha512.Sum512(data))
			}
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				if req.URL.Path == "/unavailable" {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				_, _ = w.Write(data)
			}))
			defer server.Close()
			urls := []string{server.URL + "/unavailable", server.URL}
			target := filepath.Join(parent, "1.2.3")
			if err := os.MkdirAll(target, 0700); err != nil {
				t.Fatal(err)
			}
			sentinel := filepath.Join(target, "retained")
			if err := os.WriteFile(sentinel, []byte("keep"), 0600); err != nil {
				t.Fatal(err)
			}
			install := func(version string) error {
				return item.install(t.Context(), server.Client(), urls, parent, version, nil)
			}
			if err := install("1.2.3"); err == nil {
				t.Fatal("unowned target accepted")
			}
			if body, err := os.ReadFile(sentinel); err != nil || string(body) != "keep" {
				t.Fatal("unowned contents changed")
			}
			if err := os.RemoveAll(target); err != nil {
				t.Fatal(err)
			}
			if err := install("1.2.30"); err == nil {
				t.Fatal("mismatched version published")
			}
			if _, err := os.Lstat(filepath.Join(parent, "1.2.30")); !os.IsNotExist(err) {
				t.Fatal("unexpected target after failed verification")
			}
			var got int64
			if err := item.install(t.Context(), server.Client(), urls, parent, "1.2.3", func(n, _ int64) { got = n }); err != nil {
				t.Fatal(err)
			}
			if got != int64(len(data)) {
				t.Fatal("missing byte progress")
			}
			exe := ResolveHarnessPaths(root, "")[kind]
			if exe != filepath.Join(parent, "1.2.3", filepath.FromSlash(name)) {
				t.Fatalf("private executable not discovered: %s", exe)
			}
			if err := install("1.2.3"); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(sentinel, []byte("keep"), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(exe, []byte("broken"), 0700); err != nil {
				t.Fatal(err)
			}
			if err := item.install(t.Context(), server.Client(), urls[:1], parent, "1.2.3", nil); err == nil {
				t.Fatal("unexpected repair from unavailable source")
			}
			if previous, err := os.ReadFile(exe); err != nil || string(previous) != "broken" {
				t.Fatal("failed repair changed the original")
			}
			if err := install("1.2.3"); err != nil {
				t.Fatalf("repair corrupted executable: %v", err)
			}
			if previous, err := os.ReadFile(sentinel); err != nil || string(previous) != "keep" {
				t.Fatal("repair removed unrelated files")
			}
			if err := os.Remove(filepath.Join(target, "linger-runtime.digest")); err != nil {
				t.Fatal(err)
			}
			marker := fmt.Sprintf(`{"schema":"localmodels.runtime-owned/v1","planId":"%s"}`, strings.Repeat("a", 64))
			if err := os.WriteFile(filepath.Join(target, "localmodels-runtime.json"), []byte(marker), 0600); err != nil {
				t.Fatal(err)
			}
			if err := install("1.2.3"); err != nil {
				t.Fatalf("reuse Kit runtime: %v", err)
			}
			if err := os.Remove(exe); err != nil {
				t.Fatal(err)
			}
			if err := install("1.2.3"); err != nil {
				t.Fatalf("repair missing legacy executable: %v", err)
			}
			item.Digest = "bad"
			if err := install("2.0.0"); err == nil {
				t.Fatal("corrupt update accepted")
			}
			if body, err := os.ReadFile(exe); err != nil || !bytes.Equal(body, binary) {
				t.Fatal("previous executable not preserved")
			}
		})
	}
}
