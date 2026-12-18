import { describe, expect, it, vi } from "vitest";

import {
  checkDesktopUpdates,
  installDesktopUpdate,
  mergeDesktopUpdateState,
  shellUpdateView,
  toTrayUpdateState,
} from "./update-state.js";

describe("update-state merging", () => {
  it("projects bundle shell-required to available(scope=shell) in both IPC and Tray", () => {
    const merged = mergeDesktopUpdateState({
      shellState: shellUpdateView({ kind: "idle" }),
      orchestratorState: { kind: "idle" },
      bundleState: {
        kind: "shell-required",
        version: "0.2.0",
        minShellVersion: "0.2.0",
      },
      bundleLastCheckSucceeded: true,
      hasCustomV2Feed: false,
    });
    expect(merged).toEqual({
      kind: "available",
      version: "0.2.0",
      scope: "shell",
      action: "download-shell",
    });
    expect(toTrayUpdateState(merged)).toEqual({
      kind: "available",
      version: "0.2.0",
      url: "",
      scope: "shell",
    });
  });

  it("suppresses stale Shell failure when a custom V2 feed succeeded", () => {
    const merged = mergeDesktopUpdateState({
      shellState: shellUpdateView({ kind: "failed", error: "404" }),
      orchestratorState: { kind: "idle" },
      bundleState: { kind: "idle" },
      bundleLastCheckSucceeded: true,
      hasCustomV2Feed: true,
    });
    expect(merged).toEqual({ kind: "idle" });
    expect(toTrayUpdateState(merged)).toEqual({ kind: "idle" });
  });

  it("opens the Shell download page when bundleUpdater is shell-required and updater is not actionable", async () => {
    const install = vi.fn(async () => {});
    const openDownloadPage = vi.fn(async () => {});
    const applyStaged = vi.fn(async () => true);

    await installDesktopUpdate({
      updater: { state: () => ({ kind: "idle" }), install, openDownloadPage },
      orchestrator: { state: () => ({ kind: "idle" }), applyStaged },
      bundleUpdater: {
        state: () => ({
          kind: "shell-required",
          version: "0.3.0",
          minShellVersion: "0.2.0",
        }),
      },
    });
    expect(openDownloadPage).toHaveBeenCalledWith("0.2.0");
    expect(install).not.toHaveBeenCalled();
    expect(applyStaged).not.toHaveBeenCalled();

    // When UpdaterModule itself already has an actionable Shell release, delegate to install().
    openDownloadPage.mockClear();
    await installDesktopUpdate({
      updater: {
        state: () => ({
          kind: "available",
          version: "0.2.0",
          url: "https://example.com/releases/0.2.0",
        }),
        install,
        openDownloadPage,
      },
      orchestrator: { state: () => ({ kind: "idle" }), applyStaged },
      bundleUpdater: {
        state: () => ({
          kind: "shell-required",
          version: "0.3.0",
          minShellVersion: "0.2.0",
        }),
      },
    });
    expect(install).toHaveBeenCalledTimes(1);
    expect(openDownloadPage).not.toHaveBeenCalled();
  });

  it("projects Shell byte progress only when downloading the matching version", () => {
    expect(
      shellUpdateView(
        { kind: "downloading", version: "0.2.4" },
        { version: "0.2.4", bytesDownloaded: 150, bytesTotal: 300 },
      ),
    ).toEqual({
      kind: "downloading",
      version: "0.2.4",
      scope: "shell",
      progress: {
        bytesDownloaded: 150,
        bytesTotal: 300,
        changedModules: ["shell"],
      },
    });

    expect(
      shellUpdateView(
        { kind: "downloading", version: "0.2.4" },
        { version: "0.2.3", bytesDownloaded: 150, bytesTotal: 300 },
      ),
    ).toEqual({
      kind: "downloading",
      version: "0.2.4",
    });
  });

  it("surfaces Shell download failure instead of masking it behind bundle shell-required", () => {
    const merged = mergeDesktopUpdateState({
      shellState: shellUpdateView({
        kind: "failed",
        error: "Update package does not match its checksum",
      }),
      orchestratorState: { kind: "idle" },
      bundleState: {
        kind: "shell-required",
        version: "0.2.7",
        minShellVersion: "0.2.6",
      },
      bundleLastCheckSucceeded: true,
      hasCustomV2Feed: false,
    });
    expect(merged).toEqual({
      kind: "failed",
      error: "Update package does not match its checksum",
    });
  });

  it("keeps merged state in checking instead of download-shell while Shell updater is checking", () => {
    const merged = mergeDesktopUpdateState({
      shellState: shellUpdateView({ kind: "checking" }),
      orchestratorState: { kind: "idle" },
      bundleState: {
        kind: "shell-required",
        version: "0.2.6",
        minShellVersion: "0.2.6",
      },
      bundleLastCheckSucceeded: true,
      hasCustomV2Feed: false,
    });
    expect(merged).toEqual({ kind: "checking" });
  });

  it("does not open the download page while Shell updater is checking, downloading, or failed", async () => {
    const install = vi.fn(async () => {});
    const openDownloadPage = vi.fn(async () => {});
    const applyStaged = vi.fn(async () => true);

    for (const shellState of [
      { kind: "checking" as const },
      { kind: "downloading" as const, version: "0.2.6" },
      { kind: "failed" as const, error: "network timeout" },
    ]) {
      await installDesktopUpdate({
        updater: { state: () => shellState, install, openDownloadPage },
        orchestrator: { state: () => ({ kind: "idle" }), applyStaged },
        bundleUpdater: {
          state: () => ({
            kind: "shell-required",
            version: "0.2.6",
            minShellVersion: "0.2.6",
          }),
        },
      });
    }
    expect(openDownloadPage).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
    expect(applyStaged).not.toHaveBeenCalled();
  });

  it("routes self-updatable shell-required installs through checkDesktopUpdates before opening the download page", async () => {
    const install = vi.fn(async () => {});
    const openDownloadPage = vi.fn(async () => {});

    // Case 1: managed bundleUpdater.check() stages the Shell update via Schema 3 -> never call raw updater.check() or open GitHub.
    let currentState:
      | { readonly kind: "idle" }
      | { readonly kind: "ready"; readonly version: string }
      | { readonly kind: "failed"; readonly error: string } = { kind: "idle" };
    let bundleState:
      | {
          readonly kind: "shell-required";
          readonly version: string;
          readonly minShellVersion: string;
        }
      | { readonly kind: "idle" } = {
      kind: "shell-required",
      version: "0.2.6",
      minShellVersion: "0.2.6",
    };
    const rawUpdaterCheck = vi.fn(async () => {});
    const bundleCheckToReady = vi.fn(async () => {
      currentState = { kind: "ready", version: "0.2.6" };
    });
    await installDesktopUpdate({
      updater: {
        state: () => currentState,
        install,
        openDownloadPage,
        check: rawUpdaterCheck,
        canSelfUpdate: () => true,
      },
      bundleUpdater: {
        state: () => bundleState,
        shouldManageUpdates: () => true,
        check: bundleCheckToReady,
      },
    });
    expect(bundleCheckToReady).toHaveBeenCalledOnce();
    expect(rawUpdaterCheck).not.toHaveBeenCalled();
    expect(openDownloadPage).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();

    // Case 2: bundleUpdater.check() resolves shell-required (e.g. compatIndex / idle) -> do not open GitHub.
    currentState = { kind: "idle" };
    bundleState = {
      kind: "shell-required",
      version: "0.2.6",
      minShellVersion: "0.2.6",
    };
    const bundleCheckClearsShellRequired = vi.fn(async () => {
      bundleState = { kind: "idle" };
    });
    await installDesktopUpdate({
      updater: {
        state: () => currentState,
        install,
        openDownloadPage,
        check: rawUpdaterCheck,
        canSelfUpdate: () => true,
      },
      bundleUpdater: {
        state: () => bundleState,
        shouldManageUpdates: () => true,
        check: bundleCheckClearsShellRequired,
      },
    });
    expect(bundleCheckClearsShellRequired).toHaveBeenCalledOnce();
    expect(openDownloadPage).not.toHaveBeenCalled();

    // Case 3: check fails -> surface error instead of jumping to GitHub.
    currentState = { kind: "idle" };
    bundleState = {
      kind: "shell-required",
      version: "0.2.6",
      minShellVersion: "0.2.6",
    };
    const checkToFailed = vi.fn(async () => {
      currentState = { kind: "failed", error: "network timeout" };
    });
    await installDesktopUpdate({
      updater: {
        state: () => currentState,
        install,
        openDownloadPage,
        check: checkToFailed,
        canSelfUpdate: () => true,
      },
      bundleUpdater: {
        state: () => bundleState,
      },
    });
    expect(checkToFailed).toHaveBeenCalledOnce();
    expect(openDownloadPage).not.toHaveBeenCalled();

    // Case 4: check settles with updater idle AND bundle still shell-required (no package for platform/arch) -> open release page.
    currentState = { kind: "idle" };
    bundleState = {
      kind: "shell-required",
      version: "0.2.6",
      minShellVersion: "0.2.6",
    };
    const bundleCheckStaysIdle = vi.fn(async () => {});
    await installDesktopUpdate({
      updater: {
        state: () => currentState,
        install,
        openDownloadPage,
        check: rawUpdaterCheck,
        canSelfUpdate: () => true,
      },
      bundleUpdater: {
        state: () => bundleState,
        shouldManageUpdates: () => true,
        check: bundleCheckStaysIdle,
      },
    });
    expect(bundleCheckStaysIdle).toHaveBeenCalledOnce();
    expect(openDownloadPage).toHaveBeenCalledWith("0.2.6");
  });

  it("routes checkDesktopUpdates through bundleUpdater alone when it manages local updates, and falls back to updater otherwise", async () => {
    const shellCheck = vi.fn(async () => {});
    const bundleCheck = vi.fn(async () => {});

    await checkDesktopUpdates({
      updater: { check: shellCheck },
      bundleUpdater: {
        shouldManageUpdates: async () => true,
        check: bundleCheck,
      },
    });
    expect(bundleCheck).toHaveBeenCalledOnce();
    expect(shellCheck).not.toHaveBeenCalled();

    bundleCheck.mockClear();
    await checkDesktopUpdates({
      updater: { check: shellCheck },
      bundleUpdater: {
        shouldManageUpdates: async () => false,
        check: bundleCheck,
      },
    });
    expect(shellCheck).toHaveBeenCalledOnce();
    expect(bundleCheck).not.toHaveBeenCalled();

    shellCheck.mockClear();
    await checkDesktopUpdates({ updater: { check: shellCheck } });
    expect(shellCheck).toHaveBeenCalledOnce();
  });

  it("bridges bundle staged state without flashing transient idle while orchestrator reads the release descriptor", () => {
    // Orchestrator is wired but still reading the staged descriptor from disk:
    // keep `checking` so manual checks never flash "up to date" and Install
    // stays disabled until orchestrator reaches `ready`.
    expect(
      mergeDesktopUpdateState({
        shellState: shellUpdateView({ kind: "idle" }),
        orchestratorState: { kind: "idle" },
        bundleState: {
          kind: "staged",
          version: "0.2.15",
          changedModules: ["web"],
        },
        bundleLastCheckSucceeded: true,
        hasCustomV2Feed: false,
      }),
    ).toEqual({ kind: "checking" });

    // Once ReleaseOrchestrator transitions to `ready`, surface its exact diff.
    expect(
      mergeDesktopUpdateState({
        shellState: shellUpdateView({ kind: "idle" }),
        orchestratorState: {
          kind: "ready",
          version: "0.2.15",
          diff: {
            changedModules: ["web"],
            nodeDepsChanged: false,
            scope: "web",
            action: "reload-page",
            requiresDrain: false,
          },
        },
        bundleState: {
          kind: "staged",
          version: "0.2.15",
          changedModules: ["web"],
        },
        bundleLastCheckSucceeded: true,
        hasCustomV2Feed: false,
      }),
    ).toEqual({
      kind: "ready",
      version: "0.2.15",
      scope: "web",
      action: "reload-page",
    });

    // When ReleaseOrchestrator is in `rolled_back` (e.g. manual recovery),
    // do not bridge a lingering `staged` bundle to `checking`, so the rollback
    // notice stays visible.
    expect(
      mergeDesktopUpdateState({
        shellState: shellUpdateView({ kind: "idle" }),
        orchestratorState: {
          kind: "rolled_back",
          notice: {
            fromVersion: "0.2.14",
            toVersion: "0.2.13",
            reason: "health probe failed",
            manualRecoveryRequired: true,
          },
        },
        bundleState: {
          kind: "staged",
          version: "0.2.15",
          changedModules: ["web"],
        },
        bundleLastCheckSucceeded: true,
        hasCustomV2Feed: false,
      }),
    ).toEqual({ kind: "idle" });

    // Without an orchestrator, project staged directly to ready.
    expect(
      mergeDesktopUpdateState({
        shellState: shellUpdateView({ kind: "idle" }),
        bundleState: {
          kind: "staged",
          version: "0.2.15",
          changedModules: ["backend"],
        },
        bundleLastCheckSucceeded: true,
        hasCustomV2Feed: false,
      }),
    ).toEqual({
      kind: "ready",
      version: "0.2.15",
      scope: "backend",
      action: "restart-services",
    });
  });
});
