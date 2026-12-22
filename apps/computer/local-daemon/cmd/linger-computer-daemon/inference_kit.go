package main

import (
	"context"
	"errors"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

func configuredKit(computer computerconfig.Config) *localmodels.Tool {
	tool := computer.LocalModels
	if tool == nil {
		return nil
	}
	return &localmodels.Tool{
		Python: tool.Python, ModuleDirectory: tool.ModuleDirectory,
		StateDirectory: tool.StateDirectory, BaseDirectory: tool.BaseDirectory,
	}
}

func ensureInferenceKit(ctx context.Context, computer computerconfig.Config, configPath string, env map[string]string, state string, h *localmodels.ToolHandle) error {
	overlay := localmodels.ReadOverlay(state)
	required := overlay != nil && overlay.Mode == "local" ||
		overlay == nil && computer.LocalModels != nil && computer.Desktop == nil
	if !required {
		// Only an independent local workload can activate a Kit in the
		// background. Never make a remote login wait for a local adapter.
		if tool := h.Current(); tool != nil {
			if tool.Installed() {
				h.DeferInference()
			} else {
				h.Swap(nil)
			}
		}
		return nil
	}
	if tool := h.Current(); tool != nil {
		use, err := localmodels.PrepareInferenceKit(ctx, tool.Python, tool.ModuleDirectory)
		if err == nil {
			use.Activate()
			return nil
		}
		if h.ActiveOrigin() == localmodels.KitOriginDev || ctx.Err() != nil {
			return err
		}
	}
	if configPath == "" {
		return errors.New("missing Computer config path for Kit installation")
	}
	opts := buildDaemonKitUpdaterOptions(computer, configPath, h, nil, state, resolveLingerAppVersion(env), resolveKitFeedURL(env), nil, env, nil, nil, nil)
	// Initial activation belongs to the configured Daemon, not the temporary updater.
	var use func()
	opts.PrepareInference = func(ctx context.Context, python, module string) (*kitpolicy.Prepared, error) {
		candidate, err := localmodels.PrepareInferenceKit(ctx, python, module)
		if err != nil {
			return nil, err
		}
		return &kitpolicy.Prepared{Policy: candidate.Policy, Activate: func() { use = candidate.Activate }}, nil
	}
	tool, err := localmodels.BootstrapKit(ctx, opts)
	if err != nil {
		return err
	}
	if use == nil {
		return errors.New("Kit inference was not prepared")
	}
	if err := opts.UpdateComputerConfig(tool.Python, tool.ModuleDirectory); err != nil {
		return err
	}
	h.SwapWithOrigin(tool, localmodels.KitOriginActive)
	use()
	return nil
}
