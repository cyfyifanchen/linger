import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import type {
  EventSourceFactory,
  EventSourceLike,
  EventStreamClock,
} from "@/features/teamhub/event-stream";
import { teamHubAuthenticationSignals } from "@/features/teamhub/teamhub-authentication";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { LocalModelBenchDialog } from "./local-model-bench-dialog";
import type { LocalModelBenchHistoryEntry } from "./local-model-bench-stream";
import { ModelsPage } from "./local-models-page";
import { labView, localModel } from "./local-models-test-support";
import { modelStatus } from "./local-models-rules";

const tenantId = "tenant-northstar";
const computerId = "computer-lab";
const modelId = "qwen3-coder-30b:Q4_K_M";

const startPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/{modelId}/benchmark";
const cancelPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/{modelId}/benchmark/cancel";
const historyPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/{modelId}/benchmark/history";

class FakeEventSource implements EventSourceLike {
  readonly listeners = new Map<string, Set<(event: MessageEvent) => void>>();
  closed = false;

  constructor(readonly url: string) {}

  addEventListener(
    type: string,
    listener: (event: MessageEvent) => void,
  ): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  close(): void {
    this.closed = true;
  }

  emit(type: string, data = ""): void {
    if (this.closed) return;
    const event = new MessageEvent(type, { data });
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }
}

function createFakeStreamHarness() {
  const sources: FakeEventSource[] = [];
  const timers = new Map<number, () => void>();
  let nextTimerId = 1;

  const eventSourceFactory: EventSourceFactory = (url) => {
    const source = new FakeEventSource(url);
    sources.push(source);
    return source;
  };
  const clock: EventStreamClock = {
    clearTimeout(id) {
      timers.delete(id as number);
    },
    setTimeout(callback) {
      const id = nextTimerId++;
      timers.set(id, callback);
      return id;
    },
  };
  const flushTimers = () => {
    const pending = [...timers.entries()];
    timers.clear();
    for (const [, cb] of pending) cb();
  };
  const latest = () => sources.at(-1);
  return { clock, eventSourceFactory, flushTimers, latest, sources, timers };
}

function benchEventRecord(
  seq: number,
  runId: string,
  eventType: string,
  event: Record<string, unknown>,
  observedAt = "2026-12-19T02:20:00Z",
): string {
  return JSON.stringify({
    event,
    event_type: eventType,
    model_id: modelId,
    observed_at: observedAt,
    run_id: runId,
    seq,
  });
}

function sampleCompletedResult(overrides: Record<string, unknown> = {}) {
  return {
    disclaimer: "Local deployment health check.",
    elapsed_s: 42.5,
    empirical_summary: {
      confidence: "high",
      context_tokens: 65536,
      decode_tok_s: 64.8,
      deployed_context_tokens: 65536,
      engine: "mlx",
      engine_version: "0.25.0",
      prefill_tok_s: 542.6,
      timestamp: "2026-12-19T02:20:00Z",
      ttfo_ms: 195.0,
      ttft_ms: 168.0,
      validity: "valid",
    },
    host_telemetry: {
      memory_pressure_worst: "normal",
      swapouts_delta_mib: 0,
      vram_peak_ratio: 0.42,
      vram_total_mib: 49152,
      vram_used_peak_mib: 20643,
    },
    model: modelId,
    overall_status: "pass",
    pillars: {
      accuracy: {
        cases: [
          {
            detail: null,
            diagnostics: [],
            dimension: "tool_calling",
            http_status: 200,
            id: "tool_call_schema_basic",
            passed: true,
            status: "correct",
            tool_json_broken: false,
            truncated: false,
          },
        ],
        status: "pass",
        summary: {
          diagnostics: ["ALL_CHECKS_OK"],
          pass_rate: 1,
          passed: 10,
          thinking_detected: true,
          tool_json_broken_count: 0,
          total: 10,
          truncated_count: 0,
        },
      },
      context: {
        rungs: [
          {
            actual_prompt_tokens: 16384,
            decode_tok_s: 61.4,
            memory_snapshot: {
              swapouts_delta_mib: 0,
              vram_ratio: 0.36,
            },
            prefill_tok_s: 532,
            recall_rate: 1.0,
            target_tokens: 16384,
            ttft_ms: 2980,
          },
          {
            actual_prompt_tokens: 65536,
            decode_tok_s: 54.1,
            memory_snapshot: {
              swapouts_delta_mib: 0,
              vram_ratio: 0.42,
            },
            prefill_tok_s: 476,
            recall_rate: 0.94,
            target_tokens: 65536,
            ttft_ms: 13120,
          },
        ],
        status: "pass",
        summary: {
          deployed_context_tokens: 65536,
          mean_recall_rate: 0.97,
          probe_ceiling_tokens: 65536,
          rungs_completed: 2,
          rungs_planned: 2,
          stop_reason: null,
          verified_effective_ctx: 65536,
        },
      },
      throughput: {
        cold_prefill: [
          {
            actual_pp: 2056,
            http_status: 200,
            prefill_tok_s: 543.6,
            requested_pp: 2048,
            ttft_ms: 3782,
          },
        ],
        short_decode: [
          {
            completion_tokens: 128,
            decode_tok_s: 65.1,
            http_status: 200,
            prompt_tokens: 64,
            trial: 1,
            ttfo_ms: 195,
            ttft_ms: 168,
          },
        ],
        status: "pass",
        summary: {
          decode_tok_s: 64.8,
          prefill_tok_s: 542.6,
          tpot_ms: 15.4,
          ttfo_ms: 195,
          ttft_ms: 168,
          warm_cache_hit_pct: 94.2,
          warm_ttft_speedup_x: 3.8,
        },
      },
    },
    preset: "quick",
    recommendations: [],
    run_id: "run-1",
    schema: "localmodels.bench-result/v1",
    target: {
      api_key: "should-be-stripped",
      base_url: "http://127.0.0.1:18100/v1",
      context_tokens: 65536,
      engine: "mlx",
      engine_version: "0.25.0",
      model_id: modelId,
    },
    tests: ["throughput", "accuracy", "context"],
    ...overrides,
  };
}

function renderBenchDialog(
  options: {
    offline?: boolean;
    onClose?: () => void;
    runtime?: ReturnType<typeof createTestTeamHubRuntime>;
    streamHarness?: ReturnType<typeof createFakeStreamHarness>;
  } = {},
) {
  const runtime = options.runtime ?? createTestTeamHubRuntime();
  const streamHarness = options.streamHarness ?? createFakeStreamHarness();
  const view = labView({ benchmark_supported: true });
  const loadedModel = localModel({
    context_tokens: 65536,
    endpoint: { base_url: "http://127.0.0.1:18100/v1" },
    engine_label: "MLX 0.25 · Metal",
    id: modelId,
    name: "Qwen3 Coder 30B",
    state: "loaded",
  });
  const entry = {
    model: loadedModel,
    status: modelStatus(loadedModel),
    used_by: [],
  };
  const rendered = render(
    <TeamHubRuntimeProvider runtime={runtime}>
      <LocalModelBenchDialog
        computerId={computerId}
        entry={entry}
        offline={options.offline}
        onClose={options.onClose ?? vi.fn()}
        streamOptions={{
          clock: streamHarness.clock,
          eventSourceFactory: streamHarness.eventSourceFactory,
          network: {
            isOnline: () => true,
            subscribeOnline: () => () => undefined,
          },
        }}
        tenantId={tenantId}
        view={view}
      />
    </TeamHubRuntimeProvider>,
  );
  return { ...rendered, runtime, streamHarness };
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  vi.restoreAllMocks();
});

