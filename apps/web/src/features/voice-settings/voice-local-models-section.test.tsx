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
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalSpeechModel,
  TeamHubLocalSpeechView,
} from "@/features/teamhub/teamhub-types";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { VoiceLocalModelsSection } from "./voice-local-models-section";
import { localSpeechQueryKey } from "./voice-settings-queries";

const tenantId = "tenant-northstar";
const computerId = "comp-studio";
const voiceSettingsPath = "/v0/tenants/{tenantId}/voice-settings";
const voicePolicyPath = "/v0/tenants/{tenantId}/voice-media-policy";
const localSpeechPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech";
const localSpeechActionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech/actions";

function senseVoice(
  overrides: Partial<TeamHubLocalSpeechModel> = {},
): TeamHubLocalSpeechModel {
  return {
    active: false,
    commercial_notice: null,
    disk_size_bytes: 248_512_512,
    engine: "sherpa-onnx",
    gpu_supported: false,
    id: "sensevoice-small",
    language_count: 5,
    languages: ["en"],
    license: "MIT",
    license_url: "https://example.com/license",
    name: "SenseVoice Small (INT8)",
    quality_rating: "fast-cjk",
    ram_estimate_bytes: 629_145_600,
    state: "absent",
    vram_estimate_bytes: 0,
    ...overrides,
  };
}

