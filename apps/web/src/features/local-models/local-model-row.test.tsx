import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { ModelRow } from "./local-model-row";
import type {
  LocalModel,
  LocalModelAction,
  LocalModelsView,
} from "./local-models-queries";
import { modelStatus } from "./local-models-rules";

afterEach(() => {
  resetLanguageForTest();
});

const MB = 1024 * 1024;
const TOTAL = 1000 * MB;

function makeModel(overrides: Partial<LocalModel> = {}): LocalModel {
  return {
    availability: { downloadable: true },
    context_tokens: 32768,
    description: "Test local model.",
    download_bytes: TOTAL,
    fit: "gpu",
    id: "qwen3-8b:Q4_K_M",
    memory_bytes: 4 * 1024 * MB,
    name: "Qwen3 8B",
    pool: "gpu:0",
    quant: "Q4_K_M",
    recommended: false,
    state: "downloading",
    vision: false,
    ...overrides,
  };
}

function makeView(model: LocalModel): LocalModelsView {
  return {
    available: true,
    computer: {
      computer_id: "comp-1",
      display_name: "Studio Mac",
      status: "online",
    },
    models: [{ model, used_by: [] }],
    observed_at: "2026-12-08T10:00:00Z",
    pools: [],
    viewer_is_owner: true,
  };
}

function renderRow(
  model: LocalModel,
  options: {
    inSpotlight?: boolean;
    requested?: LocalModelAction;
    view?: LocalModelsView;
  } = {},
) {
  const entry = {
    model,
    status: modelStatus(model),
    used_by: [],
  };
  return (
    <ModelRow
      disabled={false}
      entry={entry}
      expanded={false}
      inSpotlight={options.inSpotlight}
      onCancel={vi.fn()}
      onDownload={vi.fn()}
      onLoad={vi.fn()}
      onRemove={vi.fn()}
      onToggle={vi.fn()}
      onUnload={vi.fn()}
      requested={options.requested}
      view={options.view ?? makeView(model)}
    />
  );
}

describe("ModelRow download progress", () => {
  it("holds progress monotonic across multi-file verify drops and preserves source", () => {
    const initial = makeModel({
      download: {
        bytes_per_second: 20 * MB,
        done_bytes: 320 * MB,
        source: "modelscope",
        step: "download",
        total_bytes: TOTAL,
      },
    });
    const { rerender } = render(renderRow(initial));

    expect(
      screen.getByRole("progressbar", { name: "Qwen3 8B download progress" }),
    ).toHaveAttribute("aria-valuenow", "32");
    expect(screen.getByText(/Downloading · 32%/u)).toBeVisible();

    // Mid-download verify drops done_bytes to 8 MiB and flashes default huggingface.
    rerender(
      renderRow(
        makeModel({
          download: {
            bytes_per_second: 0,
            done_bytes: 8 * MB,
            source: "huggingface",
            step: "verify",
            total_bytes: TOTAL,
          },
        }),
      ),
    );
    expect(
      screen.getByRole("progressbar", { name: "Qwen3 8B download progress" }),
    ).toHaveAttribute("aria-valuenow", "32");
    expect(screen.getByText("Downloading")).toBeVisible();

    // Next file resumes downloading below high-water mark, then advances past it.
    rerender(
      renderRow(
        makeModel({
          download: {
            bytes_per_second: 25 * MB,
            done_bytes: 100 * MB,
            source: "modelscope",
            step: "download",
            total_bytes: TOTAL,
          },
        }),
      ),
    );
    expect(
      screen.getByRole("progressbar", { name: "Qwen3 8B download progress" }),
    ).toHaveAttribute("aria-valuenow", "32");

    rerender(
      renderRow(
        makeModel({
          download: {
            bytes_per_second: 25 * MB,
            done_bytes: 640 * MB,
            source: "modelscope",
            step: "download",
            total_bytes: TOTAL,
          },
        }),
      ),
    );
    expect(
      screen.getByRole("progressbar", { name: "Qwen3 8B download progress" }),
    ).toHaveAttribute("aria-valuenow", "64");

    // Final verify at 100% completes smoothly.
    rerender(
      renderRow(
        makeModel({
          download: {
            bytes_per_second: 0,
            done_bytes: TOTAL,
            source: "modelscope",
            step: "verify",
            total_bytes: TOTAL,
          },
        }),
      ),
    );
    expect(
      screen.getByRole("progressbar", { name: "Qwen3 8B download progress" }),
    ).toHaveAttribute("aria-valuenow", "100");
  });

  it("shows 100% for unknown-total verify and resets high-water state when switching model IDs", () => {
    const first = makeModel({
      download: {
        bytes_per_second: 0,
        done_bytes: 0,
        step: "verify",
        total_bytes: 0,
      },
      id: "model-a",
      name: "Model A",
    });
    const { rerender } = render(renderRow(first));
    expect(
      screen.getByRole("progressbar", { name: "Model A download progress" }),
    ).toHaveAttribute("aria-valuenow", "100");

    // Switching to another variant ID starts cleanly from its own progress.
    rerender(
      renderRow(
        makeModel({
          download: {
            bytes_per_second: 10 * MB,
            done_bytes: 100 * MB,
            source: "modelscope",
            step: "download",
            total_bytes: TOTAL,
          },
          id: "model-b",
          name: "Model B",
        }),
      ),
    );
    expect(
      screen.getByRole("progressbar", { name: "Model B download progress" }),
    ).toHaveAttribute("aria-valuenow", "10");
  });
});

