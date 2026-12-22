package runtimesetup

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func (m *Manager) install(ctx context.Context, runtimeKind string, forceUpdate bool) (wire.RuntimeSetupStatus, error) {
	discovered := m.currentDiscoveredStatus(runtimeKind)
	if !forceUpdate {
		if (discovered == "error" || discovered == "unknown") && m.opts.RefreshDiagnostics != nil {
			refreshCtx, refreshCancel := context.WithTimeout(ctx, 20*time.Second)
			m.opts.RefreshDiagnostics(refreshCtx)
			refreshCancel()
			discovered = m.currentDiscoveredStatus(runtimeKind)
		}
		if discovered == "ready" {
			return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "ready"}, nil
		}
		if discovered == "authentication_required" {
			return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "installed"}, nil
		}
	}
	isUpdate := forceUpdate || discovered == "incompatible"

	var prevCancel context.CancelFunc
	var prevStop func()
	m.mu.Lock()
	if job := m.jobs[runtimeKind]; job != nil && job.status.Phase == "installing" {
		current := cloneStatus(job.status)
		m.mu.Unlock()
		return current, nil
	}
	if job := m.jobs[runtimeKind]; job != nil {
		prevCancel = job.cancel
		prevStop = job.stop
	}
	m.gen++
	gen := m.gen
	installCtx, cancel := context.WithTimeout(context.Background(), installTimeout)
	job := &runtimeJob{
		status:   wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "installing"},
		isUpdate: isUpdate,
		cancel:   cancel,
		gen:      gen,
	}
	m.jobs[runtimeKind] = job
	initial := cloneStatus(job.status)
	m.mu.Unlock()

	if prevCancel != nil {
		prevCancel()
	}
	if prevStop != nil {
		prevStop()
	}
	m.emit(initial)

	env := m.environment()
	var updateExecutable string
	if isUpdate && runtimeKind == "antigravity" {
		if resolved, resolveErr := m.resolveExecutable(runtimeKind, env); resolveErr == nil {
			updateExecutable = resolved
		}
	}

	go m.executeInstallJob(installCtx, cancel, runtimeKind, gen, isUpdate, updateExecutable, env)

	return initial, nil
}

func (m *Manager) executeInstallJob(
	installCtx context.Context,
	cancel context.CancelFunc,
	runtimeKind string,
	gen uint64,
	isUpdate bool,
	updateExecutable string,
	env map[string]string,
) {
	defer cancel()
	reportProgress := func(completed, total int64) {
		if completed < 0 {
			completed = 0
		}
		progress := &wire.RuntimeSetupProgress{
			Completed: uint64(completed),
		}
		if total > 0 {
			totalCopy := uint64(total)
			progress.Total = &totalCopy
		}
		m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
			Runtime:  runtimeKind,
			Phase:    "installing",
			Progress: progress,
		})
	}

	if err := m.runInstall(installCtx, runtimeKind, isUpdate, updateExecutable, env, reportProgress); err != nil {
		if installCtx.Err() == context.Canceled {
			return
		}
		m.reportInstallFailure(runtimeKind, gen, isUpdate, err)
		return
	}
	m.finalizeInstallStatus(runtimeKind, gen)
}

func (m *Manager) reportInstallFailure(runtimeKind string, gen uint64, isUpdate bool, err error) {
	slog.Warn("runtime_setup.install_failed", "runtime", runtimeKind, "update", isUpdate, "error", redact.Text(err.Error()))
	code := "RUNTIME_INSTALL_FAILED"
	prefix := "Installation failed: "
	retryable := true
	if isUpdate {
		code = "RUNTIME_UPDATE_FAILED"
		prefix = "Update failed: "
	}
	var harnessErr *localmodels.HarnessError
	if errors.As(err, &harnessErr) {
		if harnessErr.Code != "" {
			code = harnessErr.Code
		}
		retryable = harnessErr.Retryable
		prefix = ""
	}
	m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
		Runtime: runtimeKind,
		Phase:   "failed",
		Error: &wire.AgentRunnerError{
			Code:      code,
			Message:   prefix + truncateMessage(redact.Text(err.Error()), 240),
			Retryable: retryable,
		},
	})
}

func (m *Manager) finalizeInstallStatus(runtimeKind string, gen uint64) {
	if m.opts.RefreshDiagnostics != nil {
		refreshCtx, refreshCancel := context.WithTimeout(context.Background(), 30*time.Second)
		m.opts.RefreshDiagnostics(refreshCtx)
		refreshCancel()
	}
	if m.opts.CurrentStatus != nil {
		switch m.currentDiscoveredStatus(runtimeKind) {
		case "ready":
			m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
				Runtime: runtimeKind,
				Phase:   "ready",
			})
			return
		case "not_installed", "error":
			m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
				Runtime: runtimeKind,
				Phase:   "failed",
				Error: &wire.AgentRunnerError{
					Code:      "RUNTIME_INSTALL_FAILED",
					Message:   "Installation completed, but the CLI was not detected yet. Try again.",
					Retryable: true,
				},
			})
			return
		case "incompatible":
			m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
				Runtime: runtimeKind,
				Phase:   "failed",
				Error: &wire.AgentRunnerError{
					Code:      "RUNTIME_UPDATE_FAILED",
					Message:   "Update completed, but an older version is still active on this Computer. Try again.",
					Retryable: true,
				},
			})
			return
		}
	}
	m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
		Runtime: runtimeKind,
		Phase:   "installed",
	})
}