describe("LocalModelBenchDialog", () => {
  it("renders the honest disclaimer in en and zh-CN and enforces preset/pillar selection with at-least-1 guard", async () => {
    const runtime = createTestTeamHubRuntime();
    const startRequests: unknown[] = [];
    runtime.server.on("POST", startPath, ({ body }) => {
      startRequests.push(body);
      return Response.json({
        computer_id: computerId,
        model_id: modelId,
        outcome: "accepted",
        run_id: "run-custom",
      });
    });

    const { rerender, streamHarness } = renderBenchDialog({ runtime });
    // Close initial attach probe cleanly with zero events.
    act(() => {
      streamHarness.latest()?.emit("error");
    });

    expect(screen.getByText(/not an official SimplexAI Score/u)).toBeVisible();
    expect(screen.getByRole("tab", { name: "Quick (~1 min)" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    const throughputBtn = screen.getByRole("button", { name: "Throughput" });
    const accuracyBtn = screen.getByRole("button", { name: "Accuracy" });
    const contextBtn = screen.getByRole("button", { name: "Context" });
    expect(throughputBtn).toHaveAttribute("aria-pressed", "true");
    expect(accuracyBtn).toHaveAttribute("aria-pressed", "true");
    expect(contextBtn).toHaveAttribute("aria-pressed", "true");

    // Deselect Accuracy and Context; attempting to deselect the last remaining pillar must keep it selected.
    fireEvent.click(accuracyBtn);
    fireEvent.click(contextBtn);
    expect(accuracyBtn).toHaveAttribute("aria-pressed", "false");
    expect(contextBtn).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(throughputBtn);
    expect(throughputBtn).toHaveAttribute("aria-pressed", "true");

    // Switch to Thorough preset and run.
    fireEvent.click(screen.getByRole("tab", { name: "Thorough (~3 min)" }));
    fireEvent.click(screen.getByRole("button", { name: "Run health check" }));

    await waitFor(() => {
      expect(startRequests).toEqual([
        { preset: "thorough", tests: ["throughput"] },
      ]);
    });

    // Switch language to zh-CN and verify localized disclaimer preserving SimplexAI Score brand.
    await act(async () => {
      await setLanguage("zh-CN");
    });
    const view = labView({ benchmark_supported: true });
    const loadedModel = localModel({
      context_tokens: 65536,
      endpoint: { base_url: "http://127.0.0.1:18100/v1" },
      engine_label: "MLX 0.25 · Metal",
      id: modelId,
      name: "Qwen3 Coder 30B",
      state: "loaded",
    });
    rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <LocalModelBenchDialog
          computerId={computerId}
          entry={{
            model: loadedModel,
            status: modelStatus(loadedModel),
            used_by: [],
          }}
          onClose={vi.fn()}
          streamOptions={{
            clock: streamHarness.clock,
            eventSourceFactory: streamHarness.eventSourceFactory,
          }}
          tenantId={tenantId}
          view={view}
        />
      </TeamHubRuntimeProvider>,
    );
    expect(
      screen.getByText(
        new RegExp(zhCN.localModelBench.disclaimerBody.slice(0, 12), "u"),
      ),
    ).toBeVisible();
    expect(screen.getByText(/SimplexAI Score/u)).toBeVisible();
  });

  it("streams live SSE progress, renders 3-pillar summary, expandable details, and copies sanitized JSON", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("POST", startPath, () =>
      Response.json({
        computer_id: computerId,
        model_id: modelId,
        outcome: "accepted",
        run_id: "run-1",
      }),
    );

    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    try {
      const { streamHarness } = renderBenchDialog({ runtime });
      act(() => {
        streamHarness.latest()?.emit("error");
      });

      fireEvent.click(screen.getByRole("button", { name: "Run health check" }));
      await waitFor(() => {
        expect(streamHarness.sources.length).toBe(2);
      });

      const live = streamHarness.latest()!;
      act(() => {
        live.emit(
          "bench.event",
          benchEventRecord(1, "run-1", "start", {
            context_tokens: 65536,
            engine: "mlx",
            model: modelId,
            preset: "quick",
            run_id: "run-1",
            schema: "localmodels.bench-event/v1",
            tests: ["throughput", "accuracy", "context"],
            type: "start",
          }),
        );
        live.emit(
          "bench.event",
          benchEventRecord(2, "run-1", "pillar_done", {
            pillar: "throughput",
            schema: "localmodels.bench-event/v1",
            status: "pass",
            summary: { decode_tok_s: 64.8, prefill_tok_s: 542.6, ttft_ms: 168 },
            type: "pillar_done",
          }),
        );
        live.emit(
          "bench.event",
          benchEventRecord(3, "run-1", "progress", {
            current: 2,
            message: "Context 16K rung (2/4)",
            percent: 50,
            pillar: "context",
            schema: "localmodels.bench-event/v1",
            step: "rung_16384",
            total: 4,
            type: "progress",
          }),
        );
      });

      expect(screen.getByText("Context 16K rung (2/4)")).toBeVisible();
      expect(screen.getByText("64.8 tok/s")).toBeVisible();
      expect(screen.getByRole("button", { name: "Stop" })).toBeVisible();

      act(() => {
        live.emit(
          "bench.event",
          benchEventRecord(4, "run-1", "done", {
            elapsed_s: 42.5,
            overall_status: "pass",
            result: sampleCompletedResult(),
            result_schema: "localmodels.bench-result/v1",
            run_id: "run-1",
            schema: "localmodels.bench-event/v1",
            type: "done",
          }),
        );
      });

      expect(live.closed).toBe(true);
      expect(screen.getByText("64.8 tok/s")).toBeVisible();
      expect(screen.getByText("10 / 10 passed")).toBeVisible();
      expect(screen.getByText("64K / 64K verified")).toBeVisible();
      expect(screen.getByText("97%")).toBeVisible();

      // Expand Details and verify per-prompt timings, probe row, and context rung table.
      fireEvent.click(screen.getByRole("button", { name: "Details" }));
      expect(screen.getByText("Decode trial 1")).toBeVisible();
      expect(screen.getByText("tool_call_schema_basic")).toBeVisible();
      expect(screen.getByText("16K")).toBeVisible();

      // Copy JSON strips sensitive target.api_key and gives feedback.
      fireEvent.click(screen.getByRole("button", { name: "Copy JSON" }));
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledTimes(1);
      });
      const copied = JSON.parse(writeText.mock.calls[0]![0] as string) as {
        target: Record<string, unknown>;
      };
      expect(copied.target.api_key).toBeUndefined();
      expect(screen.getByRole("button", { name: "Copied JSON" })).toBeVisible();
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, "clipboard", originalClipboard);
      } else {
        Reflect.deleteProperty(navigator, "clipboard");
      }
    }
  });

  it("cancels an active benchmark via /benchmark/cancel and retains partial completed pillars", async () => {
    const runtime = createTestTeamHubRuntime();
    const cancelPayloads: unknown[] = [];
    runtime.server
      .on("POST", startPath, () =>
        Response.json({
          computer_id: computerId,
          model_id: modelId,
          outcome: "accepted",
          run_id: "run-cancel",
        }),
      )
      .on("POST", cancelPath, ({ body }) => {
        cancelPayloads.push(body);
        return Response.json({
          cancelled: true,
          computer_id: computerId,
          model_id: modelId,
          run_id: "run-cancel",
        });
      });

    const { streamHarness } = renderBenchDialog({ runtime });
    act(() => {
      streamHarness.latest()?.emit("error");
    });

    fireEvent.click(screen.getByRole("button", { name: "Run health check" }));
    await waitFor(() => expect(streamHarness.sources.length).toBe(2));

    const live = streamHarness.latest()!;
    act(() => {
      live.emit(
        "bench.event",
        benchEventRecord(1, "run-cancel", "start", {
          context_tokens: 65536,
          engine: "mlx",
          model: modelId,
          preset: "quick",
          run_id: "run-cancel",
          schema: "localmodels.bench-event/v1",
          tests: ["throughput", "accuracy", "context"],
          type: "start",
        }),
      );
      live.emit(
        "bench.event",
        benchEventRecord(2, "run-cancel", "pillar_done", {
          pillar: "throughput",
          schema: "localmodels.bench-event/v1",
          status: "pass",
          summary: {
            decode_tok_s: 58.2,
            prefill_tok_s: 490.0,
            ttft_ms: 175,
            warm_cache_hit_pct: 91,
          },
          type: "pillar_done",
        }),
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => {
      expect(cancelPayloads).toEqual([{ run_id: "run-cancel" }]);
    });

    act(() => {
      live.emit(
        "bench.event",
        benchEventRecord(3, "run-cancel", "cancelled", {
          code: "CANCELLED",
          detail: "cancelled by user",
          model: modelId,
          run_id: "run-cancel",
          schema: "localmodels.bench-event/v1",
          type: "cancelled",
        }),
      );
    });

    expect(screen.getByText("Health check stopped")).toBeVisible();
    expect(screen.getByText("Partial")).toBeVisible();
    expect(screen.getByText("58.2 tok/s")).toBeVisible();
    expect(screen.getByRole("button", { name: "Run again" })).toBeVisible();
  });

  it("shows a calm SLOTS_BUSY banner without interrupting chat and retries cleanly", async () => {
    const runtime = createTestTeamHubRuntime();
    let attempt = 0;
    runtime.server.on("POST", startPath, () => {
      attempt += 1;
      if (attempt === 1) {
        return teamHubErrorResponse(409, "LOCAL_MODEL_SLOTS_BUSY");
      }
      return Response.json({
        computer_id: computerId,
        model_id: modelId,
        outcome: "accepted",
        run_id: "run-retry",
      });
    });

    const { streamHarness } = renderBenchDialog({ runtime });
    act(() => {
      streamHarness.latest()?.emit("error");
    });

    fireEvent.click(screen.getByRole("button", { name: "Run health check" }));
    await waitFor(() => {
      expect(
        screen.getByText("Paused — an active chat is using this model"),
      ).toBeVisible();
    });
    expect(
      screen.getByText(/Your conversation was not interrupted/u),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(attempt).toBe(2);
      expect(streamHarness.sources.length).toBe(2);
    });
  });

  it("auto-attaches on LOCAL_MODEL_JOB_RUNNING when a run is active on this model, else ignores retained bursts and shows calm banner", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("POST", startPath, () =>
      teamHubErrorResponse(409, "LOCAL_MODEL_JOB_RUNNING"),
    );

    const { streamHarness } = renderBenchDialog({ runtime });
    act(() => {
      streamHarness.latest()?.emit("error");
    });

    // First attempt: active run exists on this model -> attaches seamlessly after settle window
    // and syncs disabled controls to the attached run's preset & pillars.
    fireEvent.click(screen.getByRole("button", { name: "Run health check" }));
    await waitFor(() => expect(streamHarness.sources.length).toBe(2));

    act(() => {
      streamHarness.latest()!.emit(
        "bench.event",
        benchEventRecord(1, "run-existing", "start", {
          context_tokens: 65536,
          engine: "mlx",
          model: modelId,
          preset: "thorough",
          run_id: "run-existing",
          schema: "localmodels.bench-event/v1",
          tests: ["throughput"],
          type: "start",
        }),
      );
      streamHarness.flushTimers();
    });
    expect(screen.getByText("Running health check")).toBeVisible();
    expect(
      screen.getByRole("tab", { name: "Thorough (~3 min)" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("button", { name: "Throughput" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: "Accuracy" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(
      screen.queryByText("Another operation is running on this computer"),
    ).not.toBeInTheDocument();

    // Finish the attached run, then simulate JOB_RUNNING owned by a different job
    // while the server replays the 15-minute retained burst for run-existing.
    act(() => {
      streamHarness.latest()!.emit(
        "bench.event",
        benchEventRecord(2, "run-existing", "cancelled", {
          code: "CANCELLED",
          detail: "stopped",
          model: modelId,
          run_id: "run-existing",
          schema: "localmodels.bench-event/v1",
          type: "cancelled",
        }),
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Run again" }));
    await waitFor(() => expect(streamHarness.sources.length).toBe(3));
    act(() => {
      const replay = streamHarness.latest()!;
      replay.emit(
        "bench.event",
        benchEventRecord(1, "run-existing", "start", {
          context_tokens: 65536,
          engine: "mlx",
          model: modelId,
          preset: "thorough",
          run_id: "run-existing",
          schema: "localmodels.bench-event/v1",
          tests: ["throughput"],
          type: "start",
        }),
      );
      replay.emit(
        "bench.event",
        benchEventRecord(2, "run-existing", "cancelled", {
          code: "CANCELLED",
          detail: "stopped",
          model: modelId,
          run_id: "run-existing",
          schema: "localmodels.bench-event/v1",
          type: "cancelled",
        }),
      );
      replay.emit("error");
    });
    await waitFor(() => {
      expect(
        screen.getByText("Another operation is running on this computer"),
      ).toBeVisible();
    });
    expect(screen.queryByText("Health check stopped")).not.toBeInTheDocument();
    expect(streamHarness.timers.size).toBe(0);
  });

  it("ignores an unknown retained terminal burst on LOCAL_MODEL_JOB_RUNNING without overwriting state", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("POST", startPath, () =>
      teamHubErrorResponse(409, "LOCAL_MODEL_JOB_RUNNING"),
    );

    const { streamHarness } = renderBenchDialog({ runtime });
    act(() => {
      streamHarness.latest()?.emit("error");
    });

    fireEvent.click(screen.getByRole("button", { name: "Run health check" }));
    await waitFor(() => expect(streamHarness.sources.length).toBe(2));

    // Server replays an earlier completed run [start, done] and closes immediately.
    act(() => {
      const replay = streamHarness.latest()!;
      replay.emit(
        "bench.event",
        benchEventRecord(1, "run-stale", "start", {
          context_tokens: 65536,
          engine: "mlx",
          model: modelId,
          preset: "quick",
          run_id: "run-stale",
          schema: "localmodels.bench-event/v1",
          tests: ["throughput"],
          type: "start",
        }),
      );
      replay.emit(
        "bench.event",
        benchEventRecord(2, "run-stale", "done", {
          elapsed_s: 20,
          overall_status: "pass",
          result: sampleCompletedResult({ run_id: "run-stale" }),
          result_schema: "localmodels.bench-result/v1",
          run_id: "run-stale",
          schema: "localmodels.bench-event/v1",
          type: "done",
        }),
      );
    });

    await waitFor(() => {
      expect(
        screen.getByText("Another operation is running on this computer"),
      ).toBeVisible();
    });
    expect(screen.queryByText("64.8 tok/s")).not.toBeInTheDocument();
    expect(streamHarness.timers.size).toBe(0);
  });

  it("handles synthetic COMPUTER_OFFLINE error even when seq matches lastSeq without reconnecting", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("POST", startPath, () =>
      Response.json({
        computer_id: computerId,
        model_id: modelId,
        outcome: "accepted",
        run_id: "run-disconnect",
      }),
    );

    const { streamHarness } = renderBenchDialog({ runtime });
    act(() => {
      streamHarness.latest()?.emit("error");
    });

    fireEvent.click(screen.getByRole("button", { name: "Run health check" }));
    await waitFor(() => expect(streamHarness.sources.length).toBe(2));

    const live = streamHarness.latest()!;
    act(() => {
      live.emit("open");
      live.emit(
        "bench.event",
        benchEventRecord(1, "run-disconnect", "start", {
          context_tokens: 65536,
          engine: "mlx",
          model: modelId,
          preset: "quick",
          run_id: "run-disconnect",
          schema: "localmodels.bench-event/v1",
          tests: ["throughput", "accuracy", "context"],
          type: "start",
        }),
      );
      live.emit(
        "bench.event",
        benchEventRecord(2, "run-disconnect", "pillar_done", {
          pillar: "throughput",
          schema: "localmodels.bench-event/v1",
          status: "pass",
          summary: { decode_tok_s: 64.8, prefill_tok_s: 542.6, ttft_ms: 168 },
          type: "pillar_done",
        }),
      );
      live.emit(
        "bench.event",
        benchEventRecord(3, "run-disconnect", "progress", {
          current: 1,
          message: "Running accuracy probes",
          percent: 25,
          pillar: "accuracy",
          schema: "localmodels.bench-event/v1",
          step: "case_1",
          total: 4,
          type: "progress",
        }),
      );
      // Synthetic COMPUTER_OFFLINE reuses cache.lastSeq (seq=3) without advancing seq.
      live.emit(
        "bench.event",
        benchEventRecord(3, "run-disconnect", "error", {
          code: "COMPUTER_OFFLINE",
          detail: "computer disconnected",
          model: modelId,
          run_id: "run-disconnect",
          schema: "localmodels.bench-event/v1",
          type: "error",
        }),
      );
      live.emit("error");
    });

    expect(live.closed).toBe(true);
    expect(streamHarness.timers.size).toBe(0);
    expect(screen.getByText("Computer is offline")).toBeVisible();
    expect(screen.queryByText("Running health check")).not.toBeInTheDocument();
    expect(screen.getByText("Partial")).toBeVisible();
    expect(screen.getByText("64.8 tok/s")).toBeVisible();
  });

  it("surfaces synthetic cold-hydration error frames with seq=0 or unchanged lastSeq without reconnecting", async () => {
    // Case 1: Cold hydration failure on initial attach (seq=0, run_id="hydrate-failed").
    const cold = renderBenchDialog();
    const attach = cold.streamHarness.latest()!;
    act(() => {
      attach.emit("open");
      attach.emit(
        "bench.event",
        benchEventRecord(0, "hydrate-failed", "error", {
          code: "BENCH_TIMEOUT",
          detail: "status RPC timed out",
          model: modelId,
          run_id: "hydrate-failed",
          schema: "localmodels.bench-event/v1",
          type: "error",
        }),
      );
      attach.emit("error");
    });
    expect(attach.closed).toBe(true);
    expect(cold.streamHarness.timers.size).toBe(0);
    expect(screen.getByText("Health check timed out")).toBeVisible();
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
    cold.unmount();
    cleanup();

    // Case 2: Cold hydration failure during live reconnect (run_id="hydrate-failed", seq=0)
    // must bypass expectedRunId/seq deduplication, terminate cleanly, and keep partial results.
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("POST", startPath, () =>
      Response.json({
        computer_id: computerId,
        model_id: modelId,
        outcome: "accepted",
        run_id: "run-hydrate-err",
      }),
    );
    const liveRun = renderBenchDialog({ runtime });
    act(() => {
      liveRun.streamHarness.latest()?.emit("error");
    });

    fireEvent.click(screen.getByRole("button", { name: "Run health check" }));
    await waitFor(() => expect(liveRun.streamHarness.sources.length).toBe(2));

    const first = liveRun.streamHarness.latest()!;
    act(() => {
      first.emit("open");
      first.emit(
        "bench.event",
        benchEventRecord(1, "run-hydrate-err", "start", {
          context_tokens: 65536,
          engine: "mlx",
          model: modelId,
          preset: "quick",
          run_id: "run-hydrate-err",
          schema: "localmodels.bench-event/v1",
          tests: ["throughput", "accuracy"],
          type: "start",
        }),
      );
      first.emit(
        "bench.event",
        benchEventRecord(2, "run-hydrate-err", "pillar_done", {
          pillar: "throughput",
          schema: "localmodels.bench-event/v1",
          status: "pass",
          summary: { decode_tok_s: 62.1, prefill_tok_s: 518.0, ttft_ms: 171 },
          type: "pillar_done",
        }),
      );
      first.emit("error");
    });

    act(() => {
      liveRun.streamHarness.flushTimers();
    });
    const reconnected = liveRun.streamHarness.latest()!;
    act(() => {
      reconnected.emit("open");
      reconnected.emit(
        "bench.event",
        benchEventRecord(2, "hydrate-failed", "error", {
          code: "BENCH_TIMEOUT",
          detail: "status RPC timed out during reconnect",
          model: modelId,
          run_id: "hydrate-failed",
          schema: "localmodels.bench-event/v1",
          type: "error",
        }),
      );
      reconnected.emit("error");
    });

    expect(reconnected.closed).toBe(true);
    expect(liveRun.streamHarness.timers.size).toBe(0);
    expect(screen.getByText("Health check timed out")).toBeVisible();
    expect(screen.queryByText("Running health check")).not.toBeInTheDocument();
    expect(screen.getByText("Partial")).toBeVisible();
    expect(screen.getByText("62.1 tok/s")).toBeVisible();
  });

  it("verifies liveness via after_seq=0 before declaring a live run interrupted on empty 200 close", async () => {
    // Case A: transient drop during a slow rung (after_seq=2 closes empty, then
    // after_seq=0 verification probe replays start(seq=1) -> resumes & completes!).
    const slowRuntime = createTestTeamHubRuntime();
    slowRuntime.server.on("POST", startPath, () =>
      Response.json({
        computer_id: computerId,
        model_id: modelId,
        outcome: "accepted",
        run_id: "run-slow-rung",
      }),
    );

    const slow = renderBenchDialog({ runtime: slowRuntime });
    act(() => {
      slow.streamHarness.latest()?.emit("error");
    });

    fireEvent.click(screen.getByRole("button", { name: "Run health check" }));
    await waitFor(() => expect(slow.streamHarness.sources.length).toBe(2));

    const firstSlow = slow.streamHarness.latest()!;
    act(() => {
      firstSlow.emit("open");
      firstSlow.emit(
        "bench.event",
        benchEventRecord(1, "run-slow-rung", "start", {
          context_tokens: 65536,
          engine: "mlx",
          model: modelId,
          preset: "quick",
          run_id: "run-slow-rung",
          schema: "localmodels.bench-event/v1",
          tests: ["throughput", "accuracy", "context"],
          type: "start",
        }),
      );
      firstSlow.emit(
        "bench.event",
        benchEventRecord(2, "run-slow-rung", "pillar_done", {
          pillar: "throughput",
          schema: "localmodels.bench-event/v1",
          status: "pass",
          summary: { decode_tok_s: 64.8, prefill_tok_s: 542.6, ttft_ms: 168 },
          type: "pillar_done",
        }),
      );
      firstSlow.emit("error");
    });

    // Reconnect 1 uses after_seq=2 and drops cleanly before seq=3 arrives.
    act(() => {
      slow.streamHarness.flushTimers();
    });
    const slowReconnect = slow.streamHarness.latest()!;
    expect(slowReconnect.url).toContain("after_seq=2");
    act(() => {
      slowReconnect.emit("open");
      slowReconnect.emit("error");
    });
    // Must stay running and schedule an after_seq=0 verification reconnect.
    expect(screen.getByText("Running health check")).toBeVisible();
    expect(
      screen.queryByText("Health check interrupted"),
    ).not.toBeInTheDocument();
    expect(slow.streamHarness.timers.size).toBe(1);

    act(() => {
      slow.streamHarness.flushTimers();
    });
    const probe = slow.streamHarness.latest()!;
    expect(probe.url).toContain("after_seq=0");
    act(() => {
      probe.emit("open");
      // Ring buffer replays seq=1 (deduplicated client-side, proving run is alive).
      probe.emit(
        "bench.event",
        benchEventRecord(1, "run-slow-rung", "start", {
          context_tokens: 65536,
          engine: "mlx",
          model: modelId,
          preset: "quick",
          run_id: "run-slow-rung",
          schema: "localmodels.bench-event/v1",
          tests: ["throughput", "accuracy", "context"],
          type: "start",
        }),
      );
      probe.emit(
        "bench.event",
        benchEventRecord(3, "run-slow-rung", "done", {
          elapsed_s: 42.5,
          overall_status: "pass",
          result: sampleCompletedResult({ run_id: "run-slow-rung" }),
          result_schema: "localmodels.bench-result/v1",
          run_id: "run-slow-rung",
          schema: "localmodels.bench-event/v1",
          type: "done",
        }),
      );
    });
    const slowResultsHeader = screen
      .getByText("Results")
      .closest("div") as HTMLElement;
    expect(within(slowResultsHeader).getByText("Healthy")).toBeVisible();
    expect(screen.getByText("64.8 tok/s")).toBeVisible();
    expect(slow.streamHarness.timers.size).toBe(0);
    slow.unmount();
    cleanup();

    // Case B: true Daemon restart (after_seq=2 closes empty AND after_seq=0
    // verification probe also closes empty -> cleanly exits running).
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("POST", startPath, () =>
      Response.json({
        computer_id: computerId,
        model_id: modelId,
        outcome: "accepted",
        run_id: "run-evicted",
      }),
    );

    const { streamHarness } = renderBenchDialog({ runtime });
    act(() => {
      streamHarness.latest()?.emit("error");
    });

    fireEvent.click(screen.getByRole("button", { name: "Run health check" }));
    await waitFor(() => expect(streamHarness.sources.length).toBe(2));

    const live = streamHarness.latest()!;
    act(() => {
      live.emit("open");
      live.emit(
        "bench.event",
        benchEventRecord(1, "run-evicted", "start", {
          context_tokens: 65536,
          engine: "mlx",
          model: modelId,
          preset: "quick",
          run_id: "run-evicted",
          schema: "localmodels.bench-event/v1",
          tests: ["throughput", "accuracy"],
          type: "start",
        }),
      );
      live.emit(
        "bench.event",
        benchEventRecord(2, "run-evicted", "pillar_done", {
          pillar: "throughput",
          schema: "localmodels.bench-event/v1",
          status: "pass",
          summary: { decode_tok_s: 61.5, prefill_tok_s: 510.0, ttft_ms: 170 },
          type: "pillar_done",
        }),
      );
      live.emit("error");
    });

    act(() => {
      streamHarness.flushTimers();
    });
    const reconnected = streamHarness.latest()!;
    expect(reconnected.url).toContain("after_seq=2");
    act(() => {
      reconnected.emit("open");
      reconnected.emit("error");
    });
    expect(streamHarness.timers.size).toBe(1);

    // Verification reconnect with after_seq=0 also closes with 0 events.
    act(() => {
      streamHarness.flushTimers();
    });
    const verifyEmpty = streamHarness.latest()!;
    expect(verifyEmpty.url).toContain("after_seq=0");
    act(() => {
      verifyEmpty.emit("open");
      verifyEmpty.emit("error");
    });

    await waitFor(() => {
      expect(screen.getByText("Health check interrupted")).toBeVisible();
    });
    expect(streamHarness.timers.size).toBe(0);
    expect(screen.queryByText("Running health check")).not.toBeInTheDocument();
    expect(screen.getByText("Partial")).toBeVisible();
    expect(screen.getByText("61.5 tok/s")).toBeVisible();
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
  });

  it("closes initial attach and keeps Run health check locked during pending start and 409 activeOnly settle", async () => {
    // Case A: clicking Run health check while initial attach probe is still open.
    let resolveStart!: (response: Response) => void;
    let startCalls = 0;
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("POST", startPath, () => {
      startCalls += 1;
      return new Promise<Response>((resolve) => {
        resolveStart = resolve;
      });
    });

    const pending = renderBenchDialog({ runtime });
    const initialAttach = pending.streamHarness.latest()!;
    expect(initialAttach.closed).toBe(false);

    const runButton = screen.getByRole("button", { name: "Run health check" });
    fireEvent.click(runButton);

    // Initial attach stream must be closed immediately and Run button locked.
    expect(initialAttach.closed).toBe(true);
    expect(runButton).toBeDisabled();
    await waitFor(() => expect(startCalls).toBe(1));
    // Duplicate click while pending must be ignored.
    fireEvent.click(runButton);
    expect(startCalls).toBe(1);

    resolveStart(
      Response.json({
        computer_id: computerId,
        model_id: modelId,
        outcome: "accepted",
        run_id: "run-after-attach",
      }),
    );
    await waitFor(() => expect(pending.streamHarness.sources.length).toBe(2));
    expect(screen.getByText("Running health check")).toBeVisible();
    pending.unmount();
    cleanup();

    // Case B: 409 LOCAL_MODEL_JOB_RUNNING keeps starting=true while activeOnly settles.
    const conflictRuntime = createTestTeamHubRuntime();
    let conflictCalls = 0;
    conflictRuntime.server.on("POST", startPath, () => {
      conflictCalls += 1;
      return teamHubErrorResponse(409, "LOCAL_MODEL_JOB_RUNNING");
    });
    const conflict = renderBenchDialog({ runtime: conflictRuntime });
    act(() => {
      conflict.streamHarness.latest()?.emit("error");
    });

    const conflictRunBtn = screen.getByRole("button", {
      name: "Run health check",
    });
    fireEvent.click(conflictRunBtn);
    await waitFor(() => expect(conflict.streamHarness.sources.length).toBe(2));

    // Before activeOnly settles, Run health check remains disabled.
    expect(conflictRunBtn).toBeDisabled();
    fireEvent.click(conflictRunBtn);
    expect(conflictCalls).toBe(1);

    // Once activeOnly closes empty, JOB_RUNNING banner renders and button unlocks.
    act(() => {
      conflict.streamHarness.latest()!.emit("error");
    });
    await waitFor(() => {
      expect(
        screen.getByText("Another operation is running on this computer"),
      ).toBeVisible();
    });
    expect(conflictRunBtn).toBeEnabled();
  });

  it("falls back when result.overall_status is omitted, renders skipped neutrally, and reflects contextStatus when stopReason is null", () => {
    const { streamHarness } = renderBenchDialog();
    const base = sampleCompletedResult();
    const omittedOverallResult: Record<string, unknown> = {
      ...base,
      pillars: {
        ...base.pillars,
        context: {
          ...base.pillars.context,
          status: "fail",
          summary: {
            ...base.pillars.context.summary,
            mean_recall_rate: 0.42,
            stop_reason: null,
            verified_effective_ctx: 8192,
          },
        },
        throughput: {
          ...base.pillars.throughput,
          status: "skipped",
        },
      },
    };
    delete omittedOverallResult.overall_status;

    act(() => {
      streamHarness.latest()!.emit(
        "bench.event",
        benchEventRecord(1, "run-fallback-status", "done", {
          elapsed_s: 28.4,
          overall_status: "fail",
          result: omittedOverallResult,
          result_schema: "localmodels.bench-result/v1",
          run_id: "run-fallback-status",
          schema: "localmodels.bench-event/v1",
          type: "done",
        }),
      );
    });

    // Overall badge falls back to done.overall_status ("fail" -> "Issues found").
    const resultsHeader = screen
      .getByText("Results")
      .closest("div") as HTMLElement;
    expect(within(resultsHeader).getByText("Issues found")).toBeVisible();
    expect(
      within(resultsHeader).queryByText("Healthy"),
    ).not.toBeInTheDocument();

    // ContextCard reflects contextStatus="fail" even when stopReason is null.
    const contextCard = screen
      .getByText("8K / 64K verified")
      .closest("[data-bench-card='context']") as HTMLElement;
    expect(within(contextCard).getByText("Issues found")).toBeVisible();
    expect(
      within(contextCard).queryByText("Completed"),
    ).not.toBeInTheDocument();

    // ThroughputCard renders skipped pillar neutrally.
    const throughputCard = screen
      .getByText("64.8 tok/s")
      .closest("[data-bench-card='throughput']") as HTMLElement;
    expect(within(throughputCard).getByText("Skipped")).toBeVisible();

    cleanup();

    // Overall status "skipped" renders neutral Skipped pill, not Issues found.
    const skippedRun = renderBenchDialog();
    act(() => {
      skippedRun.streamHarness.latest()!.emit(
        "bench.event",
        benchEventRecord(1, "run-skipped", "done", {
          elapsed_s: 1.2,
          overall_status: "skipped",
          result: sampleCompletedResult({ overall_status: "skipped" }),
          result_schema: "localmodels.bench-result/v1",
          run_id: "run-skipped",
          schema: "localmodels.bench-event/v1",
          type: "done",
        }),
      );
    });
    const skippedHeader = screen
      .getByText("Results")
      .closest("div") as HTMLElement;
    expect(within(skippedHeader).getByText("Skipped")).toBeVisible();
    expect(
      within(skippedHeader).queryByText("Issues found"),
    ).not.toBeInTheDocument();
  });

  it("renders amber Thinking truncated and Recall collapsed pills for upstream context stop_reason values", () => {
    const cases = [
      {
        expectedLabel: "Thinking truncated",
        stopReason: "unclosed_think_truncation",
      },
      {
        expectedLabel: "Recall collapsed",
        stopReason: "zero_recall_collapse",
      },
    ];

    for (const testCase of cases) {
      const { streamHarness, unmount } = renderBenchDialog();
      const base = sampleCompletedResult();
      const result = {
        ...base,
        overall_status: "warn",
        pillars: {
          ...base.pillars,
          context: {
            ...base.pillars.context,
            status: "warn",
            summary: {
              ...base.pillars.context.summary,
              stop_reason: testCase.stopReason,
              verified_effective_ctx: 16384,
            },
          },
        },
      };

      act(() => {
        streamHarness.latest()!.emit(
          "bench.event",
          benchEventRecord(1, `run-${testCase.stopReason}`, "done", {
            elapsed_s: 21.5,
            overall_status: "warn",
            result,
            result_schema: "localmodels.bench-result/v1",
            run_id: `run-${testCase.stopReason}`,
            schema: "localmodels.bench-event/v1",
            type: "done",
          }),
        );
      });

      const contextCard = screen
        .getByText("16K / 64K verified")
        .closest("[data-bench-card='context']") as HTMLElement;
      const pill = within(contextCard).getByText(testCase.expectedLabel);
      expect(pill).toBeVisible();
      expect(pill.className).toContain("town-badge-warning");
      expect(
        within(contextCard).queryByText("Stopped early"),
      ).not.toBeInTheDocument();
      unmount();
      cleanup();
    }
  });

  it("reports session expiry via shared teamHubAuthenticationSignals without extra /v0/me calls", () => {
    const runtime = createTestTeamHubRuntime();
    let meCalls = 0;
    runtime.server.on("GET", "/v0/me", () => {
      meCalls += 1;
      return Response.json({});
    });

    const listener = vi.fn();
    const unsubscribe = teamHubAuthenticationSignals.subscribe(listener);
    try {
      const { streamHarness } = renderBenchDialog({ runtime });
      act(() => {
        streamHarness.latest()!.emit("session.expired");
      });
      expect(listener).toHaveBeenCalledWith(
        "authentication-required",
        "session-expired",
      );
      expect(meCalls).toBe(0);
    } finally {
      unsubscribe();
    }
  });

  it("resets elapsed timer from observedAt when 409 auto-attach attaches to a newer run", async () => {
    const t0 = Date.parse("2026-12-19T03:00:00Z");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      const runtime = createTestTeamHubRuntime();
      let startCalls = 0;
      runtime.server.on("POST", startPath, () => {
        startCalls += 1;
        if (startCalls === 1) {
          return Response.json({
            computer_id: computerId,
            model_id: modelId,
            outcome: "accepted",
            run_id: "run-first",
          });
        }
        return teamHubErrorResponse(409, "LOCAL_MODEL_JOB_RUNNING");
      });

      const { streamHarness } = renderBenchDialog({ runtime });
      act(() => {
        streamHarness.latest()?.emit("error");
      });

      // Run 1 starts at t0 and completes.
      fireEvent.click(screen.getByRole("button", { name: "Run health check" }));
      await waitFor(() => expect(streamHarness.sources.length).toBe(2));
      act(() => {
        const first = streamHarness.latest()!;
        first.emit(
          "bench.event",
          benchEventRecord(
            1,
            "run-first",
            "start",
            {
              preset: "quick",
              run_id: "run-first",
              tests: ["throughput"],
              type: "start",
            },
            new Date(t0).toISOString(),
          ),
        );
        first.emit(
          "bench.event",
          benchEventRecord(2, "run-first", "done", {
            elapsed_s: 12.0,
            overall_status: "pass",
            result: sampleCompletedResult({ run_id: "run-first" }),
            run_id: "run-first",
            type: "done",
          }),
        );
      });
      const firstHeader = screen
        .getByText("Results")
        .closest("div") as HTMLElement;
      expect(within(firstHeader).getByText("Healthy")).toBeVisible();

      // Two minutes later, another client starts run-second 5 seconds ago.
      nowSpy.mockReturnValue(t0 + 120_000);
      fireEvent.click(screen.getByRole("button", { name: "Run again" }));
      await waitFor(() => expect(streamHarness.sources.length).toBe(3));

      act(() => {
        streamHarness.latest()!.emit(
          "bench.event",
          benchEventRecord(
            1,
            "run-second",
            "start",
            {
              preset: "quick",
              run_id: "run-second",
              tests: ["throughput"],
              type: "start",
            },
            new Date(t0 + 115_000).toISOString(),
          ),
        );
        streamHarness.flushTimers();
      });

      // Elapsed timer must reflect run-second's 5s age, NOT run-first's 120s age.
      expect(screen.getByText("5s")).toBeVisible();
      expect(screen.queryByText("120s")).not.toBeInTheDocument();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("hides live spinner while offline and exits running cleanly if Computer returns with no active run", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("POST", startPath, () =>
      Response.json({
        computer_id: computerId,
        model_id: modelId,
        outcome: "accepted",
        run_id: "run-offline-recover",
      }),
    );

    const streamHarness = createFakeStreamHarness();
    const view = labView({ benchmark_supported: true });
    const loadedModel = localModel({
      context_tokens: 65536,
      endpoint: { base_url: "http://127.0.0.1:18100/v1" },
      engine_label: "MLX 0.25 · Metal",
      id: modelId,
      name: "Qwen3 Coder 30B",
      state: "loaded",
    });
    const entry = {
      model: loadedModel,
      status: modelStatus(loadedModel),
      used_by: [],
    };
    const streamOptions = {
      clock: streamHarness.clock,
      eventSourceFactory: streamHarness.eventSourceFactory,
      network: {
        isOnline: () => true,
        subscribeOnline: () => () => undefined,
      },
    };

    const { rerender } = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <LocalModelBenchDialog
          computerId={computerId}
          entry={entry}
          offline={false}
          onClose={vi.fn()}
          streamOptions={streamOptions}
          tenantId={tenantId}
          view={view}
        />
      </TeamHubRuntimeProvider>,
    );
    act(() => {
      streamHarness.latest()?.emit("error");
    });

    fireEvent.click(screen.getByRole("button", { name: "Run health check" }));
    await waitFor(() => expect(streamHarness.sources.length).toBe(2));

    act(() => {
      const live = streamHarness.latest()!;
      live.emit("open");
      live.emit(
        "bench.event",
        benchEventRecord(1, "run-offline-recover", "start", {
          context_tokens: 65536,
          engine: "mlx",
          model: modelId,
          preset: "quick",
          run_id: "run-offline-recover",
          schema: "localmodels.bench-event/v1",
          tests: ["throughput", "accuracy"],
          type: "start",
        }),
      );
      live.emit(
        "bench.event",
        benchEventRecord(2, "run-offline-recover", "pillar_done", {
          pillar: "throughput",
          schema: "localmodels.bench-event/v1",
          status: "pass",
          summary: { decode_tok_s: 59.4, prefill_tok_s: 480.0, ttft_ms: 174 },
          type: "pillar_done",
        }),
      );
    });

    // Computer goes offline mid-run: live checklist/Stop hide, partial card stays.
    rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <LocalModelBenchDialog
          computerId={computerId}
          entry={entry}
          offline={true}
          onClose={vi.fn()}
          streamOptions={streamOptions}
          tenantId={tenantId}
          view={view}
        />
      </TeamHubRuntimeProvider>,
    );
    expect(screen.getByText("Computer is offline")).toBeVisible();
    expect(screen.queryByText("Running health check")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Stop" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("59.4 tok/s")).toBeVisible();

    // Computer returns online after a Daemon restart (no active run on stream).
    rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <LocalModelBenchDialog
          computerId={computerId}
          entry={entry}
          offline={false}
          onClose={vi.fn()}
          streamOptions={streamOptions}
          tenantId={tenantId}
          view={view}
        />
      </TeamHubRuntimeProvider>,
    );
    await waitFor(() => expect(streamHarness.sources.length).toBe(3));
    act(() => {
      streamHarness.latest()!.emit("error");
    });

    await waitFor(() => {
      expect(screen.getByText("Health check interrupted")).toBeVisible();
    });
    expect(
      screen.queryByRole("button", { name: "Stop" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run again" })).toBeEnabled();
    expect(screen.getByText("59.4 tok/s")).toBeVisible();
  });

  it("recovers cleanly when cancel returns cancelled=false, LOCAL_COMPUTER_OFFLINE, or 504 timeout", async () => {
    const startLiveRun = async (
      cancelHandler: () => Response,
      runId: string,
    ) => {
      const runtime = createTestTeamHubRuntime();
      runtime.server
        .on("POST", startPath, () =>
          Response.json({
            computer_id: computerId,
            model_id: modelId,
            outcome: "accepted",
            run_id: runId,
          }),
        )
        .on("POST", cancelPath, cancelHandler);

      const rendered = renderBenchDialog({ runtime });
      act(() => {
        rendered.streamHarness.latest()?.emit("error");
      });
      fireEvent.click(screen.getByRole("button", { name: "Run health check" }));
      await waitFor(() =>
        expect(rendered.streamHarness.sources.length).toBe(2),
      );
      const live = rendered.streamHarness.latest()!;
      act(() => {
        live.emit("open");
        live.emit(
          "bench.event",
          benchEventRecord(1, runId, "start", {
            context_tokens: 65536,
            engine: "mlx",
            model: modelId,
            preset: "quick",
            run_id: runId,
            schema: "localmodels.bench-event/v1",
            tests: ["throughput", "accuracy"],
            type: "start",
          }),
        );
      });
      return { ...rendered, live };
    };

    // Case 1a: cancel returns cancelled=false and one-shot attach finds no run -> exits running.
    const case1a = await startLiveRun(
      () =>
        Response.json({
          cancelled: false,
          computer_id: computerId,
          model_id: modelId,
          run_id: "run-c1a",
        }),
      "run-c1a",
    );
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(case1a.streamHarness.sources.length).toBe(3));
    expect(case1a.live.closed).toBe(true);
    act(() => {
      case1a.streamHarness.latest()!.emit("error");
    });
    await waitFor(() => {
      expect(screen.getByText("Health check interrupted")).toBeVisible();
    });
    case1a.unmount();
    cleanup();

    // Case 1b: cancel returns cancelled=false because the run already finished -> attach collects retained done.
    const case1b = await startLiveRun(
      () =>
        Response.json({
          cancelled: false,
          computer_id: computerId,
          model_id: modelId,
          run_id: "run-c1b",
        }),
      "run-c1b",
    );
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(case1b.streamHarness.sources.length).toBe(3));
    expect(case1b.live.closed).toBe(true);
    act(() => {
      case1b.streamHarness.latest()!.emit(
        "bench.event",
        benchEventRecord(2, "run-c1b", "done", {
          elapsed_s: 42.5,
          overall_status: "pass",
          result: sampleCompletedResult({ run_id: "run-c1b" }),
          result_schema: "localmodels.bench-result/v1",
          run_id: "run-c1b",
          schema: "localmodels.bench-event/v1",
          type: "done",
        }),
      );
    });
    await waitFor(() => {
      expect(screen.getByText("64.8 tok/s")).toBeVisible();
    });
    expect(screen.getByRole("button", { name: "Run again" })).toBeEnabled();
    case1b.unmount();
    cleanup();

    // Case 2: cancel rejects with LOCAL_COMPUTER_OFFLINE -> closes stream & shows offline banner.
    const case2 = await startLiveRun(
      () => teamHubErrorResponse(503, "LOCAL_COMPUTER_OFFLINE"),
      "run-c2",
    );
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => {
      expect(screen.getByText("Computer is offline")).toBeVisible();
    });
    expect(case2.live.closed).toBe(true);
    case2.unmount();
    cleanup();

    // Case 3: cancel rejects with 504 LOCAL_MODEL_ACTION_UNCONFIRMED -> closes stream & shows timeout banner.
    const case3 = await startLiveRun(
      () => teamHubErrorResponse(504, "LOCAL_MODEL_ACTION_UNCONFIRMED"),
      "run-c3",
    );
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => {
      expect(screen.getByText("Health check timed out")).toBeVisible();
    });
    expect(case3.live.closed).toBe(true);
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
  });

  it("renders memory auto-brake amber callout, non-duplicated card badges, and fallback prefill token label", () => {
    const { streamHarness } = renderBenchDialog();
    const brakeResult = sampleCompletedResult({
      host_telemetry: {
        memory_pressure_worst: "critical",
        swapouts_delta_mib: 384.5,
        vram_peak_ratio: 0.95,
      },
      overall_status: "fail",
      pillars: {
        ...sampleCompletedResult().pillars,
        accuracy: {
          cases: [
            {
              detail: "Malformed JSON",
              diagnostics: ["TOOL_JSON_BROKEN"],
              dimension: "tool_calling",
              http_status: 200,
              id: "tool_call_schema_basic",
              passed: false,
              status: "wrong",
              tool_json_broken: true,
              truncated: false,
            },
          ],
          status: "fail",
          summary: {
            diagnostics: ["TOOL_JSON_BROKEN"],
            pass_rate: 0.7,
            passed: 7,
            thinking_detected: false,
            tool_json_broken_count: 2,
            total: 10,
            truncated_count: 0,
          },
        },
        context: {
          rungs: [
            {
              actual_prompt_tokens: 32768,
              decode_tok_s: 22.1,
              memory_snapshot: {
                swapouts_delta_mib: 384.5,
                vram_ratio: 0.95,
              },
              prefill_tok_s: 244,
              recall_rate: 0.71,
              target_tokens: 32768,
              ttft_ms: 11480,
            },
          ],
          status: "fail",
          summary: {
            deployed_context_tokens: 65536,
            mean_recall_rate: 0.85,
            probe_ceiling_tokens: 65536,
            rungs_completed: 1,
            rungs_planned: 2,
            stop_reason: "memory_brake:swapouts_delta_mib=384.5",
            verified_effective_ctx: 16384,
          },
        },
        throughput: {
          ...sampleCompletedResult().pillars.throughput,
          cold_prefill: [
            {
              actual_pp: 0,
              http_status: 500,
              prefill_tok_s: 0,
              requested_pp: 512,
              ttft_ms: 0,
            },
          ],
        },
      },
      recommendations: ["Lower context length to 16K to avoid swapouts."],
    });

    act(() => {
      streamHarness.latest()!.emit(
        "bench.event",
        benchEventRecord(1, "run-brake", "done", {
          elapsed_s: 39.1,
          overall_status: "fail",
          result: brakeResult,
          result_schema: "localmodels.bench-result/v1",
          run_id: "run-brake",
          schema: "localmodels.bench-event/v1",
          type: "done",
        }),
      );
    });

    const callout = screen.getByRole("alert");
    expect(
      within(callout).getByText("Stopped early to protect memory"),
    ).toBeVisible();
    expect(
      within(callout).getByText(/Swapouts \+384\.5 MiB · VRAM peak 95%/u),
    ).toBeVisible();
    expect(
      within(callout).getByText(
        "Lower context length to 16K to avoid swapouts.",
      ),
    ).toBeVisible();
    expect(
      within(callout).getByText("Your model settings were not changed."),
    ).toBeVisible();

    // AccuracyCard shows Tool JSON malformed ONLY once (top pill) and falls back to Pass rate below.
    const accuracyCard = screen
      .getByText("7 / 10 passed")
      .closest("[data-bench-card='accuracy']") as HTMLElement;
    expect(
      within(accuracyCard).getAllByText("Tool JSON malformed"),
    ).toHaveLength(1);
    expect(within(accuracyCard).getByText("Pass rate")).toBeVisible();
    expect(within(accuracyCard).getByText("70%")).toBeVisible();

    // ContextCard shows Memory brake ONLY once (top pill) and Rungs 1 / 2 below.
    const contextCard = screen
      .getByText("16K / 64K verified")
      .closest("[data-bench-card='context']") as HTMLElement;
    expect(within(contextCard).getAllByText("Memory brake")).toHaveLength(1);
    expect(within(contextCard).getByText("Rungs")).toBeVisible();
    expect(within(contextCard).getByText("1 / 2")).toBeVisible();

    // Expand Details and verify Cold prefill uses requested_pp (512) instead of 0 when actual_pp is 0.
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(screen.getByText("Cold prefill (512 tok)")).toBeVisible();
    expect(screen.queryByText("Cold prefill (0 tok)")).not.toBeInTheDocument();
  });

  it("loads collapsible Recent runs on demand (up to 5 newest entries) and reconnects with after_seq", async () => {
    const runtime = createTestTeamHubRuntime();
    let historyCalls = 0;
    const entries: LocalModelBenchHistoryEntry[] = Array.from(
      { length: 7 },
      (_, idx) => ({
        confidence: "high",
        context_tokens: 32768,
        decode_tok_s: 50 + idx,
        deployed_context_tokens: 65536,
        engine: "mlx",
        engine_version: `0.25.${idx}`,
        prefill_tok_s: 450 + idx * 10,
        timestamp: `2026-12-1${idx}T10:00:00Z`,
        ttft_ms: 180,
        validity: "valid",
      }),
    );
    runtime.server
      .on("GET", historyPath, () => {
        historyCalls += 1;
        return Response.json({
          computer_id: computerId,
          entries,
          model_id: modelId,
        });
      })
      .on("POST", startPath, () =>
        Response.json({
          computer_id: computerId,
          model_id: modelId,
          outcome: "accepted",
          run_id: "run-reconnect",
        }),
      );

    const { streamHarness, unmount } = renderBenchDialog({ runtime });
    act(() => {
      streamHarness.latest()?.emit("error");
    });

    // Not fetched until expanded.
    expect(historyCalls).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Recent runs" }));
    await waitFor(() => {
      expect(historyCalls).toBe(1);
      expect(screen.getByText("mlx 0.25.6")).toBeVisible();
    });
    // Capped at 5 newest entries: oldest 2 (0.25.0 and 0.25.1) are excluded.
    expect(screen.getByText("mlx 0.25.2")).toBeVisible();
    expect(screen.queryByText("mlx 0.25.1")).not.toBeInTheDocument();

    // Start a live run, receive seq 1, drop connection, verify reconnect uses after_seq=1.
    fireEvent.click(screen.getByRole("button", { name: "Run health check" }));
    await waitFor(() => expect(streamHarness.sources.length).toBe(2));
    const live = streamHarness.latest()!;
    act(() => {
      live.emit(
        "bench.event",
        benchEventRecord(1, "run-reconnect", "start", {
          context_tokens: 65536,
          engine: "mlx",
          model: modelId,
          preset: "quick",
          run_id: "run-reconnect",
          schema: "localmodels.bench-event/v1",
          tests: ["throughput"],
          type: "start",
        }),
      );
      live.emit("error");
    });
    expect(
      screen.getByText("Connection interrupted — reconnecting to stream…"),
    ).toBeVisible();

    act(() => {
      streamHarness.flushTimers();
    });
    const reconnected = streamHarness.latest()!;
    expect(reconnected.url).toContain("after_seq=1");

    // Unmounting cleanly closes the active EventSource.
    unmount();
    expect(reconnected.closed).toBe(true);
  });

  it("keeps Model Market untouched and lazily opens the dialog only from My Models expanded rows", async () => {
    const runtime = createTestTeamHubRuntime();
    const view = labView({ benchmark_supported: true });
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: view.computer.computer_id,
        display_name: view.computer.display_name,
        status: view.computer.status,
      },
    ];
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source",
        ({ params }) =>
          Response.json({
            computer_id: params.computerId,
            direct_pi: true,
            mode: "local",
            online: true,
            viewer_is_owner: true,
          }),
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
        () => Response.json(view),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
        ({ params }) =>
          Response.json(
            { action: "refresh", computer_id: params.computerId },
            { status: 202 },
          ),
      );

    // Prevent EventSource errors in jsdom when the lazy dialog mounts.
    const origEventSource = globalThis.EventSource;
    const openedUrls: string[] = [];
    class MockGlobalEventSource extends FakeEventSource {
      constructor(url: string) {
        super(url);
        openedUrls.push(url);
      }
    }
    vi.stubGlobal("EventSource", MockGlobalEventSource);

    try {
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
              <Suspense fallback={null}>
                <ModelsPage />
              </Suspense>
            ),
            path: "/t/:tenantId/settings/models",
          },
        ],
        {
          initialEntries: [
            `/t/${tenantId}/settings/models?computer=${view.computer.computer_id}`,
          ],
        },
      );

      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const loadedRowToggle = await screen.findByRole("button", {
        name: "Qwen3 Coder 30B",
      });
      const idleRowToggle = screen.getByRole("button", { name: "Gemma 3 27B" });
      const marketRowToggle = screen.getByRole("button", {
        name: "GPT-OSS 20B",
      });

      // Expand one Model Market row, one My Models idle row, and one My Models loaded row.
      fireEvent.click(marketRowToggle);
      fireEvent.click(idleRowToggle);
      fireEvent.click(loadedRowToggle);

      const marketCard = marketRowToggle.closest("article") as HTMLElement;
      expect(
        within(marketCard).queryByRole("button", { name: "Health check" }),
      ).not.toBeInTheDocument();

      const idleCard = idleRowToggle.closest("article") as HTMLElement;
      expect(
        within(idleCard).getByRole("button", { name: "Health check" }),
      ).toBeDisabled();

      const loadedCard = loadedRowToggle.closest("article") as HTMLElement;
      const loadedTrigger = within(loadedCard).getByRole("button", {
        name: "Health check",
      });
      expect(loadedTrigger).toBeEnabled();

      // Clicking Health check lazily loads and opens the dialog.
      fireEvent.click(loadedTrigger);
      expect(
        await screen.findByText(/not an official SimplexAI Score/u),
      ).toBeVisible();
      expect(openedUrls.some((url) => url.includes("/benchmark/stream"))).toBe(
        true,
      );
    } finally {
      vi.stubGlobal("EventSource", origEventSource);
    }
  });
});
