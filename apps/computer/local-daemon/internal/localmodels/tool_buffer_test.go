package localmodels

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func TestToolBufferedOutputWithLiveDescendant(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, exit := range []int{0, 17} {
		t.Run(strconv.Itoa(exit), func(t *testing.T) {
			outputDir, controlDir := t.TempDir(), t.TempDir()
			ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
			defer cancel()
			tool := Tool{Python: executable, ModuleDirectory: controlDir}
			args := []string{"-test.run=^TestToolBufferedFixture$", "--", "command", strconv.Itoa(exit), controlDir}
			stdout, stderr, code, err := tool.runBuffered(ctx, nil, outputDir, "output", 4, args, []byte("proof-data"))
			if err != nil || code != exit || string(stdout) != "proo" {
				t.Fatalf("tool returned stdout %q, code %d, error %v", stdout, code, err)
			}

			// Release the descendant only after examining the output directory.
			entries, readErr := os.ReadDir(outputDir)
			if err := os.WriteFile(filepath.Join(controlDir, "release"), nil, 0o600); err != nil {
				t.Fatal(err)
			}
			if err := waitForBufferedFixtureFile(ctx, filepath.Join(controlDir, "done")); err != nil {
				t.Fatalf("descendant could not write again using the inherited output handles: %v", err)
			}
			if readErr != nil || len(entries) != 0 {
				t.Errorf("temporary output directory while descendant was alive: %v, error %v", entries, readErr)
			}
			if exit == 0 && len(stderr) != 0 {
				t.Errorf("successful tool returned unexpected stderr: %q", stderr)
			}
			if exit != 0 && string(stderr) != strings.Repeat("e", 4096) {
				t.Errorf("stderr length = %d, expected 4096 diagnostic bytes", len(stderr))
			}
		})
	}
}

func TestToolBufferedOutputRemovesFilesWhenStartFails(t *testing.T) {
	dir := t.TempDir()
	tool := Tool{Python: filepath.Join(dir, "missing"), ModuleDirectory: dir}
	stdout, stderr, code, err := tool.runBuffered(t.Context(), nil, dir, "output", 1024, nil, nil)
	if err == nil || code != -1 || stdout != nil || stderr != nil {
		t.Fatalf("missing tool returned stdout %q, stderr %q, code %d, error %v", stdout, stderr, code, err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 0 {
		t.Fatalf("temporary output directory after failed start: %v, error %v", entries, err)
	}
}

func TestToolBufferedFixture(t *testing.T) {
	args := os.Args
	if len(args) != 6 || args[2] != "--" {
		return
	}
	dir := args[5]
	if args[3] == "descendant" {
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
		if err := waitForBufferedFixtureFile(ctx, filepath.Join(dir, "release")); err != nil {
			t.Fatal(err)
		}
		if _, err := fmt.Fprint(os.Stdout, "descendant stdout"); err != nil {
			t.Fatal(err)
		}
		if _, err := fmt.Fprint(os.Stderr, "descendant stderr"); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "done"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		os.Exit(0)
	}
	child := exec.Command(args[0], args[1], "--", "descendant", args[4], dir)
	child.Stdout, child.Stderr = os.Stdout, os.Stderr
	process.Prepare(child)
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	if err := child.Process.Release(); err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(os.Stdout, os.Stdin); err != nil {
		t.Fatal(err)
	}
	if _, err := fmt.Fprint(os.Stderr, strings.Repeat("e", 5000)); err != nil {
		t.Fatal(err)
	}
	code, err := strconv.Atoi(args[4])
	if err != nil {
		t.Fatal(err)
	}
	os.Exit(code)
}

func waitForBufferedFixtureFile(ctx context.Context, path string) error {
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}