func (m *Manager) runInstall(
	ctx context.Context,
	runtimeKind string,
	isUpdate bool,
	updateExecutable string,
	env map[string]string,
	onProgress func(completed, total int64),
) error {
	if m.opts.InstallRunner != nil {
		if isUpdate && runtimeKind == "antigravity" && updateExecutable != "" && m.opts.UpdateRunner != nil {
			return m.opts.UpdateRunner(ctx, runtimeKind, updateExecutable, env)
		}
		return m.opts.InstallRunner(ctx, runtimeKind, env, onProgress)
	}
	if tool := m.currentTool(); tool != nil && tool.Installed() {
		progressFn := func(progress localmodels.HarnessProgress) {
			if onProgress != nil {
				onProgress(progress.Completed, progress.Total)
			}
		}
		var err error
		if isUpdate {
			_, err = tool.UpdateHarness(ctx, env, m.opts.HarnessRoot, runtimeKind, m.opts.NodeExecutable, progressFn)
		} else {
			_, err = tool.InstallHarness(ctx, env, m.opts.HarnessRoot, runtimeKind, m.opts.NodeExecutable, progressFn)
		}
		if err == nil {
			return nil
		}
		var harnessErr *localmodels.HarnessError
		if errors.As(err, &harnessErr) && harnessErr.UnsupportedRuntime {
			// Older localmodels kits during rolling upgrades may not include newly
			// added runtimes such as Antigravity yet; fall back to the official installer.
			slog.Warn("runtime_setup.harness_unsupported_fallback", "runtime", runtimeKind, "error", harnessErr.Message)
			return m.runFallbackInstall(ctx, runtimeKind, isUpdate, updateExecutable, env)
		}
		return err
	}
	if m.opts.HarnessRoot != "" {
		return localmodels.InstallSubscriptionRuntime(ctx, m.opts.HarnessRoot, runtimeKind, env, onProgress)
	}
	return m.runFallbackInstall(ctx, runtimeKind, isUpdate, updateExecutable, env)
}

func (m *Manager) runFallbackInstall(
	ctx context.Context,
	runtimeKind string,
	wasIncompatible bool,
	updateExecutable string,
	env map[string]string,
) error {
	if wasIncompatible && runtimeKind == "antigravity" && updateExecutable != "" {
		if m.opts.UpdateRunner != nil {
			return m.opts.UpdateRunner(ctx, runtimeKind, updateExecutable, env)
		}
		return runAntigravityUpdater(ctx, updateExecutable, env)
	}
	return runOfficialInstaller(ctx, runtimeKind, env)
}

func runAntigravityUpdater(ctx context.Context, executable string, env map[string]string) error {
	cmd := exec.CommandContext(ctx, executable, "update")
	return runSetupCommand(ctx, cmd, env)
}

func runOfficialInstaller(ctx context.Context, runtimeKind string, env map[string]string) error {
	var cmd *exec.Cmd
	switch runtimeKind {
	case "codex":
		pkg := "@openai/codex@latest"
		if runtime.GOOS == "windows" {
			cmd = exec.CommandContext(ctx, "cmd.exe", "/C", "npm install -g "+pkg)
		} else {
			cmd = exec.CommandContext(ctx, "bash", "-c", "npm install -g "+pkg)
		}
	default:
		scriptURL := officialInstallURL(runtimeKind, runtime.GOOS == "windows")
		if scriptURL == "" {
			return fmt.Errorf("unsupported runtime %q", runtimeKind)
		}
		switch runtime.GOOS {
		case "windows":
			psCommand := fmt.Sprintf("$ErrorActionPreference = 'Stop'; $Global:LASTEXITCODE = 0; irm %s | iex; if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }", scriptURL)
			cmd = exec.CommandContext(ctx, "powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psCommand)
		default:
			cmd = exec.CommandContext(ctx, "bash", "-c", fmt.Sprintf("set -o pipefail; curl -fsSL %s | bash", scriptURL))
		}
	}
	return runSetupCommand(ctx, cmd, env)
}

func runSetupCommand(ctx context.Context, cmd *exec.Cmd, env map[string]string) error {
	cmd.Env = envList(env)
	if home := resolveHomeDir(env); home != "" {
		cmd.Dir = home
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := process.Run(ctx, cmd, 2*time.Second); err != nil {
		tail := strings.TrimSpace(stderr.String())
		if tail != "" {
			lines := strings.Split(tail, "\n")
			return errors.New(strings.TrimSpace(lines[len(lines)-1]))
		}
		return err
	}
	return nil
}

func officialInstallURL(runtimeKind string, windows bool) string {
	switch runtimeKind {
	case "claude":
		if windows {
			return "https://claude.ai/install.ps1"
		}
		return "https://claude.ai/install.sh"
	case "antigravity":
		if windows {
			return "https://antigravity.google/cli/install.ps1"
		}
		return "https://antigravity.google/cli/install.sh"
	default:
		return ""
	}
}
