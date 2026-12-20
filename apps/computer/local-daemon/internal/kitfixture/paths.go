// Package kitfixture locates the real, external Kit for Daemon tests.
package kitfixture

import (
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// Checkout optionally supplies a development Kit checkout or unpacked wheel.
var Checkout = flag.String("kit-checkout", "", "LocalModels Kit checkout or unpacked wheel")

// Paths uses the normal dev override, or a paired checkout beside Linger.
// Test binaries execute the same installed module as the production client.
func Paths() (string, string) {
	if !flag.Parsed() {
		flag.Parse()
	}
	var err error
	python := os.Getenv("LINGER_LOCALMODELS_DEV_PYTHON")
	if python == "" {
		name := "python3"
		if runtime.GOOS == "windows" {
			name = "python"
		}
		python, err = exec.LookPath(name)
		if err != nil {
			panic(err)
		}
	}
	module := *Checkout
	if module == "" {
		module = os.Getenv("LINGER_LOCALMODELS_DEV_MODULE_DIR")
	}
	if module == "" {
		_, file, _, _ := runtime.Caller(0)
		if os.Getenv("GITHUB_ACTIONS") == "true" {
			cmd := exec.Command(python, "-I", "-B", filepath.Join(filepath.Dir(file), "prepare.py"))
			process.HideWindow(cmd)
			cmd.Stderr = os.Stderr
			output, err := cmd.Output()
			if err != nil {
				panic(err)
			}
			module = strings.TrimSpace(string(output))
		} else {
			module = filepath.Join(filepath.Dir(file), "../../../../../../simplex-localmodels")
		}
	}
	module, err = filepath.Abs(module)
	if err != nil {
		panic(err)
	}
	if _, err = os.Stat(filepath.Join(module, "localmodels", "inference.py")); err != nil {
		panic(fmt.Errorf("provide a native inference Kit with -kit-checkout or LINGER_LOCALMODELS_DEV_MODULE_DIR: %w", err))
	}
	return python, module
}