describe("ModelRow unavailable VRAM and reclaimable RAM copy", () => {
  const win64Usable = 68_090_331_136; // 63.41 GiB usable on a 64 GB Windows PC
  const gib = (n: number) => Math.round(n * 1024 ** 3);

  it("shows GPU VRAM status wording instead of computer-memory wording for VRAM-blocked spotlight rows", async () => {
    const vramBlocked = makeModel({
      availability: {
        downloadable: false,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gib(4),
          memory_kind: "vram",
          need_bytes: gib(7.5),
        },
      },
      fit: "none",
      group_id: "inkling-2-mini",
      id: "inkling-2-mini-q4-poly:ud-q4_k_xl",
      memory_bytes: gib(7.5),
      name: "Inkling 2 Mini",
      pool: undefined,
      state: "absent",
    });
    const view: LocalModelsView = {
      ...makeView(vramBlocked),
      computer: {
        computer_id: "comp-win",
        display_name: "WIN-PC",
        host: {
          arch: "x86_64",
          disk_free_bytes: gib(200),
          engine_label: "PolyStrata · CUDA",
          gpus: [
            {
              free_bytes: gib(4),
              index: 0,
              name: "NVIDIA GeForce RTX 4050",
              total_bytes: gib(6),
            },
          ],
          os_label: "Windows 11",
          platform: "windows",
          ram_total_bytes: win64Usable,
        },
        status: "online",
      },
      pools: [
        {
          external_holders: [],
          gpu_index: 0,
          holders: [],
          id: "gpu:0",
          kind: "gpu",
          total_bytes: gib(6),
          used_bytes: gib(2),
        },
        {
          external_holders: [],
          holders: [],
          id: "system",
          kind: "system",
          total_bytes: win64Usable,
          used_bytes: gib(12),
        },
      ],
    };

    const { container, rerender } = render(
      renderRow(vramBlocked, { inSpotlight: true, view }),
    );
    expect(screen.getByText("Too large for this GPU")).toBeVisible();
    const issueIcon = container.querySelector("[data-issue]");
    expect(issueIcon).toHaveAttribute("data-issue", "danger");
    expect(issueIcon).not.toHaveClass("text-app-danger");

    await setLanguage("zh-CN");
    rerender(renderRow(vramBlocked, { inSpotlight: true, view }));
    expect(
      screen.getByText(zhCN.localModels.blockedTooLargeVram),
    ).toBeVisible();
    expect(
      screen.queryByText(zhCN.localModels.blockedTooLarge),
    ).not.toBeInTheDocument();
  });

  it("shows reclaimable status and tooltip guidance on a 63.41 GiB Windows PC against a 64 GiB RAM floor", async () => {
    await setLanguage("zh-CN");
    const ramBlocked = makeModel({
      availability: {
        downloadable: false,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gib(18),
          memory_kind: "ram",
          need_bytes: gib(64),
        },
      },
      fit: "none",
      group_id: "inkling-2-mini",
      id: "inkling-2-mini-q4-poly:ud-q4_k_xl",
      memory_bytes: gib(64),
      name: "Inkling 2 Mini",
      pool: undefined,
      state: "absent",
    });
    const view: LocalModelsView = {
      ...makeView(ramBlocked),
      computer: {
        computer_id: "comp-win",
        display_name: "WIN-PC",
        host: {
          arch: "x86_64",
          disk_free_bytes: gib(200),
          engine_label: "PolyStrata · CUDA",
          gpus: [
            {
              free_bytes: gib(7),
              index: 0,
              name: "NVIDIA GeForce RTX 4070",
              total_bytes: gib(8),
            },
          ],
          os_label: "Windows 11",
          platform: "windows",
          ram_total_bytes: win64Usable,
        },
        status: "online",
      },
      pools: [
        {
          external_holders: [{ bytes: gib(40), name: "Chrome" }],
          holders: [],
          id: "system",
          kind: "system",
          total_bytes: win64Usable,
          used_bytes: win64Usable - gib(18),
        },
      ],
    };

    const { container } = render(
      renderRow(ramBlocked, { inSpotlight: true, view }),
    );
    expect(
      screen.getByText(zhCN.localModels.statusNotEnoughMemory),
    ).toBeVisible();
    expect(
      screen.queryByText(zhCN.localModels.blockedTooLarge),
    ).not.toBeInTheDocument();
    const issueIcon = container.querySelector("[data-issue]");
    expect(issueIcon).toHaveAttribute("data-issue", "warning");
    // Dimmed unavailable rows keep their info icon neutral, matching DRIVER_UPDATE_REQUIRED.
    expect(issueIcon).not.toHaveClass("text-app-warning");
    expect(
      screen.getByRole("button", { name: "Inkling 2 Mini" }),
    ).toHaveAccessibleDescription(
      zhCN.localModels.unavailableSystemMemorySizesReclaimable
        .replace("{need}", "64 GB")
        .replace("{have}", "18 GB"),
    );
  });
});

