// Package runtimesetup installs or updates supported subscription coding CLIs
// (Codex, Claude Code, and Antigravity) using the pinned native subscription
// pipeline (with official installer fallback for standalone CLI Computers) and
// drives their web OAuth sign-in flows without requiring the user to open a
// terminal.
package runtimesetup

import (
	"context"
	"os"
	"os/user"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	installTimeout       = 20 * time.Minute
	oauthWaitTimeout     = 15 * time.Minute
	oauthStartBudget     = 20 * time.Second
	antigravityPollEvery = 2 * time.Second
)

// SetupError is a structured, owner-visible failure from runtime setup.
type SetupError struct {
	Code      string
	Message   string
	Retryable bool
}

func (e *SetupError) Error() string { return e.Message }

// ActRequest carries one runtime setup operation from either the Runner
// Gateway or the headless CLI subcommand.
type ActRequest struct {
	Runtime string
	Action  string
	Method  string
	Code    string
}

// Options configures a Manager for one Local Computer Daemon or headless setup
// invocation.
type Options struct {
	// HarnessRoot is the private installation root. Standalone Computers
	// without one use the official installer.
	HarnessRoot string
	// OnEvent receives status transitions and download byte progress updates.
	OnEvent func(wire.RuntimeSetupStatus)
	// ResolveEnvironment returns the current runtime environment map.
	ResolveEnvironment func() map[string]string
	// ResolveDiscoveryOptions returns the full DiscoveryOptions used by the
	// Daemon (including configured, managed, and bundled runtime paths).
	ResolveDiscoveryOptions func() provider.DiscoveryOptions
	// CurrentExecutable returns the currently discovered winning executable
	// path for runtimeKind when known.
	CurrentExecutable func(runtimeKind string) string
	// CurrentStatus returns the latest discovered status ("not_installed",
	// "incompatible", "authentication_required", "ready", etc.) for a runtime kind.
	CurrentStatus func(runtimeKind string) string
	// RefreshDiagnostics runs discovery and publishes updated diagnostics.
	RefreshDiagnostics func(ctx context.Context)
	// ProbeRuntimeReady performs a lightweight single-runtime auth readiness
	// check (without probing other runtimes or fetching model catalogs) during
	// background OAuth polling. When nil, Manager falls back to
	// RefreshDiagnostics + CurrentStatus.
	ProbeRuntimeReady func(ctx context.Context, runtimeKind string) bool
	// InstallRunner overrides the installer in tests.
	InstallRunner func(ctx context.Context, runtimeKind string, env map[string]string, onProgress func(completed, total int64)) error
	// UpdateRunner overrides the in-place updater command in tests when updating
	// an incompatible installation without a managed root.
	UpdateRunner func(ctx context.Context, runtimeKind, executable string, env map[string]string) error
	// LoginStarter overrides the OAuth starter in tests.
	LoginStarter func(ctx context.Context, runtimeKind, executable, method string, env map[string]string) (*OAuthSession, error)
}

type runtimeJob struct {
	status          wire.RuntimeSetupStatus
	method          string
	isUpdate        bool
	startingLogin   bool
	browserCaptured bool
	cancel          context.CancelFunc
	stop            func()
	submitCode      func(string) error
	gen             uint64
}

// Manager coordinates background install, update, and OAuth login jobs per
// managed runtime.
type Manager struct {
	opts Options

	mu   sync.Mutex
	jobs map[string]*runtimeJob
	gen  uint64
}

// New creates a Manager for supported runtime setup flows.
func New(opts Options) *Manager {
	return &Manager{
		opts: opts,
		jobs: make(map[string]*runtimeJob),
	}
}

// Close cancels any running setup or OAuth helper processes.
func (m *Manager) Close() {
	m.mu.Lock()
	jobs := m.jobs
	m.jobs = make(map[string]*runtimeJob)
	m.mu.Unlock()
	for _, job := range jobs {
		if job.cancel != nil {
			job.cancel()
		}
		if job.stop != nil {
			job.stop()
		}
	}
}

