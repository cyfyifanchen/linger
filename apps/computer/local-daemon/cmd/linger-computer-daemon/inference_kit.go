package main

import (
	"context"
	"errors"
	"path/filepath"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

func ensureInferenceKit(ctx context.Context, computer computerconfig.Config, configPath string, env map[string]string, state string, h *localmodels.ToolHandle, configured *localmodels.Tool) error {
	if tool := h.Current(); tool != nil {
		use, err := localmodels.PrepareInferenceKit(ctx, tool.Python, tool.ModuleDirectory)
		if err == nil {
			use()
			return nil
		}
		if h.ActiveOrigin() == localmodels.KitOriginDev || ctx.Err() != nil {
			return err
		}
	}
	// Subscription and saved BYOK profiles can start offline. Never expose an
	// obsolete package to managed loads while Desktop stages a compatible Kit.
	if overlay := localmodels.ReadOverlay(state); (overlay != nil && overlay.Mode != "local") || (overlay == nil && (configured == nil || computer.Desktop != nil)) {
		h.Swap(nil)
		return nil
	}
	opts := buildDaemonKitUpdaterOptions(computer, "", h, nil, state, resolveLingerAppVersion(env), resolveKitFeedURL(env), nil, env, nil, nil, nil)
	if opts.ToolsRoot == "" {
		opts.ToolsRoot = filepath.Join(computer.StateDirectory, "tools", "localmodels")
	}
	if opts.BaseDirectory == "" {
		opts.BaseDirectory = filepath.Join(computer.StateDirectory, "models")
	}
	// Initial activation belongs to the configured Daemon, not the temporary updater.
	var use func()
	opts.PrepareInference = func(ctx context.Context, python, module string) (func(), error) {
		activate, err := localmodels.PrepareInferenceKit(ctx, python, module)
		if err != nil {
			return nil, err
		}
		return func() { use = activate }, nil
	}
	tool, err := localmodels.BootstrapKit(ctx, opts)
	if err != nil {
		return err
	}
	if use == nil {
		return errors.New("Kit inference was not prepared")
	}
	if configured == nil {
		err = computerconfig.InstallLocalModelsTool(configPath, tool)
	} else {
		err = computerconfig.UpdateLocalModelsTool(configPath, tool.Python, tool.ModuleDirectory)
	}
	if err != nil {
		return err
	}
	h.SwapWithOrigin(tool, localmodels.KitOriginActive)
	use()
	return nil
}
