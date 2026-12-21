// Package kitfixture locates the real, external Kit for Daemon tests.
package kitfixture

import (
	"context"
	"flag"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// Checkout optionally supplies a development Kit checkout or unpacked wheel.
var Checkout = flag.String("kit-checkout", "", "LocalModels Kit checkout or unpacked wheel")

// Python locates the interpreter for tests that supply their own modules.
func Python(t testing.TB) string {
	t.Helper()
	if python := os.Getenv("LINGER_LOCALMODELS_DEV_PYTHON"); python != "" {
		return python
	}
	name := "python3"
	if runtime.GOOS == "windows" {
		name = "python"
	}
	python, err := exec.LookPath(name)
	if err != nil {
		t.Fatal(err)
	}
	return python
}

// Activate installs the native adapter for a single non-parallel test.
func Activate(t testing.TB, prepare func(context.Context, string, string) (*kitpolicy.Prepared, error)) {
	t.Helper()
	python, module := Paths(t)
	kit, err := prepare(t.Context(), python, module)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(kitpolicy.Snapshot().Activate)
	kit.Activate()
}

// Paths resolves the Kit only for tests that need its native module.
func Paths(t testing.TB) (string, string) {
	t.Helper()
	python := Python(t)
	module := *Checkout
	if module == "" {
		module = os.Getenv("LINGER_LOCALMODELS_DEV_MODULE_DIR")
	}
	if module == "" {
		_, file, _, _ := runtime.Caller(0)
		sibling := filepath.Join(filepath.Dir(file), "../../../../../../simplex-localmodels")
		if _, err := os.Stat(sibling); err == nil && os.Getenv("GITHUB_ACTIONS") != "true" {
			module = sibling
		} else {
			pinnedOnce.Do(func() {
				pinnedModule, pinnedErr = preparePinned(python, filepath.Join(filepath.Dir(file), "prepare.py"))
			})
			if pinnedErr != nil {
				t.Fatal(pinnedErr)
			}
			module = pinnedModule
		}
	}
	module, err := filepath.Abs(module)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(filepath.Join(module, "localmodels", "inference.py")); err != nil {
		t.Fatalf("provide a native inference Kit with -kit-checkout or LINGER_LOCALMODELS_DEV_MODULE_DIR, or update the Desktop pin: %v", err)
	}
	return python, module
}

var (
	pinnedOnce   sync.Once
	pinnedModule string
	pinnedErr    error
)

func preparePinned(python, script string) (string, error) {
	cache := os.Getenv("RUNNER_TEMP")
	if cache == "" {
		var err error
		cache, err = os.UserCacheDir()
		if err != nil {
			return "", err
		}
	}
	cache = filepath.Join(cache, "linger-kitfixture")
	if err := privatefs.EnsureDir(cache); err != nil {
		return "", err
	}
	// Go runs multiple test binaries in parallel. Download and unpack once per pin.
	for {
		lock, acquired, err := privatefs.AcquireLock(filepath.Join(cache, "prepare.lock"))
		if err != nil {
			return "", err
		}
		if acquired {
			defer privatefs.ReleaseLock(lock)
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	cmd := exec.Command(python, "-I", "-B", script, cache)
	process.HideWindow(cmd)
	cmd.Stderr = os.Stderr
	output, err := cmd.Output()
	return strings.TrimSpace(string(output)), err
}