// BrowserCaptured reports whether the active OAuth session for runtimeKind
// received its authorization URL through the $BROWSER capture hook (meaning
// the CLI deferred to $BROWSER instead of opening a browser window itself).
func (m *Manager) BrowserCaptured(runtimeKind string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if job := m.jobs[runtimeKind]; job != nil {
		return job.browserCaptured
	}
	return false
}

// Act dispatches a status, install, update, login, submit_code, or cancel action.
func (m *Manager) Act(ctx context.Context, req ActRequest) (wire.RuntimeSetupStatus, error) {
	if !isSupportedRuntime(req.Runtime) {
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_SETUP_UNSUPPORTED",
			Message:   "One-click setup is not supported for this runtime",
			Retryable: false,
		}
	}
	switch req.Action {
	case "status":
		return m.status(req.Runtime), nil
	case "install":
		return m.install(ctx, req.Runtime, false)
	case "update":
		return m.install(ctx, req.Runtime, true)
	case "login":
		return m.login(ctx, req.Runtime, strings.TrimSpace(req.Method))
	case "submit_code":
		return m.submitCode(req.Runtime, strings.TrimSpace(req.Code))
	case "cancel":
		return m.cancel(req.Runtime), nil
	default:
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_SETUP_INVALID",
			Message:   "Unsupported runtime setup action",
			Retryable: false,
		}
	}
}

func (m *Manager) emit(status wire.RuntimeSetupStatus) {
	if m.opts.OnEvent != nil {
		m.opts.OnEvent(cloneStatus(status))
	}
}

func (m *Manager) currentDiscoveredStatus(runtimeKind string) string {
	if m.opts.CurrentStatus == nil {
		return ""
	}
	return m.opts.CurrentStatus(runtimeKind)
}

func (m *Manager) status(runtimeKind string) wire.RuntimeSetupStatus {
	discovered := m.currentDiscoveredStatus(runtimeKind)
	var toCancel context.CancelFunc
	var toStop func()
	m.mu.Lock()
	job := m.jobs[runtimeKind]
	if discovered == "ready" {
		if job != nil {
			// Let Codex and Claude finish replying to their localhost OAuth
			// callback and exit naturally after writing credentials; only stop
			// interactive TUI sign-ins (Antigravity) or non-active phases here.
			activeCallbackOAuth := runtimeKind != "antigravity" &&
				(job.startingLogin || job.status.Phase == "awaiting_oauth" || job.status.Phase == "completing")
			if !activeCallbackOAuth && (job.startingLogin || job.status.Phase == "awaiting_oauth" || job.status.Phase == "completing" || job.status.Phase == "installed" || job.status.Phase == "idle") {
				toCancel = job.cancel
				toStop = job.stop
				delete(m.jobs, runtimeKind)
			}
		}
		if job == nil || (job.status.Phase != "installing" && !(job.status.Phase == "failed" && job.isUpdate)) {
			m.mu.Unlock()
			if toCancel != nil {
				toCancel()
			}
			if toStop != nil {
				toStop()
			}
			return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "ready"}
		}
	}
	if job != nil && !job.startingLogin {
		current := cloneStatus(job.status)
		m.mu.Unlock()
		return current
	}
	m.mu.Unlock()
	if discovered == "authentication_required" {
		return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "installed"}
	}
	return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "idle"}
}

func (m *Manager) cancel(runtimeKind string) wire.RuntimeSetupStatus {
	var toCancel context.CancelFunc
	var toStop func()
	m.mu.Lock()
	if job := m.jobs[runtimeKind]; job != nil {
		toCancel = job.cancel
		toStop = job.stop
		delete(m.jobs, runtimeKind)
	}
	m.mu.Unlock()
	if toCancel != nil {
		toCancel()
	}
	if toStop != nil {
		toStop()
	}
	return m.status(runtimeKind)
}

