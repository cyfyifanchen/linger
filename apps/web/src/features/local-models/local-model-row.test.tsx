import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { ModelRow } from "./local-model-row";
import type { LocalModel, LocalModelsView } from "./local-models-queries";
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
    expanded?: boolean;
    inSpotlight?: boolean;
    isMyModel?: boolean;
    onBenchmark?: () => void;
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
      expanded={options.expanded ?? false}
      inSpotlight={options.inSpotlight}
      isMyModel={options.isMyModel}
      onBenchmark={options.onBenchmark}
      onCancel={vi.fn()}
      onDownload={vi.fn()}
      onLoad={vi.fn()}
      onRemove={vi.fn()}
      onToggle={vi.fn()}
      onUnload={vi.fn()}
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

describe("ModelRow deployment health check footer trigger", () => {
  it("enables Health check on expanded loaded My Models rows and invokes onBenchmark", () => {
    const onBenchmark = vi.fn();
    const loaded = makeModel({
      endpoint: { base_url: "http://127.0.0.1:18100/v1" },
      state: "loaded",
    });
    const view: LocalModelsView = {
      ...makeView(loaded),
      benchmark_supported: true,
    };

    render(
      renderRow(loaded, {
        expanded: true,
        isMyModel: true,
        onBenchmark,
        view,
      }),
    );

    const button = screen.getByRole("button", { name: "Health check" });
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(onBenchmark).toHaveBeenCalledTimes(1);
  });

  it("renders disabled Health check with start-first tooltip on expanded idle My Models rows", () => {
    const idle = makeModel({ state: "idle" });
    const view: LocalModelsView = {
      ...makeView(idle),
      benchmark_supported: true,
    };

    render(
      renderRow(idle, {
        expanded: true,
        isMyModel: true,
        onBenchmark: vi.fn(),
        view,
      }),
    );

    const button = screen.getByRole("button", { name: "Health check" });
    expect(button).toBeDisabled();
    const tooltips = screen.getAllByRole("tooltip", { hidden: true });
    expect(
      tooltips.some((node) =>
        node.textContent?.includes(
          "Start this model first to run a deployment health check.",
        ),
      ),
    ).toBe(true);
  });

  it("hides Health check on Model Market rows, non-owners, offline computers, unsupported kits, and non-installed states", () => {
    const loaded = makeModel({
      endpoint: { base_url: "http://127.0.0.1:18100/v1" },
      state: "loaded",
    });
    const supportedView: LocalModelsView = {
      ...makeView(loaded),
      benchmark_supported: true,
    };

    // Model Market / Spotlight (isMyModel omitted/false)
    const { rerender } = render(
      renderRow(loaded, {
        expanded: true,
        inSpotlight: true,
        isMyModel: false,
        onBenchmark: vi.fn(),
        view: supportedView,
      }),
    );
    expect(
      screen.queryByRole("button", { name: "Health check" }),
    ).not.toBeInTheDocument();

    // Non-owner
    rerender(
      renderRow(loaded, {
        expanded: true,
        isMyModel: true,
        onBenchmark: vi.fn(),
        view: { ...supportedView, viewer_is_owner: false },
      }),
    );
    expect(
      screen.queryByRole("button", { name: "Health check" }),
    ).not.toBeInTheDocument();

    // Offline Computer
    rerender(
      renderRow(loaded, {
        expanded: true,
        isMyModel: true,
        onBenchmark: vi.fn(),
        view: {
          ...supportedView,
          computer: { ...supportedView.computer, status: "offline" },
        },
      }),
    );
    expect(
      screen.queryByRole("button", { name: "Health check" }),
    ).not.toBeInTheDocument();

    // Kit without benchmark capability
    rerender(
      renderRow(loaded, {
        expanded: true,
        isMyModel: true,
        onBenchmark: vi.fn(),
        view: { ...supportedView, benchmark_supported: false },
      }),
    );
    expect(
      screen.queryByRole("button", { name: "Health check" }),
    ).not.toBeInTheDocument();

    // Transient / unavailable states (downloading, loading, failed, available)
    for (const state of [
      "downloading",
      "loading",
      "failed",
      "absent",
    ] as const) {
      const model = makeModel({ state });
      rerender(
        renderRow(model, {
          expanded: true,
          isMyModel: true,
          onBenchmark: vi.fn(),
          view: { ...makeView(model), benchmark_supported: true },
        }),
      );
      expect(
        screen.queryByRole("button", { name: "Health check" }),
      ).not.toBeInTheDocument();
    }
  });
});