describe("ModelRow collapsed speed readout", () => {
  it("prioritizes measured speed when loaded, falls back to estimated speed, and updates cleanly across variant/model changes", () => {
    const firstVariant = makeModel({
      estimated_tokens_per_second: 95.6,
      id: "inkling:iq3_s",
      name: "Inkling 2 Mini",
      state: "absent",
      tokens_per_second: 42.3,
    });
    const { container, rerender } = render(renderRow(firstVariant));
    expect(container.querySelector("[data-status-line]")).toHaveTextContent(
      "~96 tok/s",
    );
    expect(container.querySelector("[data-row-speed]")).toHaveClass(
      "whitespace-nowrap",
    );

    // Switching to another variant with a different estimated speed updates cleanly.
    rerender(
      renderRow(
        makeModel({
          estimated_tokens_per_second: 51.2,
          id: "inkling:q4_k_m",
          name: "Inkling 2 Mini",
          state: "absent",
        }),
      ),
    );
    expect(container.querySelector("[data-status-line]")).toHaveTextContent(
      "~51 tok/s",
    );

    // Switching to a variant without speed removes the status line cleanly.
    rerender(
      renderRow(
        makeModel({
          id: "inkling:q8_0",
          name: "Inkling 2 Mini",
          state: "absent",
        }),
      ),
    );
    expect(container.querySelector("[data-status-line]")).toBeNull();
    expect(container.querySelector("[data-row-speed]")).toBeNull();

    // When loaded, measured tokens_per_second takes priority over estimated_tokens_per_second.
    rerender(
      renderRow(
        makeModel({
          estimated_tokens_per_second: 51.2,
          id: "inkling:q4_k_m",
          name: "Inkling 2 Mini",
          state: "loaded",
          tokens_per_second: 34.4,
        }),
      ),
    );
    expect(container.querySelector("[data-status-line]")).toHaveTextContent(
      "Running · 34 tok/s",
    );

    // Sub-0.5 values that round to 0, zero, negative, and non-finite speeds render nothing.
    rerender(
      renderRow(
        makeModel({
          estimated_tokens_per_second: 0.4,
          id: "inkling:tiny",
          name: "Inkling 2 Mini",
          state: "loaded",
          tokens_per_second: Number.NaN,
        }),
      ),
    );
    expect(container.querySelector("[data-status-line]")).toHaveTextContent(
      "Running",
    );
    expect(container.querySelector("[data-row-speed]")).toBeNull();

    // Unavailable and failed rows omit speed even when estimated_tokens_per_second is set.
    rerender(
      renderRow(
        makeModel({
          availability: {
            downloadable: false,
            reason: { code: "MEMORY_INSUFFICIENT", memory_kind: "vram" },
          },
          estimated_tokens_per_second: 48,
          fit: "none",
          id: "inkling:blocked",
          name: "Inkling 2 Mini",
          state: "absent",
        }),
        { inSpotlight: true },
      ),
    );
    expect(container.querySelector("[data-row-speed]")).toBeNull();

    rerender(
      renderRow(
        makeModel({
          error: { code: "ENGINE_START_FAILED" },
          estimated_tokens_per_second: 48,
          id: "inkling:failed",
          name: "Inkling 2 Mini",
          state: "failed",
        }),
      ),
    );
    expect(container.querySelector("[data-status-line]")).toHaveTextContent(
      "Failed to start",
    );
    expect(container.querySelector("[data-row-speed]")).toBeNull();
  });

  it("keeps town-shimmer-text strictly on working status labels without wrapping speed or conflicting color classes", () => {
    const loadingModel = makeModel({
      estimated_tokens_per_second: 95.6,
      id: "inkling:loading",
      name: "Inkling 2 Mini",
      state: "loading",
    });
    const { container, rerender } = render(renderRow(loadingModel));

    expect(container.querySelector("[data-status-line]")).toHaveTextContent(
      "Starting · ~96 tok/s",
    );
    const startingLabel = screen.getByText("Starting");
    expect(startingLabel).toHaveClass("town-shimmer-text");
    expect(startingLabel).not.toHaveClass(
      "text-foreground",
      "text-app-success",
      "text-app-danger",
    );
    const speedEl = container.querySelector("[data-row-speed]");
    expect(speedEl).toHaveTextContent("~96 tok/s");
    expect(speedEl).not.toHaveClass("town-shimmer-text");
    expect(speedEl?.closest(".town-shimmer-text")).toBeNull();

    // Ending a loaded model shimmers Stopping without keeping loaded green or speed.
    rerender(
      renderRow(
        makeModel({
          estimated_tokens_per_second: 95.6,
          id: "inkling:loaded",
          name: "Inkling 2 Mini",
          state: "loaded",
          tokens_per_second: 46.2,
        }),
        { requested: "unload" },
      ),
    );
    expect(container.querySelector("[data-status-line]")).toHaveTextContent(
      "Stopping",
    );
    expect(container.querySelector("[data-row-speed]")).toBeNull();
    const stoppingLabel = screen.getByText("Stopping");
    expect(stoppingLabel).toHaveClass("town-shimmer-text");
    expect(stoppingLabel).not.toHaveClass(
      "text-app-success",
      "font-medium",
      "text-foreground",
    );

    // Removing a failed model shimmers Removing without keeping danger red.
    rerender(
      renderRow(
        makeModel({
          error: { code: "ENGINE_START_FAILED" },
          id: "inkling:failed",
          name: "Inkling 2 Mini",
          state: "failed",
        }),
        { requested: "remove" },
      ),
    );
    expect(container.querySelector("[data-status-line]")).toHaveTextContent(
      "Removing",
    );
    const removingLabel = screen.getByText("Removing");
    expect(removingLabel).toHaveClass("town-shimmer-text");
    expect(removingLabel).not.toHaveClass("text-app-danger", "text-foreground");
  });
});
