import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ReactNode, Suspense } from "react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { TeamHubEventSync } from "@/features/rooms/event-sync";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { EngineAutoUpdateContext } from "./engine-auto-update-context";
import { UpdateDriverDialog } from "./local-model-driver-dialog";
import {
  LocalModelEngineUpgradeSection,
  UpgradeEngineDialog,
} from "./local-model-engine-upgrade";
import { ModelRow } from "./local-model-row";
import { ModelsPage } from "./local-models-page";
import type {
  LocalModel,
  LocalModelEngineUpdate,
  LocalModelsView,
} from "./local-models-queries";
import type { ModelEntry } from "./local-models-rules";

const computerId = "computer-studio";

function makeModel(
  overrides: Partial<LocalModel> = {},
  engineUpdate?: LocalModelEngineUpdate,
): LocalModel {
  return {
    availability: { downloadable: true },
    context_tokens: 32_768,
    description: "Fast coding model.",
    download_bytes: 16_000_000_000,
    engine: "polystrata",
    engine_display_name: "PolyStrata",
    engine_label: "PolyStrata 0.2.19-poly.1 · CUDA",
    fit: "gpu",
    id: "qwen3-4b:Q4_K_M",
    memory_bytes: 6_000_000_000,
    name: "Qwen3 4B",
    pi_model: "localmodels-lib-qwen3-4b/Qwen3-4B",
    pool: "gpu:0",
    quant: "Q4_K_M",
    recommended: false,
    state: "loaded",
    vision: false,
    ...(engineUpdate ? { engine_update: engineUpdate } : {}),
    ...overrides,
  };
}

function makeView(
  model: LocalModel,
  overrides: Partial<LocalModelsView> = {},
): LocalModelsView {
  return {
    available: true,
    computer: {
      computer_id: computerId,
      display_name: "Studio",
      status: "online",
    },
    models: [{ model, used_by: [{ agent_id: "agent-1", name: "Ada" }] }],
    pools: [
      {
        holders: [],
        id: "gpu:0",
        kind: "gpu",
        total_bytes: 24_000_000_000,
        used_bytes: 6_000_000_000,
      },
    ],
    viewer_is_owner: true,
    ...overrides,
  };
}

function makeEntry(
  model: LocalModel,
  status: ModelEntry["status"] = "loaded",
): ModelEntry {
  return {
    model,
    status,
    used_by: [{ agent_id: "agent-1", name: "Ada" }],
  };
}

function AutomaticUpdates({ children }: { children: ReactNode }) {
  return <EngineAutoUpdateContext value>{children}</EngineAutoUpdateContext>;
}