func (m *Manager) submitCode(runtimeKind, code string) (wire.RuntimeSetupStatus, error) {
	if !isValidAuthCode(code) {
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_SETUP_INVALID",
			Message:   "Invalid authorization code",
			Retryable: false,
		}
	}
	m.mu.Lock()
	job := m.jobs[runtimeKind]
	if job == nil || job.status.Phase != "awaiting_oauth" || job.status.AcceptsCode == nil || !*job.status.AcceptsCode || job.submitCode == nil {
		m.mu.Unlock()
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_LOGIN_FAILED",
			Message:   "There is no active sign-in waiting for an authorization code",
			Retryable: true,
		}
	}
	submit := job.submitCode
	snapshot := cloneStatus(job.status)
	m.mu.Unlock()

	if err := submit(code); err != nil {
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_LOGIN_FAILED",
			Message:   "Native sign-in could not accept the authorization code. Retry or sign in later.",
			Retryable: true,
		}
	}
	return snapshot, nil
}

func (m *Manager) updateJob(runtimeKind string, gen uint64, status wire.RuntimeSetupStatus) {
	updated := false
	m.mu.Lock()
	if job := m.jobs[runtimeKind]; job != nil && job.gen == gen {
		job.status = cloneStatus(status)
		updated = true
	}
	m.mu.Unlock()
	if updated {
		m.emit(status)
	}
}

func (m *Manager) environment() map[string]string {
	env := map[string]string{}
	if m.opts.ResolveEnvironment != nil {
		for key, value := range m.opts.ResolveEnvironment() {
			env[key] = value
		}
	} else {
		for _, entry := range os.Environ() {
			if key, value, ok := strings.Cut(entry, "="); ok {
				env[key] = value
			}
		}
	}
	if env["HOME"] == "" {
		if home, err := os.UserHomeDir(); err == nil {
			env["HOME"] = home
		}
	}
	return env
}

func envLookupCaseInsensitive(env map[string]string, target string) string {
	if value := strings.TrimSpace(env[target]); value != "" {
		return value
	}
	for key, value := range env {
		if strings.EqualFold(key, target) {
			if trimmed := strings.TrimSpace(value); trimmed != "" {
				return trimmed
			}
		}
	}
	return ""
}

func resolveHomeDir(env map[string]string) string {
	if home := envLookupCaseInsensitive(env, "HOME"); home != "" {
		return home
	}
	if home := envLookupCaseInsensitive(env, "USERPROFILE"); home != "" {
		return home
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		return strings.TrimSpace(home)
	}
	if current, err := user.Current(); err == nil && strings.TrimSpace(current.HomeDir) != "" {
		return strings.TrimSpace(current.HomeDir)
	}
	return ""
}

func (m *Manager) resolveExecutable(runtimeKind string, env map[string]string) (string, error) {
	if m.opts.CurrentExecutable != nil {
		if candidate := strings.TrimSpace(m.opts.CurrentExecutable(runtimeKind)); candidate != "" {
			if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
				return candidate, nil
			}
		}
	}
	var discoveryOpts provider.DiscoveryOptions
	if m.opts.ResolveDiscoveryOptions != nil {
		discoveryOpts = m.opts.ResolveDiscoveryOptions()
	}
	discoveryOpts.Environment = env
	return provider.ResolveExecutable(context.Background(), runtimeKind, discoveryOpts)
}

func cloneStatus(status wire.RuntimeSetupStatus) wire.RuntimeSetupStatus {
	if status.Error != nil {
		copied := *status.Error
		status.Error = &copied
	}
	if status.AcceptsCode != nil {
		copied := *status.AcceptsCode
		status.AcceptsCode = &copied
	}
	if status.Progress != nil {
		copied := *status.Progress
		if status.Progress.Total != nil {
			total := *status.Progress.Total
			copied.Total = &total
		}
		status.Progress = &copied
	}
	return status
}

func envList(env map[string]string) []string {
	entries := make([]string, 0, len(env))
	for key, value := range env {
		entries = append(entries, key+"="+value)
	}
	slices.Sort(entries)
	return entries
}

func truncateMessage(text string, limit int) string {
	runes := []rune(strings.TrimSpace(text))
	if len(runes) <= limit {
		return string(runes)
	}
	return string(runes[:limit])
}
