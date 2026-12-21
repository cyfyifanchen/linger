package localmodels

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// MinimumInferenceKitVersion is the first Kit with native inference support.
const MinimumInferenceKitVersion = "0.2.6rc1"

func supportsInferenceKit(version string) bool {
	cmp, err := CompareKitVersion(version, MinimumInferenceKitVersion)
	return err == nil && cmp >= 0
}

// PrepareInferenceKit rejects obsolete and unversioned tools before executing Python.
// A version alone cannot prove the package is intact or speaks the expected protocol.
func PrepareInferenceKit(ctx context.Context, python, module string) (*kitpolicy.Prepared, error) {
	tool := Tool{Python: python, ModuleDirectory: module}
	if !supportsInferenceKit(tool.VersionFromDisk()) {
		return nil, fmt.Errorf("localmodels Kit %s or later is required", MinimumInferenceKitVersion)
	}
	if readEngineUpdatePolicy(filepath.Join(module, "localmodels")) == nil {
		return nil, fmt.Errorf("invalid Kit engine update policy")
	}
	return kitpolicy.Prepare(ctx, python, module)
}

// BootstrapKit recovers a verified previous installation even if the first
// process exited before publishing its paths. The first download follows
// exactly the signed update path, including platform, rollout and smoke gates.
func BootstrapKit(ctx context.Context, opts KitUpdaterOptions) (*Tool, error) {
	if !filepath.IsAbs(opts.ToolsRoot) || !filepath.IsAbs(opts.StateDirectory) || !filepath.IsAbs(opts.BaseDirectory) {
		return nil, errors.New("missing localmodels bootstrap directories")
	}
	for _, dir := range []string{opts.ToolsRoot, opts.StateDirectory, opts.BaseDirectory} {
		if err := privatefs.EnsureDir(dir); err != nil {
			return nil, err
		}
	}
	if opts.PrepareInference == nil {
		opts.PrepareInference = PrepareInferenceKit
	}
	opts.ToolHandle = NewToolHandle(nil)
	opts.BundledTool = nil
	opts.UpdateComputerConfig = nil
	updater := NewKitUpdater(opts)
	defer updater.Close()
	res := ResolveEffectiveKit(opts.ToolsRoot, nil, ResolveEffectiveKitOptions{VerifyKitManifestOptions: updater.verifyManifestOptions(), UpdateChannel: ResolveConfiguredKitChannel(opts.UpdateChannel, opts.Environment)})
	if res.Tool != nil && res.Tool.installed() {
		res.Tool.StateDirectory, res.Tool.BaseDirectory = opts.StateDirectory, opts.BaseDirectory
		use, err := opts.PrepareInference(ctx, res.Tool.Python, res.Tool.ModuleDirectory)
		if err == nil {
			if use != nil {
				use.Activate()
			}
			return res.Tool, nil
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
	}
	if _, err := updater.Apply(ctx, KitApplyOptions{}); err != nil {
		return nil, fmt.Errorf("install localmodels Kit: %w", err)
	}
	t := opts.ToolHandle.Current()
	if t == nil || !t.installed() {
		return nil, errors.New("no compatible localmodels Kit available")
	}
	return t, nil
}