describe("Local model in-place engine upgrade UI", () => {
  afterEach(() => {
    cleanup();
    resetLanguageForTest();
  });

  it("renders inline upgrade strip with download size, weights-preserved note, and Restart to update when 0 bytes", () => {
    const onUpgradeEngine = vi.fn();
    const downloadableModel = makeModel(
      {},
      {
        available: true,
        download_bytes: 125_829_120,
        installed_version: "0.2.19-poly.1",
        requires_restart: true,
        reuses_weights: true,
        target_version: "0.2.20-poly.1",
        upgradeable: true,
      },
    );
    const { rerender } = render(
      <LocalModelEngineUpgradeSection
        entry={makeEntry(downloadableModel, "loaded")}
        onUpgradeEngine={onUpgradeEngine}
        view={makeView(downloadableModel)}
      />,
    );
    expect(
      screen.getByText("Model weights are preserved (no re-download)."),
    ).toBeTruthy();
    expect(
      screen.getByText(/0\.2\.19-poly\.1 → 0\.2\.20-poly\.1/),
    ).toBeTruthy();
    const upgradeButton = screen.getByRole("button", {
      name: "Upgrade to 0.2.20-poly.1",
    });
    fireEvent.click(upgradeButton);
    expect(onUpgradeEngine).toHaveBeenCalledTimes(1);

    // When download_bytes === 0, button says "Restart to update".
    const stagedModel = makeModel(
      {},
      {
        available: true,
        download_bytes: 0,
        installed_version: "0.2.19-poly.1",
        requires_restart: true,
        reuses_weights: true,
        target_version: "0.2.20-poly.1",
        upgradeable: true,
      },
    );
    rerender(
      <LocalModelEngineUpgradeSection
        entry={makeEntry(stagedModel, "loaded")}
        onUpgradeEngine={onUpgradeEngine}
        view={makeView(stagedModel)}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Restart to update" }),
    ).toBeTruthy();
  });

  it("renders nothing when the installed engine is current", () => {
    const model = makeModel();
    const { container } = render(
      <LocalModelEngineUpgradeSection
        entry={makeEntry(model)}
        view={makeView(model)}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("hides routine upgrades and transient silent rollbacks or failures when automatic updates are enabled", () => {
    const routine = makeModel(
      {},
      {
        available: true,
        download_bytes: 125_829_120,
        installed_version: "0.2.19-poly.1",
        requires_restart: true,
        reuses_weights: true,
        target_version: "0.2.20-poly.1",
        upgradeable: true,
      },
    );
    const { container, rerender } = render(
      <LocalModelEngineUpgradeSection
        entry={makeEntry(routine, "loaded")}
        onUpgradeEngine={vi.fn()}
        view={makeView(routine)}
      />,
      { wrapper: AutomaticUpdates },
    );
    expect(container).toBeEmptyDOMElement();

    for (const state of ["rolled_back", "failed"] as const) {
      const transient = makeModel(
        {},
        {
          available: true,
          error: { code: "HEALTH_CHECK_FAILED" },
          installed_version: "0.2.19-poly.1",
          target_version: "0.2.20-poly.1",
          upgrade_state: state,
          upgradeable: true,
        },
      );
      rerender(
        <LocalModelEngineUpgradeSection
          entry={makeEntry(transient, "loaded")}
          onUpgradeEngine={vi.fn()}
          view={makeView(transient)}
        />,
      );
      expect(container).toBeEmptyDOMElement();
    }
  });

  it("keeps driver and disk blockers visible with automatic updates on", () => {
    const onUpdateDriver = vi.fn();
    const driverBlocked = makeModel(
      {},
      {
        available: true,
        blocked_reason: "cuda_driver_update_required",
        target_version: "0.2.20-poly.1",
        upgradeable: false,
      },
    );
    const { rerender } = render(
      <LocalModelEngineUpgradeSection
        entry={makeEntry(driverBlocked, "loaded")}
        onUpdateDriver={onUpdateDriver}
        view={makeView(driverBlocked)}
      />,
      { wrapper: AutomaticUpdates },
    );
    expect(
      screen.getByText(/requires a newer NVIDIA graphics driver/i),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /Update driver/i }));
    expect(onUpdateDriver).toHaveBeenCalledTimes(1);

    const diskBlocked = makeModel(
      {},
      {
        available: true,
        blocked_reason: "insufficient_disk",
        upgradeable: true,
      },
    );
    rerender(
      <LocalModelEngineUpgradeSection
        entry={makeEntry(diskBlocked, "idle")}
        view={makeView(diskBlocked)}
      />,
    );
    expect(screen.getByText(/Free up disk space/i)).toBeVisible();
  });

  it.each([
    ["failed", "Engine upgrade couldn't finish."],
    ["rolled_back", "Couldn't start b13171; reverted to b12757."],
  ] as const)(
    "keeps driver remediation alongside a %s upgrade",
    (state, message) => {
      const model = makeModel(
        {},
        {
          available: true,
          blocked_reason: "cuda_driver_update_required",
          installed_version: "b12757",
          target_version: "b13171",
          upgrade_state: state,
          upgradeable: false,
        },
      );
      const onUpdateDriver = vi.fn();
      render(
        <LocalModelEngineUpgradeSection
          entry={makeEntry(model)}
          onUpdateDriver={onUpdateDriver}
          onUpgradeEngine={vi.fn()}
          view={makeView(model)}
        />,
        { wrapper: AutomaticUpdates },
      );
      expect(screen.getByText(message)).toBeVisible();
      expect(
        screen.getByText(/requires a newer NVIDIA graphics driver/i),
      ).toBeVisible();
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: /Update driver/i }));
      expect(onUpdateDriver).toHaveBeenCalledTimes(1);
    },
  );

  it("renders live staging, waiting_for_idle, restarting, and non-destructive rolled_back states", () => {
    const onCancel = vi.fn();
    const onRetry = vi.fn();

    const stagingModel = makeModel(
      {},
      {
        available: true,
        download_bytes: 100_000_000,
        progress: {
          bytes_per_second: 10_000_000,
          done_bytes: 40_000_000,
          step: "download",
          total_bytes: 100_000_000,
        },
        reuses_weights: true,
        upgrade_state: "staging",
        upgradeable: true,
      },
    );
    const { rerender } = render(
      <LocalModelEngineUpgradeSection
        entry={makeEntry(stagingModel, "loaded")}
        view={makeView(stagingModel)}
      />,
      { wrapper: AutomaticUpdates },
    );
    const bar = screen.getByRole("progressbar");
    expect(bar).toBeVisible();
    expect(bar.getAttribute("aria-valuenow")).toBe("40");

    const waitingModel = makeModel(
      {},
      {
        available: true,
        deferred: true,
        upgrade_state: "waiting_for_idle",
        upgradeable: true,
      },
    );
    rerender(
      <LocalModelEngineUpgradeSection
        entry={makeEntry(waitingModel, "loaded")}
        onCancelEngineUpgrade={onCancel}
        view={makeView(waitingModel)}
      />,
    );
    expect(
      screen.getByText("Waiting for current reply to finish…"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);

    const restartingModel = makeModel(
      {},
      {
        available: true,
        upgrade_state: "restarting",
        upgradeable: true,
      },
    );
    rerender(
      <LocalModelEngineUpgradeSection
        entry={makeEntry(restartingModel, "loaded")}
        view={makeView(restartingModel)}
      />,
    );
    expect(screen.getByText("Restarting engine…")).toBeVisible();

    const rolledBackModel = makeModel(
      {},
      {
        available: true,
        error: { code: "HEALTH_CHECK_FAILED" },
        installed_version: "0.2.19-poly.1",
        target_version: "0.2.20-poly.1",
        upgrade_state: "rolled_back",
        upgradeable: true,
      },
    );
    cleanup();
    render(
      <LocalModelEngineUpgradeSection
        entry={makeEntry(rolledBackModel, "loaded")}
        onUpgradeEngine={onRetry}
        view={makeView(rolledBackModel)}
      />,
    );
    expect(
      screen.getByText(
        "Couldn't start 0.2.20-poly.1; reverted to 0.2.19-poly.1.",
      ),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("keeps a failed manual upgrade and retry visible when automatic updates are disabled", () => {
    const model = makeModel(
      {},
      {
        available: true,
        upgrade_state: "failed",
        upgradeable: true,
      },
    );
    render(
      <LocalModelEngineUpgradeSection
        entry={makeEntry(model)}
        onUpgradeEngine={vi.fn()}
        view={makeView(model)}
      />,
    );
    expect(screen.getByText("Engine upgrade couldn't finish.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
  });

  it("renders UpgradeEngineDialog confirmation and transitions cleanly to busy-deferral actions", () => {
    const onConfirm = vi.fn();
    const onDeferUntilIdle = vi.fn();
    const onForceTerminate = vi.fn();
    const onClose = vi.fn();
    const model = makeModel(
      {},
      {
        available: true,
        download_bytes: 120_000_000,
        installed_version: "0.2.19-poly.1",
        reuses_weights: true,
        target_version: "0.2.20-poly.1",
        upgradeable: true,
      },
    );
    const view = makeView(model);
    const entry = makeEntry(model, "loaded");

    const { rerender } = render(
      <UpgradeEngineDialog
        entry={entry}
        onClose={onClose}
        onConfirm={onConfirm}
        onDeferUntilIdle={onDeferUntilIdle}
        onForceTerminate={onForceTerminate}
        view={view}
      />,
    );
    expect(screen.getByText("Upgrade engine for Qwen3 4B?")).toBeTruthy();
    expect(
      screen.getByText(/0\.2\.19-poly\.1 → 0\.2\.20-poly\.1/),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Upgrade to 0.2.20-poly.1" }),
    );
    expect(onConfirm).toHaveBeenCalledTimes(1);

    rerender(
      <UpgradeEngineDialog
        busyAgents={["Ada"]}
        busyCode="AGENT_HAS_ACTIVE_RUNS"
        entry={entry}
        onClose={onClose}
        onConfirm={onConfirm}
        onDeferUntilIdle={onDeferUntilIdle}
        onForceTerminate={onForceTerminate}
        view={view}
      />,
    );
    expect(
      screen.getByText("Qwen3 4B is currently answering a reply"),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Upgrade after current reply" }),
    );
    expect(onDeferUntilIdle).toHaveBeenCalledTimes(1);
    fireEvent.click(
      screen.getByRole("button", { name: "Stop active tasks & upgrade now" }),
    );
    expect(onForceTerminate).toHaveBeenCalledTimes(1);

    const blocked = makeModel(
      {},
      {
        available: true,
        blocked_reason: "insufficient_disk",
        upgradeable: true,
      },
    );
    rerender(
      <UpgradeEngineDialog
        busyCode="AGENT_HAS_ACTIVE_RUNS"
        entry={makeEntry(blocked)}
        onClose={onClose}
        onConfirm={onConfirm}
        onDeferUntilIdle={onDeferUntilIdle}
        onForceTerminate={onForceTerminate}
        view={makeView(blocked)}
      />,
    );
    for (const name of [
      "Upgrade after current reply",
      "Stop active tasks & upgrade now",
    ]) {
      const button = screen.getByRole("button", { name });
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(onDeferUntilIdle).toHaveBeenCalledTimes(1);
    expect(onForceTerminate).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the Running badge intact on ModelRow during staging, waiting_for_idle, and rolled_back", () => {
    const noop = () => undefined;
    for (const upgradeState of [
      "staging",
      "waiting_for_idle",
      "rolled_back",
    ] as const) {
      cleanup();
      const model = makeModel(
        {},
        {
          available: true,
          installed_version: "0.2.19-poly.1",
          target_version: "0.2.20-poly.1",
          upgrade_state: upgradeState,
          upgradeable: true,
        },
      );
      render(
        <MemoryRouter>
          <ModelRow
            disabled={false}
            entry={makeEntry(model, "loaded")}
            expanded={true}
            onCancel={noop}
            onDownload={noop}
            onLoad={noop}
            onRemove={noop}
            onToggle={noop}
            onUnload={noop}
            view={makeView(model)}
          />
        </MemoryRouter>,
      );
      expect(screen.getByText("Running")).toBeTruthy();
      expect(
        document.querySelector(`[data-engine-upgrade-state="${upgradeState}"]`),
      ).not.toBeNull();
    }
  });

  it("keeps UpdateDriverDialog unresolved for driver-blocked installed models and uses upgrade-ready copy once resolved", () => {
    const blockedModel = makeModel(
      { state: "loaded" },
      {
        available: true,
        blocked_reason: "cuda_driver_update_required",
        installed_version: "0.2.19-poly.1",
        target_version: "0.2.20-poly.1",
        upgradeable: false,
      },
    );
    const host: NonNullable<LocalModelsView["computer"]["host"]> = {
      arch: "x86_64",
      disk_free_bytes: 200_000_000_000,
      engine_label: "CUDA",
      gpus: [
        {
          free_bytes: 20_000_000_000,
          index: 0,
          name: "NVIDIA RTX 4090",
          total_bytes: 24_000_000_000,
        },
      ],
      os_label: "Ubuntu 24.04",
      platform: "linux",
      ram_total_bytes: 64_000_000_000,
    };
    const { rerender } = render(
      <UpdateDriverDialog
        isLocalDesktop={false}
        model={blockedModel}
        offline={false}
        onClose={() => undefined}
        reason={{}}
        view={makeView(blockedModel, {
          computer: {
            computer_id: computerId,
            display_name: "Studio Workstation",
            host,
            status: "online",
          },
        })}
      />,
    );
    expect(
      screen.queryByText(/Your NVIDIA driver now meets the requirement/i),
    ).toBeNull();

    const unblockedModel = makeModel(
      { state: "loaded" },
      {
        available: true,
        installed_version: "0.2.19-poly.1",
        target_version: "0.2.20-poly.1",
        upgradeable: true,
      },
    );
    rerender(
      <UpdateDriverDialog
        isLocalDesktop={false}
        model={unblockedModel}
        offline={false}
        onClose={() => undefined}
        reason={{}}
        view={makeView(unblockedModel, {
          computer: {
            computer_id: computerId,
            display_name: "Studio Workstation",
            host,
            status: "online",
          },
        })}
      />,
    );
    expect(
      screen.getByText(
        "Your NVIDIA driver now meets the requirement. You can upgrade this model's engine now.",
      ),
    ).toBeTruthy();
  });

  it("renders UpgradeEngineDialog with standard medium dialog sizing and padded body", () => {
    const model = makeModel(
      {},
      {
        available: true,
        download_bytes: 120_000_000,
        installed_version: "0.2.19-poly.1",
        reuses_weights: true,
        target_version: "0.2.20-poly.1",
        upgradeable: true,
      },
    );
    render(
      <UpgradeEngineDialog
        entry={makeEntry(model, "loaded")}
        onClose={() => undefined}
        onConfirm={() => undefined}
        onDeferUntilIdle={() => undefined}
        onForceTerminate={() => undefined}
        view={makeView(model)}
      />,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("data-size")).toBe("md");
    const body = dialog.querySelector(".app-dialog-body > div");
    expect(body?.className).toContain("px-5");
    expect(body?.className).toContain("py-4");
  });

  it("supports deferring a busy upgrade to waiting_for_idle and cancelling cleanly through ModelsPage", async () => {
    const tenantId = "tenant-northstar";
    const runtime = createTestTeamHubRuntime();
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Studio Workstation",
        status: "online",
      },
    ];

    let currentView = makeView(
      makeModel(
        {},
        {
          available: true,
          download_bytes: 120_000_000,
          installed_version: "0.2.19-poly.1",
          reuses_weights: true,
          target_version: "0.2.20-poly.1",
          upgradeable: true,
        },
      ),
    );
    const postedActions: unknown[] = [];

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source",
        ({ params }) =>
          Response.json({
            computer_id: params.computerId,
            online: true,
            viewer_is_owner: true,
          }),
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
        () => Response.json(currentView),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
        ({ params }) =>
          Response.json(
            { action: "refresh", computer_id: params.computerId },
            { status: 202 },
          ),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/{modelId}/actions",
        ({ body, params }) => {
          postedActions.push(body);
          const payload = body as {
            action: string;
            defer_until_idle?: boolean;
          };
          if (
            payload.action === "upgrade_engine" &&
            !payload.defer_until_idle
          ) {
            return Response.json(
              {
                error: {
                  code: "AGENT_HAS_ACTIVE_RUNS",
                  details: [{ field: "agent", reason: "Ada" }],
                  message: "Active agents are using this model",
                  request_id: "req-busy-1",
                },
              },
              { status: 409 },
            );
          }
          if (payload.action === "upgrade_engine" && payload.defer_until_idle) {
            // Even with an unchanged observed_at, upgrade_state change clears
            // the in-flight request so the Cancel button stays interactive.
            currentView = makeView(
              makeModel(
                {},
                {
                  available: true,
                  deferred: true,
                  download_bytes: 120_000_000,
                  installed_version: "0.2.19-poly.1",
                  reuses_weights: true,
                  target_version: "0.2.20-poly.1",
                  upgrade_state: "waiting_for_idle",
                  upgradeable: true,
                },
              ),
              { observed_at: currentView.observed_at },
            );
          } else if (payload.action === "cancel") {
            currentView = makeView(
              makeModel(
                {},
                {
                  available: true,
                  download_bytes: 120_000_000,
                  installed_version: "0.2.19-poly.1",
                  reuses_weights: true,
                  target_version: "0.2.20-poly.1",
                  upgradeable: true,
                },
              ),
              { observed_at: "2026-12-06T12:00:05Z" },
            );
          }
          return Response.json(
            {
              action: payload.action,
              computer_id: params.computerId,
              model_id: params.modelId,
            },
            { status: 202 },
          );
        },
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await queryClient.ensureQueryData(
      localComputersQueryOptions(runtime.client, tenantId),
    );
    const router = createMemoryRouter(
      [
        {
          element: (
            <Suspense fallback={<p>Loading</p>}>
              <ModelsPage />
            </Suspense>
          ),
          path: "/t/:tenantId/settings/models",
        },
      ],
      { initialEntries: [`/t/${tenantId}/settings/models`] },
    );
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <TeamHubEventSync />
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Expand the loaded model row and click Upgrade.
    const rowTitle = await screen.findByText("Qwen3 4B");
    fireEvent.click(rowTitle);
    const upgradeButton = await screen.findByRole("button", {
      name: "Upgrade to 0.2.20-poly.1",
    });
    fireEvent.click(upgradeButton);

    // Confirm upgrade in dialog -> receives 409 AGENT_HAS_ACTIVE_RUNS -> transitions to busy dialog.
    const dialog = await screen.findByRole("dialog");
    const confirmButtons = screen.getAllByRole("button", {
      name: "Upgrade to 0.2.20-poly.1",
    });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]!);
    expect(dialog).toBeTruthy();

    const deferButton = await screen.findByRole("button", {
      name: "Upgrade after current reply",
    });
    fireEvent.click(deferButton);

    // Waiting for idle renders and Cancel must remain visible and enabled.
    await screen.findByText("Waiting for current reply to finish…");
    const cancelButton = await screen.findByRole("button", { name: "Cancel" });
    expect((cancelButton as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(cancelButton);

    // After cancelling deferral, row returns cleanly to Running (never stuck in Cancelling…).
    await waitFor(() => {
      expect(screen.queryByText("Cancelling…")).toBeNull();
      expect(
        screen.queryByText("Waiting for current reply to finish…"),
      ).toBeNull();
      expect(
        screen.getByRole("button", { name: "Upgrade to 0.2.20-poly.1" }),
      ).toBeTruthy();
    });
    expect(postedActions).toEqual([
      { action: "upgrade_engine" },
      { action: "upgrade_engine", defer_until_idle: true },
      { action: "cancel" },
    ]);
  });

  it("keeps staging progress monotonic across archive drops, unknown-total verify, and sibling model switches", () => {
    const firstModel = makeModel(
      { id: "qwen3-4b:Q4_K_M", name: "Qwen3 4B" },
      {
        available: true,
        download_bytes: 100_000_000,
        progress: {
          bytes_per_second: 10_000_000,
          done_bytes: 40_000_000,
          step: "download",
          total_bytes: 100_000_000,
        },
        reuses_weights: true,
        upgrade_state: "staging",
        upgradeable: true,
      },
    );
    const { rerender } = render(
      <LocalModelEngineUpgradeSection
        entry={makeEntry(firstModel, "loaded")}
        view={makeView(firstModel)}
      />,
    );
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe(
      "40",
    );

    // Next archive resets done_bytes to a smaller single-archive total (15/20 = 75% > 40%):
    // must keep 40% instead of dropping done_bytes and jumping to 75%.
    const archiveDrop = makeModel(
      { id: "qwen3-4b:Q4_K_M", name: "Qwen3 4B" },
      {
        available: true,
        download_bytes: 100_000_000,
        progress: {
          bytes_per_second: 12_000_000,
          done_bytes: 15_000_000,
          step: "download",
          total_bytes: 20_000_000,
        },
        reuses_weights: true,
        upgrade_state: "staging",
        upgradeable: true,
      },
    );
    rerender(
      <LocalModelEngineUpgradeSection
        entry={makeEntry(archiveDrop, "loaded")}
        view={makeView(archiveDrop)}
      />,
    );
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe(
      "40",
    );

    // Switching to a sibling quantization sharing the same display name resets by model.id.
    const siblingVerify = makeModel(
      { id: "qwen3-4b:Q8_0", name: "Qwen3 4B" },
      {
        available: true,
        download_bytes: 0,
        progress: {
          bytes_per_second: 0,
          done_bytes: 0,
          step: "verify",
          total_bytes: 0,
        },
        reuses_weights: true,
        upgrade_state: "staging",
        upgradeable: true,
      },
    );
    rerender(
      <LocalModelEngineUpgradeSection
        entry={makeEntry(siblingVerify, "loaded")}
        view={makeView(siblingVerify)}
      />,
    );
    // Unknown-total verify uses steady.percent (100%) instead of 0%.
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe(
      "100",
    );

    const siblingFresh = makeModel(
      { id: "qwen3-4b:Q6_K", name: "Qwen3 4B" },
      {
        available: true,
        download_bytes: 100_000_000,
        progress: {
          bytes_per_second: 10_000_000,
          done_bytes: 12_000_000,
          step: "download",
          total_bytes: 100_000_000,
        },
        reuses_weights: true,
        upgrade_state: "staging",
        upgradeable: true,
      },
    );
    rerender(
      <LocalModelEngineUpgradeSection
        entry={makeEntry(siblingFresh, "loaded")}
        view={makeView(siblingFresh)}
      />,
    );
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe(
      "12",
    );
  });
});