function speechView(
  model: TeamHubLocalSpeechModel,
  observedAt: string,
  targetComputerId = computerId,
  displayName = "Studio",
): TeamHubLocalSpeechView {
  return {
    available: true,
    computer: {
      computer_id: targetComputerId,
      display_name: displayName,
      status: "online",
    },
    models: [model],
    observed_at: observedAt,
    viewer_is_owner: true,
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function acceptedActionResponse(
  action: string,
  modelId: string,
  targetComputerId = computerId,
) {
  return Response.json(
    {
      action,
      computer_id: targetComputerId,
      model_id: modelId,
    },
    { status: 202 },
  );
}

function setup(
  model = senseVoice(),
  view: TeamHubLocalSpeechView = speechView(model, "2026-11-28T10:00:00Z"),
  actionError?: { code: string; status: number },
  settingsOverrides?: {
    local_computer_id?: string;
    local_model_id?: string;
  },
) {
  const runtime = createTestTeamHubRuntime();
  const state = {
    view,
    viewsByComputer: { [computerId]: view } as Record<
      string,
      TeamHubLocalSpeechView
    >,
  };
  const settingsUpdates: unknown[] = [];
  runtime.server
    .on("GET", voicePolicyPath, () => ({
      active_speech_provider: "local" as const,
      local_speech_available: true,
      local_speech_ready: false,
      voice_available: true,
      voice_media_supported: true,
    }))
    .on("GET", voiceSettingsPath, () => ({
      keep_loaded_seconds: 900,
      language: "auto",
      silence_timeout_seconds: 0,
      speech_provider: "local" as const,
      use_gpu: true,
      ...settingsOverrides,
    }))
    .on("PUT", voiceSettingsPath, ({ body }) => {
      settingsUpdates.push(body);
      return body;
    })
    .on("GET", localSpeechPath, ({ params }) =>
      params.computerId && params.computerId !== computerId
        ? state.viewsByComputer[params.computerId]
        : state.view,
    )
    .on("POST", localSpeechActionPath, ({ body, params }) =>
      actionError
        ? Response.json(
            {
              error: {
                code: actionError.code,
                message: "action failed",
                request_id: "req-1",
              },
            },
            { status: actionError.status },
          )
        : acceptedActionResponse(
            (body as { action: string }).action,
            (body as { model_id?: string }).model_id ?? "sensevoice-small",
            params.computerId ?? computerId,
          ),
    );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  // No TeamHubEventSync: while the realtime stream is down (reconnecting, or
  // closed on a hidden page) no local-speech hint arrives, so only the
  // section's own reads can show the action's effect.
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <VoiceLocalModelsSection
            computerId={computerId}
            localInUse
            tenantId={tenantId}
          />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  function rerenderComputer(nextComputerId: string) {
    rendered.rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <VoiceLocalModelsSection
              computerId={nextComputerId}
              localInUse
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
  }

  return { queryClient, rerenderComputer, runtime, settingsUpdates, state };
}

function speechRow(modelId: string): HTMLElement {
  const row = document.querySelector(`[data-speech-model="${modelId}"]`);
  if (!(row instanceof HTMLElement)) throw new Error(`no row ${modelId}`);
  return row;
}

async function findSpeechRow(modelId: string): Promise<HTMLElement> {
  return waitFor(() => speechRow(modelId));
}

async function requestDownload(runtime: TestTeamHubRuntime) {
  const row = await findSpeechRow("sensevoice-small");
  const downloadButton = within(row).getByRole("button", {
    name: /^Download /u,
  });
  expect(downloadButton).toBeInTheDocument();
  fireEvent.click(downloadButton);
  // The read after TeamHub accepts the action still returns the snapshot the
  // Computer reported before the download started.
  await waitFor(() =>
    expect(
      runtime.server.requestsTo("GET", localSpeechPath).length,
    ).toBeGreaterThanOrEqual(2),
  );
  return row;
}

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("VoiceLocalModelsSection", () => {
  it("keeps the first row following its download when a second row starts and finishes first", async () => {
    const second = senseVoice({
      id: "sensevoice-large",
      name: "SenseVoice Large",
    });
    const view = speechView(senseVoice(), "2026-11-28T10:00:00Z");
    view.models = [senseVoice(), second];
    const { runtime, state } = setup(senseVoice(), view);
    const first = await requestDownload(runtime);
    expect(within(first).getByRole("progressbar")).toBeInTheDocument();

    const secondRow = speechRow("sensevoice-large");
    const readsBeforeSecond = runtime.server.requestsTo(
      "GET",
      localSpeechPath,
    ).length;
    fireEvent.click(
      within(secondRow).getByRole("button", {
        name: /^Download /u,
      }),
    );
    await waitFor(() => {
      expect(
        runtime.server.requestsTo("POST", localSpeechActionPath),
      ).toHaveLength(2);
      expect(
        runtime.server.requestsTo("GET", localSpeechPath).length,
      ).toBeGreaterThanOrEqual(readsBeforeSecond + 1);
    });
    expect(within(secondRow).getByRole("progressbar")).toBeInTheDocument();

    // The first row keeps following its own download instead of falling back
    // to the snapshot the Computer reported before it started.
    expect(within(first).getByRole("progressbar")).toBeInTheDocument();

    // The only downloaded model becomes the local fallback while the other
    // row stays Downloading and continues polling.
    const secondDone = senseVoice({
      id: "sensevoice-large",
      name: "SenseVoice Large",
      state: "idle",
    });
    state.view = speechView(senseVoice(), "2026-11-28T10:00:10Z");
    state.view.models = [senseVoice(), secondDone];
    expect(await within(secondRow).findByText("In use")).toBeInTheDocument();
    expect(within(first).getByRole("progressbar")).toBeInTheDocument();

    state.view = speechView(
      senseVoice({ state: "idle" }),
      "2026-11-28T10:00:20Z",
    );
    state.view.models = [senseVoice({ state: "idle" }), secondDone];
    expect(await within(first).findByText("In use")).toBeInTheDocument();
    expect(within(secondRow).getByRole("radio")).toBeEnabled();
  });

  it("keeps row 1 pending while its POST is still in flight after row 2 settles", async () => {
    const second = senseVoice({
      id: "sensevoice-large",
      name: "SenseVoice Large",
    });
    const view = speechView(senseVoice(), "2026-11-28T10:00:00Z");
    view.models = [senseVoice(), second];
    const { runtime } = setup(senseVoice(), view);

    const firstPost = deferred<Response>();
    const secondPost = deferred<Response>();
    runtime.server.on("POST", localSpeechActionPath, ({ body }) => {
      const modelId = (body as { model_id?: string }).model_id;
      return modelId === "sensevoice-large"
        ? secondPost.promise
        : firstPost.promise;
    });

    const first = await findSpeechRow("sensevoice-small");
    const secondRow = speechRow("sensevoice-large");

    fireEvent.click(within(first).getByRole("button", { name: /^Download /u }));
    fireEvent.click(
      within(secondRow).getByRole("button", {
        name: /^Download /u,
      }),
    );
    expect(within(first).getByRole("progressbar")).toBeInTheDocument();
    expect(within(secondRow).getByRole("progressbar")).toBeInTheDocument();

    await waitFor(() =>
      expect(
        runtime.server.requestsTo("POST", localSpeechActionPath),
      ).toHaveLength(2),
    );
    const readsBeforeSecondSettle = runtime.server.requestsTo(
      "GET",
      localSpeechPath,
    ).length;

    secondPost.resolve(acceptedActionResponse("download", "sensevoice-large"));
    await waitFor(() =>
      expect(
        runtime.server.requestsTo("GET", localSpeechPath).length,
      ).toBeGreaterThanOrEqual(readsBeforeSecondSettle + 1),
    );

    // Row 1's own POST has not settled yet, so row 2 settling must not clear
    // row 1's pending state.
    expect(within(first).getByRole("progressbar")).toBeInTheDocument();
    expect(within(secondRow).getByRole("progressbar")).toBeInTheDocument();

    firstPost.resolve(teamHubErrorResponse(500, "LOCAL_SPEECH_ACTION_FAILED"));
    expect(
      await within(first).findByRole("button", {
        name: /^Download /u,
      }),
    ).toBeInTheDocument();
    expect(within(secondRow).getByRole("progressbar")).toBeInTheDocument();
  });

  it("does not let an earlier in-flight action clear a newer overlapping pending action on the same row", async () => {
    const { runtime, state } = setup();
    const downloadPost = deferred<Response>();
    const cancelPost = deferred<Response>();
    runtime.server.on("POST", localSpeechActionPath, ({ body }) => {
      const action = (body as { action: string }).action;
      return action === "cancel" ? cancelPost.promise : downloadPost.promise;
    });

    const row = await findSpeechRow("sensevoice-small");

    fireEvent.click(within(row).getByRole("button", { name: /^Download /u }));
    expect(within(row).getByRole("progressbar")).toBeInTheDocument();

    fireEvent.click(within(row).getByRole("button", { name: /^Cancel /u }));
    expect(within(row).getByText("Cancelling…")).toBeInTheDocument();

    await waitFor(() =>
      expect(
        runtime.server.requestsTo("POST", localSpeechActionPath),
      ).toHaveLength(2),
    );
    const readsBeforeDownloadSettle = runtime.server.requestsTo(
      "GET",
      localSpeechPath,
    ).length;

    downloadPost.resolve(
      acceptedActionResponse("download", "sensevoice-small"),
    );
    await waitFor(() =>
      expect(
        runtime.server.requestsTo("GET", localSpeechPath).length,
      ).toBeGreaterThanOrEqual(readsBeforeDownloadSettle + 1),
    );

    // Settling the earlier download POST must leave the newer cancel pending
    // entry intact instead of reverting the row to Downloading.
    expect(within(row).getByText("Cancelling…")).toBeInTheDocument();
    expect(within(row).queryByRole("progressbar")).not.toBeInTheDocument();

    const readsBeforeCancelSettle = runtime.server.requestsTo(
      "GET",
      localSpeechPath,
    ).length;
    cancelPost.resolve(acceptedActionResponse("cancel", "sensevoice-small"));
    await waitFor(() =>
      expect(
        runtime.server.requestsTo("GET", localSpeechPath).length,
      ).toBeGreaterThanOrEqual(readsBeforeCancelSettle + 1),
    );
    expect(within(row).getByText("Cancelling…")).toBeInTheDocument();

    state.view = speechView(senseVoice(), "2026-11-28T10:00:05Z");
    await waitFor(() =>
      expect(within(row).queryByText("Cancelling…")).not.toBeInTheDocument(),
    );
    expect(
      within(row).getByRole("button", { name: /^Download /u }),
    ).toBeEnabled();
  });

  it("expires each accepted row on its own 60s deadline without resetting earlier rows", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-28T10:00:00Z"));
    try {
      const second = senseVoice({
        id: "sensevoice-large",
        name: "SenseVoice Large",
      });
      const view = speechView(senseVoice(), "2026-11-28T10:00:00Z");
      view.models = [senseVoice(), second];
      const { runtime } = setup(senseVoice(), view);

      runtime.server.on("POST", localSpeechActionPath, ({ body }) => {
        const modelId = (body as { model_id?: string }).model_id;
        if (modelId === "sensevoice-small") {
          return teamHubErrorResponse(504, "LOCAL_SPEECH_ACTION_UNCONFIRMED");
        }
        return acceptedActionResponse(
          "download",
          modelId ?? "sensevoice-large",
        );
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const first = speechRow("sensevoice-small");
      const secondRow = speechRow("sensevoice-large");

      // t = 0: start unconfirmed download on row 1.
      fireEvent.click(
        within(first).getByRole("button", {
          name: /^Download /u,
        }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(within(first).getByRole("progressbar")).toBeInTheDocument();
      expect(screen.queryByText(/did not confirm/)).not.toBeInTheDocument();

      // t = 50s: start accepted download on row 2; row 1's 60s deadline stays at t = 60s.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50_000);
      });
      expect(within(first).getByRole("progressbar")).toBeInTheDocument();

      fireEvent.click(
        within(secondRow).getByRole("button", {
          name: /^Download /u,
        }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(within(first).getByRole("progressbar")).toBeInTheDocument();
      expect(within(secondRow).getByRole("progressbar")).toBeInTheDocument();

      // t = 60s: row 1 expires right on time and surfaces the unconfirmed error,
      // while row 2 stays Downloading.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(within(first).queryByRole("progressbar")).not.toBeInTheDocument();
      expect(
        within(first).getByRole("button", {
          name: /^Download /u,
        }),
      ).toBeInTheDocument();
      expect(
        screen.getByText(
          "The Computer did not confirm the action in time. Try again.",
        ),
      ).toBeInTheDocument();
      expect(within(secondRow).getByRole("progressbar")).toBeInTheDocument();

      // t = 109s: row 2 still has 1s remaining.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(49_000);
      });
      expect(within(secondRow).getByRole("progressbar")).toBeInTheDocument();

      // t = 110s: row 2 expires cleanly and polling stops.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(
        within(secondRow).queryByRole("progressbar"),
      ).not.toBeInTheDocument();
      expect(
        within(secondRow).getByRole("button", {
          name: /^Download /u,
        }),
      ).toBeInTheDocument();

      const readsAfterExpiry = runtime.server.requestsTo(
        "GET",
        localSpeechPath,
      ).length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(runtime.server.requestsTo("GET", localSpeechPath).length).toBe(
        readsAfterExpiry,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("isolates accepted tracking and polling across Computer switches without false unconfirmed errors", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-28T10:00:00Z"));
    try {
      const laptopId = "comp-laptop";
      const second = senseVoice({
        id: "sensevoice-large",
        name: "SenseVoice Large",
      });
      const studioView = speechView(senseVoice(), "2026-11-28T10:00:00Z");
      studioView.models = [senseVoice(), second];
      const { rerenderComputer, runtime, state } = setup(
        senseVoice(),
        studioView,
      );
      state.viewsByComputer[laptopId] = speechView(
        senseVoice(),
        "2026-11-28T10:00:00Z",
        laptopId,
        "Laptop",
      );

      runtime.server.on("POST", localSpeechActionPath, ({ body, params }) => {
        const modelId = (body as { model_id?: string }).model_id;
        if (modelId === "sensevoice-large") {
          return teamHubErrorResponse(504, "LOCAL_SPEECH_ACTION_UNCONFIRMED");
        }
        return acceptedActionResponse(
          (body as { action: string }).action,
          modelId ?? "sensevoice-small",
          params.computerId ?? computerId,
        );
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const studioSmall = speechRow("sensevoice-small");
      const studioLarge = speechRow("sensevoice-large");

      // t = 0: start unconfirmed download on SenseVoice Large (expires at t = 60s).
      fireEvent.click(
        within(studioLarge).getByRole("button", {
          name: /^Download /u,
        }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(within(studioLarge).getByRole("progressbar")).toBeInTheDocument();

      // t = 20s: start accepted download on SenseVoice (expires at t = 80s).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      fireEvent.click(
        within(studioSmall).getByRole("button", {
          name: /^Download /u,
        }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(within(studioSmall).getByRole("progressbar")).toBeInTheDocument();

      // Switch the same mounted section to comp-laptop.
      rerenderComputer(laptopId);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const laptopSmall = speechRow("sensevoice-small");
      expect(
        within(laptopSmall).getByRole("button", {
          name: /^Download /u,
        }),
      ).toBeInTheDocument();
      expect(
        within(laptopSmall).queryByRole("progressbar"),
      ).not.toBeInTheDocument();
      expect(screen.queryByText(/did not confirm/)).not.toBeInTheDocument();

      const laptopReadsBeforeExpiry = runtime.server
        .requestsTo("GET", localSpeechPath)
        .filter((request) => request.url.includes(`/${laptopId}/`)).length;

      // Meanwhile comp-studio actually finishes downloading SenseVoice Large,
      // even though comp-studio is not being polled while viewing comp-laptop.
      state.view = speechView(senseVoice(), "2026-11-28T10:00:50Z");
      state.view.models = [
        senseVoice(),
        senseVoice({
          id: "sensevoice-large",
          name: "SenseVoice Large",
          state: "idle",
        }),
      ];

      // Advance to t = 60s while viewing comp-laptop: comp-studio's unconfirmed
      // entry is evicted without polling comp-laptop or recording a false error
      // from comp-studio's stale unpolled cache.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(40_000);
      });
      expect(screen.queryByText(/did not confirm/)).not.toBeInTheDocument();
      expect(
        within(laptopSmall).getByRole("button", {
          name: /^Download /u,
        }),
      ).toBeInTheDocument();
      expect(
        runtime.server
          .requestsTo("GET", localSpeechPath)
          .filter((request) => request.url.includes(`/${laptopId}/`)).length,
      ).toBe(laptopReadsBeforeExpiry);

      // Switch back to comp-studio within SenseVoice's 60s window.
      rerenderComputer(computerId);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const restoredSmall = speechRow("sensevoice-small");
      const restoredLarge = speechRow("sensevoice-large");
      expect(
        within(restoredSmall).getByRole("progressbar"),
      ).toBeInTheDocument();
      expect(within(restoredLarge).getByText("In use")).toBeInTheDocument();
      expect(screen.queryByText(/did not confirm/)).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores stale out-of-order responses from an earlier action on the same row", async () => {
    const second = senseVoice({
      id: "sensevoice-large",
      name: "SenseVoice Large",
    });
    const third = senseVoice({
      id: "whisper-large-v3-turbo",
      name: "Whisper Large v3 Turbo",
      quality_rating: "high-multilingual",
    });
    const view = speechView(senseVoice(), "2026-11-28T10:00:00Z");
    view.models = [senseVoice(), second, third];
    const { runtime } = setup(senseVoice(), view);

    const downloadPosts = new Map<
      string,
      ReturnType<typeof deferred<Response>>
    >([
      ["sensevoice-small", deferred<Response>()],
      ["sensevoice-large", deferred<Response>()],
      ["whisper-large-v3-turbo", deferred<Response>()],
    ]);
    const cancelPosts = new Map<string, ReturnType<typeof deferred<Response>>>([
      ["sensevoice-small", deferred<Response>()],
      ["sensevoice-large", deferred<Response>()],
      ["whisper-large-v3-turbo", deferred<Response>()],
    ]);
    runtime.server.on("POST", localSpeechActionPath, ({ body }) => {
      const payload = body as { action: string; model_id: string };
      return payload.action === "cancel"
        ? cancelPosts.get(payload.model_id)!.promise
        : downloadPosts.get(payload.model_id)!.promise;
    });

    const firstRow = await findSpeechRow("sensevoice-small");
    const secondRow = speechRow("sensevoice-large");
    const thirdRow = speechRow("whisper-large-v3-turbo");

    // Start download then overlapping cancel on all three rows.
    for (const row of [firstRow, secondRow, thirdRow]) {
      fireEvent.click(within(row).getByRole("button", { name: /^Download /u }));
      expect(within(row).getByRole("progressbar")).toBeInTheDocument();
      fireEvent.click(within(row).getByRole("button", { name: /^Cancel /u }));
      expect(within(row).getByText("Cancelling…")).toBeInTheDocument();
    }

    await waitFor(() =>
      expect(
        runtime.server.requestsTo("POST", localSpeechActionPath),
      ).toHaveLength(6),
    );

    // Resolve every newer cancel POST FIRST.
    const readsBeforeCancel = runtime.server.requestsTo(
      "GET",
      localSpeechPath,
    ).length;
    cancelPosts
      .get("sensevoice-small")!
      .resolve(acceptedActionResponse("cancel", "sensevoice-small"));
    cancelPosts
      .get("sensevoice-large")!
      .resolve(acceptedActionResponse("cancel", "sensevoice-large"));
    cancelPosts
      .get("whisper-large-v3-turbo")!
      .resolve(acceptedActionResponse("cancel", "whisper-large-v3-turbo"));
    await waitFor(() =>
      expect(
        runtime.server.requestsTo("GET", localSpeechPath).length,
      ).toBeGreaterThanOrEqual(readsBeforeCancel + 1),
    );

    // Now resolve the stale earlier download POSTs SECOND across all three
    // outcomes: 202 accepted, 504 unconfirmed, and 500 failure.
    const readsBeforeStaleDownload = runtime.server.requestsTo(
      "GET",
      localSpeechPath,
    ).length;
    downloadPosts
      .get("sensevoice-small")!
      .resolve(acceptedActionResponse("download", "sensevoice-small"));
    downloadPosts
      .get("sensevoice-large")!
      .resolve(teamHubErrorResponse(504, "LOCAL_SPEECH_ACTION_UNCONFIRMED"));
    downloadPosts
      .get("whisper-large-v3-turbo")!
      .resolve(teamHubErrorResponse(500, "LOCAL_SPEECH_ACTION_FAILED"));
    await waitFor(() =>
      expect(
        runtime.server.requestsTo("GET", localSpeechPath).length,
      ).toBeGreaterThanOrEqual(readsBeforeStaleDownload + 1),
    );

    // None of the rows snap back to Downloading, and no error banner appears.
    for (const row of [firstRow, secondRow, thirdRow]) {
      expect(within(row).getByText("Cancelling…")).toBeInTheDocument();
      expect(within(row).queryByRole("progressbar")).not.toBeInTheDocument();
    }
    expect(
      screen.queryByText(/could not complete|did not confirm/i),
    ).not.toBeInTheDocument();
  });

  it("still clears active voice settings when another action and Computer switch happen during delete", async () => {
    const laptopId = "comp-laptop";
    const second = senseVoice({
      id: "sensevoice-large",
      name: "SenseVoice Large",
      state: "absent",
    });
    const activeSmall = senseVoice({ active: true, state: "idle" });
    const studioView = speechView(activeSmall, "2026-11-28T10:00:00Z");
    studioView.models = [activeSmall, second];
    const { rerenderComputer, runtime, settingsUpdates, state } = setup(
      activeSmall,
      studioView,
      undefined,
      {
        local_computer_id: computerId,
        local_model_id: "sensevoice-small",
      },
    );
    state.viewsByComputer[laptopId] = speechView(
      senseVoice(),
      "2026-11-28T10:00:00Z",
      laptopId,
      "Laptop",
    );

    const removePost = deferred<Response>();
    runtime.server.on("POST", localSpeechActionPath, ({ body, params }) => {
      const payload = body as { action: string; model_id: string };
      if (payload.action === "remove") return removePost.promise;
      return acceptedActionResponse(
        payload.action,
        payload.model_id,
        params.computerId ?? computerId,
      );
    });

    const firstRow = await findSpeechRow("sensevoice-small");
    fireEvent.click(
      within(firstRow).getByRole("button", {
        name: /^Delete /u,
      }),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    await waitFor(() =>
      expect(
        runtime.server.requestsTo("POST", localSpeechActionPath),
      ).toHaveLength(1),
    );

    // While remove is in flight, fire another actionMutation on row 2 AND
    // switch to another Computer (which changes the mutationKey).
    const secondRow = speechRow("sensevoice-large");
    fireEvent.click(
      within(secondRow).getByRole("button", {
        name: /^Download /u,
      }),
    );
    await waitFor(() =>
      expect(
        runtime.server.requestsTo("POST", localSpeechActionPath),
      ).toHaveLength(2),
    );

    rerenderComputer(laptopId);
    expect(
      await screen.findByRole("button", { name: /^Download /u }),
    ).toBeInTheDocument();

    removePost.resolve(acceptedActionResponse("remove", "sensevoice-small"));
    await waitFor(() =>
      expect(settingsUpdates).toEqual([{ local_model_id: "" }]),
    );
  });

  it("dismisses an open Delete confirmation modal when switching Computers and downloads custom-licensed models directly", async () => {
    const laptopId = "comp-laptop";
    const licensedModel = senseVoice({
      commercial_notice: "Custom non-commercial terms apply.",
      id: "custom-asr",
      license: "FunASR-MODEL-LICENSE-1.1",
      name: "Custom ASR (INT8)",
      state: "absent",
    });
    const studioView = speechView(
      senseVoice({ state: "idle" }),
      "2026-11-28T10:00:00Z",
    );
    studioView.models = [senseVoice({ state: "idle" }), licensedModel];
    const { rerenderComputer, state } = setup(
      senseVoice({ state: "idle" }),
      studioView,
    );
    state.viewsByComputer[laptopId] = speechView(
      senseVoice({ state: "idle" }),
      "2026-11-28T10:00:00Z",
      laptopId,
      "Laptop",
    );

    // Open Delete dialog on comp-studio, switch to comp-laptop, and switch back:
    // the dialog is dismissed and must not reopen on return.
    const row = await findSpeechRow("sensevoice-small");
    fireEvent.click(
      within(row).getByRole("button", {
        name: /^Delete /u,
      }),
    );
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "Delete speech-to-text model?",
    );

    rerenderComputer(laptopId);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    rerenderComputer(computerId);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Clicking Download on a custom-licensed model starts immediately with no license dialog.
    const licensedRow = speechRow("custom-asr");
    fireEvent.click(
      within(licensedRow).getByRole("button", { name: /^Download /u }),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(within(licensedRow).getByRole("progressbar")).toBeInTheDocument();
  });

  it.each(["TOOL_NOT_INSTALLED", undefined, "FUTURE_REASON"] as const)(
    "links the setup message to Models on this Computer for %s",
    async (code) => {
      setup(senseVoice(), {
        ...speechView(senseVoice(), "2026-11-28T10:00:00Z"),
        available: false,
        reason: code
          ? { code: code as "TOOL_NOT_INSTALLED", detail: "Missing" }
          : undefined,
      });
      expect(
        await screen.findByRole("link", { name: "Settings → Models" }),
      ).toHaveAttribute(
        "href",
        `/t/${tenantId}/settings/models?computer=${computerId}&tab=local`,
      );
    },
  );

  it("tracks each Computer's Refresh loading indicator independently across switches", async () => {
    const laptopId = "comp-laptop";
    // Refresh is offered while a Computer reports local speech unavailable.
    const { rerenderComputer, runtime, state } = setup(senseVoice(), {
      ...speechView(senseVoice(), "2026-11-28T10:00:00Z"),
      available: false,
    });
    state.viewsByComputer[laptopId] = {
      ...speechView(senseVoice(), "2026-11-28T10:00:00Z", laptopId, "Laptop"),
      available: false,
    };

    const studioRefresh = deferred<Response>();
    const laptopRefresh = deferred<Response>();
    runtime.server.on("POST", localSpeechPath, ({ params }) =>
      params.computerId === laptopId
        ? laptopRefresh.promise
        : studioRefresh.promise,
    );

    const studioRefreshButton = await screen.findByRole("button", {
      name: "Refresh",
    });
    fireEvent.click(studioRefreshButton);
    expect(studioRefreshButton).toHaveAttribute("aria-busy", "true");
    expect(studioRefreshButton).toBeDisabled();

    // Switch to comp-laptop: its Refresh button starts idle and runs independently.
    rerenderComputer(laptopId);
    const laptopRefreshButton = await screen.findByRole("button", {
      name: "Refresh",
    });
    expect(laptopRefreshButton).not.toHaveAttribute("aria-busy");
    expect(laptopRefreshButton).toBeEnabled();

    fireEvent.click(laptopRefreshButton);
    expect(laptopRefreshButton).toHaveAttribute("aria-busy", "true");
    expect(laptopRefreshButton).toBeDisabled();

    laptopRefresh.resolve(
      Response.json({
        computer_id: laptopId,
        observed_at: "2026-11-28T10:00:05Z",
      }),
    );
    await waitFor(() => expect(laptopRefreshButton).toBeEnabled());
    expect(laptopRefreshButton).not.toHaveAttribute("aria-busy");

    // Switch back to comp-studio: its Refresh button is still loading until its
    // own refresh settles.
    rerenderComputer(computerId);
    const restoredStudioRefreshButton = screen.getByRole("button", {
      name: "Refresh",
    });
    expect(restoredStudioRefreshButton).toHaveAttribute("aria-busy", "true");
    expect(restoredStudioRefreshButton).toBeDisabled();

    studioRefresh.resolve(
      Response.json({
        computer_id: computerId,
        observed_at: "2026-11-28T10:00:06Z",
      }),
    );
    await waitFor(() => expect(restoredStudioRefreshButton).toBeEnabled());
    expect(restoredStudioRefreshButton).not.toHaveAttribute("aria-busy");
  });

  it("routes in-flight mutation errors and invalidations to the originating Computer", async () => {
    const laptopId = "comp-laptop";
    const { queryClient, rerenderComputer, runtime, state } = setup();
    state.viewsByComputer[laptopId] = speechView(
      senseVoice(),
      "2026-11-28T10:00:00Z",
      laptopId,
      "Laptop",
    );

    const studioPost = deferred<Response>();
    runtime.server.on("POST", localSpeechActionPath, () => studioPost.promise);

    const studioRow = await findSpeechRow("sensevoice-small");
    fireEvent.click(
      within(studioRow).getByRole("button", {
        name: /^Download /u,
      }),
    );
    expect(within(studioRow).getByRole("progressbar")).toBeInTheDocument();
    await waitFor(() =>
      expect(
        runtime.server.requestsTo("POST", localSpeechActionPath),
      ).toHaveLength(1),
    );

    // Switch Computers while the studio POST is still in flight.
    rerenderComputer(laptopId);
    const laptopRow = await findSpeechRow("sensevoice-small");
    expect(
      await within(laptopRow).findByRole("button", {
        name: /^Download /u,
      }),
    ).toBeInTheDocument();
    expect(
      within(laptopRow).queryByRole("progressbar"),
    ).not.toBeInTheDocument();

    const laptopReadsBeforeSettle = runtime.server
      .requestsTo("GET", localSpeechPath)
      .filter((request) => request.url.includes(`/${laptopId}/`)).length;

    studioPost.resolve(
      teamHubErrorResponse(409, "LOCAL_SPEECH_DISK_INSUFFICIENT"),
    );
    await waitFor(() =>
      expect(
        queryClient.getQueryState(localSpeechQueryKey(tenantId, computerId))
          ?.isInvalidated,
      ).toBe(true),
    );

    // The error and invalidation belong to comp-studio, not comp-laptop.
    expect(
      screen.queryByText(
        "Not enough free disk space on this Computer to download this model.",
      ),
    ).not.toBeInTheDocument();
    expect(
      runtime.server
        .requestsTo("GET", localSpeechPath)
        .filter((request) => request.url.includes(`/${laptopId}/`)).length,
    ).toBe(laptopReadsBeforeSettle);

    // Switching back to comp-studio shows its scoped error and cleared row.
    rerenderComputer(computerId);
    expect(
      await screen.findByText(
        "Not enough free disk space on this Computer to download this model.",
      ),
    ).toBeInTheDocument();
    const restoredStudioRow = speechRow("sensevoice-small");
    expect(
      within(restoredStudioRow).getByRole("button", {
        name: /^Download /u,
      }),
    ).toBeInTheDocument();
  });

  it("follows an accepted download to the usable local fallback without a realtime hint", async () => {
    const { runtime, state } = setup();
    const row = await requestDownload(runtime);
    expect(within(row).getByRole("progressbar")).toBeInTheDocument();
    expect(
      within(row).getByRole("button", {
        name: /^Cancel /u,
      }),
    ).toBeEnabled();

    // The download finished before any poll saw it as downloading.
    state.view = speechView(
      senseVoice({ state: "idle" }),
      "2026-11-28T10:00:12Z",
    );
    expect(await within(row).findByText("In use")).toBeInTheDocument();
  });

  it("keeps an accepted download pending while newer snapshots still report the model absent", async () => {
    const { runtime, state } = setup();
    const row = await requestDownload(runtime);
    expect(within(row).getByRole("progressbar")).toBeInTheDocument();

    // The Computer reports again before its download job has started.
    state.view = speechView(senseVoice(), "2026-11-28T10:00:05Z");
    await waitFor(() =>
      expect(
        runtime.server.requestsTo("GET", localSpeechPath).length,
      ).toBeGreaterThanOrEqual(3),
    );
    expect(within(row).getByRole("progressbar")).toBeInTheDocument();
    expect(within(row).queryByText("Not downloaded")).not.toBeInTheDocument();

    // The job then fails before writing a byte: the wait ends on the failure.
    state.view = speechView(
      senseVoice({
        error: { code: "DOWNLOAD_FAILED", message: "network unreachable" },
        state: "failed",
      }),
      "2026-11-28T10:00:09Z",
    );
    expect(await within(row).findByText("Failed")).toBeInTheDocument();
    expect(within(row).getByRole("alert")).toHaveTextContent(
      "network unreachable",
    );
  });

  it("keeps a download the Computer did not confirm in time pending until it reports the download", async () => {
    const { runtime, state } = setup(undefined, undefined, {
      code: "LOCAL_SPEECH_ACTION_UNCONFIRMED",
      status: 504,
    });
    const row = await requestDownload(runtime);
    expect(within(row).getByRole("progressbar")).toBeInTheDocument();
    expect(screen.queryByText(/did not confirm/)).not.toBeInTheDocument();

    // The kit started late and now reports its download.
    state.view = speechView(
      senseVoice({
        download: {
          bytes_per_second: 98_304,
          done_bytes: 60_000_000,
          source: "huggingface",
          step: "download",
          total_bytes: 237_431_441,
        },
        state: "downloading",
      }),
      "2026-11-28T10:00:40Z",
    );
    await waitFor(() =>
      expect(within(row).getByRole("progressbar")).toHaveAttribute(
        "aria-valuenow",
        "25",
      ),
    );
    const radio = within(row).getByRole("radio");
    expect(radio).toHaveTextContent(/Downloading · 25%/);
    expect(radio).not.toHaveTextContent(/Hugging Face/i);
    expect(radio).not.toHaveTextContent(/KB\/s|MB\/s|left/);
    expect(screen.queryByText(/did not confirm/)).not.toBeInTheDocument();

    // A later report with lower byte count does not move the bar or percent backwards.
    state.view = speechView(
      senseVoice({
        download: {
          bytes_per_second: 0,
          done_bytes: 1_048_576,
          step: "download",
          total_bytes: 237_431_441,
        },
        state: "downloading",
      }),
      "2026-11-28T10:00:45Z",
    );
    await waitFor(() =>
      expect(within(row).getByRole("progressbar")).toHaveAttribute(
        "aria-valuenow",
        "25",
      ),
    );
    expect(within(row).getByRole("radio")).toHaveTextContent(
      /Downloading · 25%/,
    );
  });

  it("shows only Downloading and percent while downloading without source or speed text", async () => {
    setup(
      senseVoice({
        download: {
          bytes_per_second: 0,
          done_bytes: 0,
          source: "huggingface",
          step: "download",
          total_bytes: 237_431_441,
        },
        state: "downloading",
      }),
    );
    const row = await findSpeechRow("sensevoice-small");
    expect(within(row).getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "0",
    );
    const radio = within(row).getByRole("radio");
    expect(radio).toHaveTextContent(/Downloading · 0%/);
    expect(radio).not.toHaveTextContent(/Hugging Face/i);
    expect(radio).not.toHaveTextContent(/slow network/i);
    expect(radio).not.toHaveTextContent(/KB\/s|MB\/s|left/);
  });

  it("keeps Downloading · 100% and verify progress bar when the kit restarts its byte count to hash a file", async () => {
    const { state } = setup(
      senseVoice({
        download: {
          bytes_per_second: 0,
          done_bytes: 237_431_441,
          source: "huggingface",
          step: "verify",
          total_bytes: 237_431_441,
        },
        state: "downloading",
      }),
    );
    const row = await findSpeechRow("sensevoice-small");
    const radio = within(row).getByRole("radio");
    expect(radio).toHaveTextContent(/Downloading · 100%/);
    expect(radio).not.toHaveTextContent(/checking file/i);
    expect(radio).not.toHaveTextContent(/Hugging Face/i);
    expect(within(row).getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "100",
    );

    state.view = speechView(
      senseVoice({
        download: {
          bytes_per_second: 0,
          done_bytes: 8_388_608,
          step: "download",
          total_bytes: 237_431_441,
        },
        state: "downloading",
      }),
      "2026-11-28T10:00:03Z",
    );
    await waitFor(() =>
      expect(
        within(row).getByRole("progressbar").firstElementChild,
      ).toHaveAttribute("data-download-step", "verify"),
    );
    expect(within(row).getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "100",
    );
    expect(within(row).getByRole("radio")).toHaveTextContent(
      /Downloading · 100%/,
    );
    expect(within(row).queryByText(/4%/)).not.toBeInTheDocument();
  });

  it("holds intermediate multi-file verify at cumulative percent without jumping to 100% or rolling back", async () => {
    const MB = 1024 * 1024;
    const total = 941 * MB;
    const { state } = setup(
      senseVoice({
        download: {
          bytes_per_second: 15 * MB,
          done_bytes: 42 * MB,
          source: "modelscope",
          step: "download",
          total_bytes: total,
        },
        state: "downloading",
      }),
    );
    const row = await findSpeechRow("sensevoice-small");
    expect(within(row).getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "4",
    );

    // Legacy 8 MiB verify drop with default huggingface source must hold 4% in verify step.
    state.view = speechView(
      senseVoice({
        download: {
          bytes_per_second: 0,
          done_bytes: 8 * MB,
          source: "huggingface",
          step: "verify",
          total_bytes: total,
        },
        state: "downloading",
      }),
      "2026-11-28T10:00:03Z",
    );
    await waitFor(() =>
      expect(row.querySelector('[data-download-step="verify"]')).not.toBeNull(),
    );
    expect(within(row).getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "4",
    );

    // Next file advances to 216 MB (23%) cleanly without snapping back from 100%.
    state.view = speechView(
      senseVoice({
        download: {
          bytes_per_second: 18 * MB,
          done_bytes: 216 * MB,
          source: "modelscope",
          step: "download",
          total_bytes: total,
        },
        state: "downloading",
      }),
      "2026-11-28T10:00:05Z",
    );
    await waitFor(() =>
      expect(within(row).getByRole("progressbar")).toHaveAttribute(
        "aria-valuenow",
        "23",
      ),
    );
    expect(within(row).getByRole("radio")).toHaveTextContent(
      /Downloading · 23%/,
    );
  });

  it("shows a runtime that cannot load the selected model as an error with next steps", async () => {
    const detail =
      "sensevoice-small worker crashed 2 times in a row with exit status 3221225477";
    const whisper = senseVoice({
      id: "whisper-large-v3-turbo",
      name: "Whisper Large v3 Turbo",
      quality_rating: "high-multilingual",
      state: "idle",
    });
    const failing = senseVoice({
      error: { code: "RUNTIME_ERROR", message: detail },
      state: "idle",
    });
    const { runtime } = setup(failing, {
      ...speechView(failing, "2026-11-28T10:00:00Z"),
      config: {
        keep_loaded_seconds: 900,
        language: "auto",
        model_id: "sensevoice-small",
        use_gpu: true,
      },
      models: [failing, whisper],
      runtime: {
        active_sessions: 0,
        effective_device: "cpu",
        keep_loaded_seconds: 900,
        ram_used_bytes: 0,
        requested_device: "gpu",
        running: true,
        state: "error",
        vram_used_bytes: 0,
      },
    });

    const alert = await screen.findByText("The Tiny model failed to load");
    const card = alert.closest("[data-speech-runtime-error]") as HTMLElement;
    // The engine's own output is folded under Technical details.
    const details = within(card)
      .getByText("Technical details")
      .closest("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details).toHaveTextContent(detail);
    expect(screen.getByText("Runtime error")).toBeInTheDocument();

    const row = speechRow("sensevoice-small");
    expect(within(row).getByText("Failed to load")).toBeInTheDocument();
    expect(within(row).queryByText("In use")).not.toBeInTheDocument();

    expect(
      within(card).getByRole("button", {
        name: "Use Accurate instead",
      }),
    ).toBeEnabled();
    fireEvent.click(within(card).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(
        runtime.server.requestsTo("POST", localSpeechActionPath),
      ).toHaveLength(1),
    );
    expect(
      await runtime.server.requestsTo("POST", localSpeechActionPath)[0]!.json(),
    ).toMatchObject({ action: "load", model_id: "sensevoice-small" });
  });

  it("keeps a removed model deleting until the Computer reports it gone, even within the same observed second", async () => {
    const { runtime, state } = setup(senseVoice({ state: "idle" }));
    const row = await findSpeechRow("sensevoice-small");
    fireEvent.click(
      within(row).getByRole("button", {
        name: /^Delete /u,
      }),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    await waitFor(() =>
      expect(
        runtime.server.requestsTo("GET", localSpeechPath).length,
      ).toBeGreaterThanOrEqual(2),
    );
    expect(within(row).getByText("Deleting…")).toBeInTheDocument();

    // The Computer's report keeps the request's observed_at (whole seconds);
    // the model's state change still ends the wait.
    state.view = speechView(senseVoice(), "2026-11-28T10:00:00Z");
    expect(
      await within(row).findByRole("button", { name: /^Download /u }),
    ).toBeInTheDocument();
  });

  it("offers Qwen3-ASR 0.6B by its capability, languages, and size, without its name", async () => {
    const qwen3Asr: TeamHubLocalSpeechModel = {
      active: false,
      commercial_notice: null,
      disk_size_bytes: 987_015_347,
      engine: "sherpa-onnx",
      gpu_supported: false,
      id: "qwen3-asr-0.6b",
      language_count: 30,
      languages: ["auto"],
      license: "Apache-2.0",
      license_url: "https://github.com/QwenLM/Qwen3-ASR/blob/main/LICENSE",
      name: "Qwen3-ASR 0.6B (INT8)",
      quality_rating: "high-multilingual",
      ram_estimate_bytes: 2_147_483_648,
      state: "absent",
      vram_estimate_bytes: 0,
    };
    setup(qwen3Asr);

    const row = await findSpeechRow("qwen3-asr-0.6b");
    expect(
      within(row).getByRole("radio", { name: "Accurate" }),
    ).toHaveAttribute("aria-checked", "false");
    expect(within(row).getByText("30 languages · 941 MB")).toBeInTheDocument();
    expect(within(row).queryByText(/Qwen/u)).not.toBeInTheDocument();
    expect(within(row).queryByRole("link")).not.toBeInTheDocument();
    expect(
      within(row).getByRole("button", { name: "Download Accurate" }),
    ).toBeEnabled();
    // Nothing is on the Computer yet, so there is no delete button or details drawer.
    expect(
      within(row).queryByRole("button", { name: /^Delete /u }),
    ).not.toBeInTheDocument();
    expect(
      within(row).queryByRole("button", { name: /details$/u }),
    ).not.toBeInTheDocument();
  });

  it("does not clear active voice settings when deleting a model on a different Computer", async () => {
    const { runtime, settingsUpdates } = setup(
      senseVoice({ active: true, state: "idle" }),
      undefined,
      undefined,
      {
        local_computer_id: "comp-other",
        local_model_id: "sensevoice-small",
      },
    );

    const row = await findSpeechRow("sensevoice-small");
    fireEvent.click(
      within(row).getByRole("button", {
        name: /^Delete /u,
      }),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );

    await waitFor(() =>
      expect(
        runtime.server.requestsTo("POST", localSpeechActionPath),
      ).toHaveLength(1),
    );
    expect(settingsUpdates).toEqual([]);
  });

  it("shows loading inside the model option without rendering a duplicate top loading pill", async () => {
    const loadingModel = senseVoice({ active: true, state: "loading" });
    const view = speechView(loadingModel, "2026-11-28T10:00:00Z");
    view.runtime = {
      ...view.runtime!,
      active_model: loadingModel.id,
      running: true,
      state: "loading",
    };
    setup(loadingModel, view);

    const row = await findSpeechRow("sensevoice-small");
    expect(within(row).getByText("Loading…")).toBeInTheDocument();
    expect(screen.getAllByText("Loading…")).toHaveLength(1);
  });
});
