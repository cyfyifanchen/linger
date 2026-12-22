import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runStatusView } from "@/features/teamhub/run-status";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
  type TestRouteRequest,
} from "@/test/teamhub-test-server";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventPage,
} from "@/features/teamhub/teamhub-types";

import { roomRuntimePresentationEventsQueryKey } from "../room-queries";
import { createRuntimePresentationEventsSync } from "./runtime-presentation-events-sync";
import { useRoomRuntimePresentations } from "./use-room-runtime-presentations";

const sharedConsumerRunStatuses = [testRunStatus(1)];

describe("Room Runtime presentations", () => {
  it("replays the marked completed Run after reload without reading ordinary completed history", async () => {
    const runtime = createTestTeamHubRuntime();
    const page: TeamHubRuntimePresentationEventPage = {
      has_more: false,
      published_through_ordinal: "2",
      items: [
        {
          event_ordinal: "1",
          segment_id: "segment-1",
          event: {
            type: "activity.started",
            kind: "image",
            activity_id: "omitted-1",
            title: "Image omitted",
            content: [
              {
                format: "json",
                content: JSON.stringify({
                  code: "image_input_omitted",
                  reason: "text_only",
                }),
              },
            ],
          },
        },
        {
          event_ordinal: "2",
          segment_id: "segment-1",
          event: {
            type: "activity.finished",
            activity_id: "omitted-1",
            outcome: "succeeded",
          },
        },
      ],
    };
    const read = vi.fn<TestRouteHandler>(() => page);
    runtime.server.on("GET", EVENTS_PATH, read);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
    const completed = {
      ...testRunStatus(2),
      status: "completed" as const,
      event_ordinal: 2,
    };
    const runs = [
      runStatusView({ ...completed, run_id: "ordinary" }),
      runStatusView({ ...completed, may_have_image_notice: true }),
    ];
    const { result, unmount } = renderHook(
      () =>
        useRoomRuntimePresentations({
          activeRunStatuses: [],
          runStatuses: runs,
          roomId: "room-1",
          tenantId: "tenant-1",
        }),
      { wrapper },
    );
    await waitFor(() =>
      expect(result.current.eventsByRunStatusId[completed.run_id]).toEqual(
        page.items,
      ),
    );
    expect(result.current.eventsByRunStatusId.ordinary).toBeUndefined();
    expect(read).toHaveBeenCalledOnce();
    unmount();
    queryClient.clear();
  });

  it("loads failed history after refresh without an active Run Status or cached events", async () => {
    const runtime = createTestTeamHubRuntime();
    const page: TeamHubRuntimePresentationEventPage = {
      has_more: false,
      published_through_ordinal: "1",
      items: [
        {
          event_ordinal: "1",
          segment_id: "segment-1",
          event: {
            type: "status.changed",
            status: "stopped",
            outcome: "failed",
            failure: {
              code: "session_not_found",
              runtime_type: "codex",
              runtime_version: "0.153.4",
            },
          },
        },
      ],
    };
    const listRoomRuntimePresentationEvents = vi.fn<TestRouteHandler>(
      () => page,
    );
    runtime.server.on("GET", EVENTS_PATH, listRoomRuntimePresentationEvents);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
    const { result, unmount } = renderHook(
      () =>
        useRoomRuntimePresentations({
          activeRunStatuses: [],
          runStatuses: [{ ...testRunStatus(2), status: "aborted" }],
          roomId: "room-1",
          tenantId: "tenant-1",
        }),
      { wrapper },
    );
    await waitFor(() =>
      expect(result.current.eventsByRunStatusId["run-status-1"]).toEqual(
        page.items,
      ),
    );
    unmount();
    queryClient.clear();
  });

  it("catches up an eager Run outside the visible set after joining an older query", async () => {
    const runtime = createTestTeamHubRuntime();
    const first = deferred<TeamHubRuntimePresentationEventPage>();
    const client = new QueryClient();
    const key = roomRuntimePresentationEventsQueryKey(
      "tenant-1",
      "room-1",
      "run-status-1",
    );
    const older = client.fetchQuery({
      queryKey: key,
      queryFn: () => first.promise,
    });
    const read = vi.fn<TestRouteHandler>(({ query }) => {
      expect(query.get("after")).toBe("1");
      return eventPage(["2"], "2");
    });
    runtime.server.on("GET", EVENTS_PATH, read);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
    const { unmount } = renderHook(
      () =>
        useRoomRuntimePresentations({
          roomId: "room-1",
          tenantId: "tenant-1",
          activeRunStatuses: [testRunStatus(2)],
          runStatuses: [],
        }),
      { wrapper },
    );
    await act(async () => {
      first.resolve(eventPage(["1"], "1"));
      await older;
    });
    await waitFor(() =>
      expect(client.getQueryData(key)).toMatchObject({
        published_through_ordinal: "2",
      }),
    );
    expect(read).toHaveBeenCalledOnce();
    unmount();
  });

  it("appends from the last published ordinal while a newer revision loads", async () => {
    const nextRevision = deferred<TeamHubRuntimePresentationEventPage>();
    const runtime = createTestTeamHubRuntime();
    const listRoomRuntimePresentationEvents = vi
      .fn<TestRouteHandler>()
      .mockReturnValueOnce(eventPage(["1"], "1"))
      .mockReturnValueOnce(nextRevision.promise);
    runtime.server.on("GET", EVENTS_PATH, listRoomRuntimePresentationEvents);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
    const { result, rerender } = renderHook(
      ({ revision }) =>
        useRoomRuntimePresentations({
          runStatuses: [testRunStatus(revision)],
          roomId: "room-1",
          tenantId: "tenant-1",
        }),
      { initialProps: { revision: 1 }, wrapper },
    );

    await waitFor(() =>
      expect(result.current.eventsByRunStatusId["run-status-1"]).toHaveLength(
        1,
      ),
    );
    expect(result.current.progressVersion).toBe("run-status-1:1");

    rerender({ revision: 2 });

    await waitFor(() =>
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(2),
    );
    expect(eventRead(listRoomRuntimePresentationEvents.mock.calls[1]!)).toEqual(
      ["room-1", "run-status-1", "1", 200],
    );
    expect(result.current.eventsByRunStatusId["run-status-1"]).toHaveLength(1);
    expect(result.current.progressVersion).toBe("run-status-1:1");

    await act(async () => {
      nextRevision.resolve(eventPage(["2"], "2"));
      await nextRevision.promise;
    });
    await waitFor(() =>
      expect(result.current.eventsByRunStatusId["run-status-1"]).toHaveLength(
        2,
      ),
    );
    expect(result.current.progressVersion).toBe("run-status-1:2");
  });

  it("coalesces fast wake revisions into one follow-up request", async () => {
    vi.useFakeTimers();
    try {
      const runtime = createTestTeamHubRuntime();
      const listRoomRuntimePresentationEvents = vi.fn<TestRouteHandler>(
        ({ query }) =>
          query.get("after") === "0"
            ? eventPage(["1"], "1")
            : eventPage(["2", "3"], "3"),
      );
      runtime.server.on("GET", EVENTS_PATH, listRoomRuntimePresentationEvents);
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            {children}
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );
      const { result, rerender } = renderHook(
        ({ revision }) =>
          useRoomRuntimePresentations({
            runStatuses: [testRunStatus(revision)],
            roomId: "room-1",
            tenantId: "tenant-1",
          }),
        { initialProps: { revision: 1 }, wrapper },
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.progressVersion).toBe("run-status-1:1");

      rerender({ revision: 2 });
      rerender({ revision: 3 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
        // TanStack Query batches observer updates via setTimeout(..., 0), which
        // fake timers schedule at now + 1ms when queued during a timer tick.
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(result.current.progressVersion).toBe("run-status-1:3");
      expect(listRoomRuntimePresentationEvents.mock.calls).toHaveLength(2);
      expect(
        eventRead(listRoomRuntimePresentationEvents.mock.calls[1]!),
      ).toEqual(["room-1", "run-status-1", "1", 200]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps one request in flight while wake revisions advance", async () => {
    vi.useFakeTimers();
    try {
      const firstRevision = deferred<TeamHubRuntimePresentationEventPage>();
      const runtime = createTestTeamHubRuntime();
      const listRoomRuntimePresentationEvents = vi
        .fn<TestRouteHandler>()
        .mockReturnValueOnce(firstRevision.promise)
        .mockReturnValueOnce(eventPage(["2", "3"], "3"));
      runtime.server.on("GET", EVENTS_PATH, listRoomRuntimePresentationEvents);
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            {children}
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );
      const { result, rerender } = renderHook(
        ({ revision }) =>
          useRoomRuntimePresentations({
            runStatuses: [testRunStatus(revision)],
            roomId: "room-1",
            tenantId: "tenant-1",
          }),
        { initialProps: { revision: 1 }, wrapper },
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(1);
      rerender({ revision: 2 });
      rerender({ revision: 3 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(1);

      await act(async () => {
        firstRevision.resolve(eventPage(["1"], "1"));
        await firstRevision.promise;
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(result.current.progressVersion).toBe("run-status-1:3");
      expect(listRoomRuntimePresentationEvents.mock.calls).toHaveLength(2);
      expect(
        eventRead(listRoomRuntimePresentationEvents.mock.calls[1]!),
      ).toEqual(["room-1", "run-status-1", "1", 200]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([0, 1])(
    "continues syncing after Strict Mode replays effect setup (initial revision %i)",
    async (initialRevision) => {
      const runtime = createTestTeamHubRuntime();
      const listRoomRuntimePresentationEvents = vi.fn<TestRouteHandler>(
        ({ query }) =>
          query.get("after") === "0"
            ? eventPage(["1"], "1")
            : eventPage(["2"], "2"),
      );
      runtime.server.on("GET", EVENTS_PATH, listRoomRuntimePresentationEvents);
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            {children}
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );
      const { result, rerender } = renderHook(
        ({ revision }) =>
          useRoomRuntimePresentations({
            runStatuses: revision ? [testRunStatus(revision)] : [],
            roomId: "room-1",
            tenantId: "tenant-1",
          }),
        {
          initialProps: { revision: initialRevision },
          wrapper,
          reactStrictMode: true,
        },
      );

      rerender({ revision: 1 });
      await waitFor(() =>
        expect(result.current.progressVersion).toBe("run-status-1:1"),
      );
      rerender({ revision: 2 });
      await waitFor(() =>
        expect(result.current.progressVersion).toBe("run-status-1:2"),
      );
    },
  );

  it("does not resync for an unrelated rerender", async () => {
    const runtime = createTestTeamHubRuntime();
    const listRoomRuntimePresentationEvents = vi
      .fn<TestRouteHandler>()
      .mockReturnValue(eventPage(["1"], "1"));
    runtime.server.on("GET", EVENTS_PATH, listRoomRuntimePresentationEvents);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
    const runStatus = testRunStatus(1);
    const { result, rerender } = renderHook(
      ({ noise }) => {
        void noise;
        return useRoomRuntimePresentations({
          runStatuses: [runStatus],
          roomId: "room-1",
          tenantId: "tenant-1",
        });
      },
      { initialProps: { noise: 0 }, wrapper },
    );

    await waitFor(() =>
      expect(result.current.progressVersion).toBe("run-status-1:1"),
    );
    rerender({ noise: 1 });
    await act(
      async () => await new Promise((resolve) => setTimeout(resolve, 150)),
    );

    expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(1);
  });

  it("limits initial synchronization to four concurrent Run Statuses", async () => {
    const runtime = createTestTeamHubRuntime();
    const pendingByRunStatusId = new Map(
      Array.from({ length: 5 }, (_, index) => [
        `run-status-${index + 1}`,
        deferred<TeamHubRuntimePresentationEventPage>(),
      ]),
    );
    const listRoomRuntimePresentationEvents = vi.fn<TestRouteHandler>(
      ({ params }) => pendingByRunStatusId.get(params.runId!)!.promise,
    );
    runtime.server.on("GET", EVENTS_PATH, listRoomRuntimePresentationEvents);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
    const { unmount } = renderHook(
      () =>
        useRoomRuntimePresentations({
          runStatuses: Array.from({ length: 5 }, (_, index) =>
            testRunStatus(1, "room-1", `run-status-${index + 1}`),
          ),
          roomId: "room-1",
          tenantId: "tenant-1",
        }),
      { wrapper },
    );

    await waitFor(() =>
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(4),
    );
    expect(
      listRoomRuntimePresentationEvents.mock.calls.map(
        ([request]) => request.params.runId,
      ),
    ).toEqual(["run-status-1", "run-status-2", "run-status-3", "run-status-4"]);

    await act(async () => {
      pendingByRunStatusId.get("run-status-1")!.resolve(eventPage(["1"], "1"));
      await pendingByRunStatusId.get("run-status-1")!.promise;
    });
    await waitFor(() =>
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(5),
    );
    expect(
      listRoomRuntimePresentationEvents.mock.calls[4]?.[0].params.runId,
    ).toBe("run-status-5");

    await act(async () => {
      for (const [runStatusId, pending] of pendingByRunStatusId) {
        if (runStatusId !== "run-status-1")
          pending.resolve(eventPage(["1"], "1"));
      }
      await Promise.all(
        [...pendingByRunStatusId.values()].map((pending) => pending.promise),
      );
    });
    unmount();
  });

  it("shares the four Run Status limit across mounted consumers", async () => {
    const runtime = createTestTeamHubRuntime();
    const pendingByRunStatusId = new Map(
      Array.from({ length: 6 }, (_, index) => [
        `run-status-${index + 1}`,
        deferred<TeamHubRuntimePresentationEventPage>(),
      ]),
    );
    const listRoomRuntimePresentationEvents = vi.fn<TestRouteHandler>(
      ({ params }) => pendingByRunStatusId.get(params.runId!)!.promise,
    );
    runtime.server.on("GET", EVENTS_PATH, listRoomRuntimePresentationEvents);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
    const { unmount } = renderHook(
      () => {
        useRoomRuntimePresentations({
          runStatuses: [1, 2, 3].map((index) =>
            testRunStatus(1, "room-1", `run-status-${index}`),
          ),
          roomId: "room-1",
          tenantId: "tenant-1",
        });
        useRoomRuntimePresentations({
          runStatuses: [4, 5, 6].map((index) =>
            testRunStatus(1, "room-2", `run-status-${index}`),
          ),
          roomId: "room-2",
          tenantId: "tenant-1",
        });
      },
      { wrapper },
    );

    await waitFor(() =>
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(4),
    );
    expect(
      new Set(
        listRoomRuntimePresentationEvents.mock.calls.map(
          ([request]) => request.params.runId,
        ),
      ),
    ).toEqual(
      new Set(["run-status-1", "run-status-2", "run-status-3", "run-status-4"]),
    );

    await act(async () => {
      pendingByRunStatusId.get("run-status-1")!.resolve(eventPage(["1"], "1"));
      await pendingByRunStatusId.get("run-status-1")!.promise;
    });
    await waitFor(() =>
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(5),
    );

    for (const [runStatusId, pending] of pendingByRunStatusId) {
      if (runStatusId !== "run-status-1")
        pending.resolve(eventPage(["1"], "1"));
    }
    unmount();
  });

  it("keeps a shared Run Status request alive when one consumer unmounts", async () => {
    const pending = deferred<TeamHubRuntimePresentationEventPage>();
    const runtime = createTestTeamHubRuntime();
    let requestSignal: AbortSignal | undefined;
    const listRoomRuntimePresentationEvents = vi.fn<TestRouteHandler>(
      ({ request }) => {
        requestSignal = request.signal;
        return pending.promise;
      },
    );
    runtime.server.on("GET", EVENTS_PATH, listRoomRuntimePresentationEvents);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
    function Consumer() {
      useRoomRuntimePresentations({
        runStatuses: sharedConsumerRunStatuses,
        roomId: "room-1",
        tenantId: "tenant-1",
      });
      return null;
    }
    function Consumers({ first }: { first: boolean }) {
      return (
        <>
          {first ? <Consumer key="first" /> : null}
          <Consumer key="second" />
        </>
      );
    }
    const view = render(<Consumers first />, { wrapper });

    await waitFor(() =>
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(1),
    );
    view.rerender(<Consumers first={false} />);

    expect(requestSignal?.aborted).toBe(false);
    await act(async () => {
      pending.resolve(eventPage(["1"], "1"));
      await pending.promise;
    });
    await waitFor(() =>
      expect(
        queryClient.getQueryData(
          roomRuntimePresentationEventsQueryKey(
            "tenant-1",
            "room-1",
            "run-status-1",
          ),
        ),
      ).toMatchObject({ published_through_ordinal: "1" }),
    );
    view.unmount();
  });

  it("catches up a higher revision requested by a second coordinator", async () => {
    const firstRevision = deferred<TeamHubRuntimePresentationEventPage>();
    const runtime = createTestTeamHubRuntime();
    const listRoomRuntimePresentationEvents = vi
      .fn<TestRouteHandler>()
      .mockReturnValueOnce(firstRevision.promise)
      .mockReturnValueOnce(eventPage(["2"], "2"));
    runtime.server.on("GET", EVENTS_PATH, listRoomRuntimePresentationEvents);
    const { client } = runtime;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const first = createRuntimePresentationEventsSync({
      client,
      queryClient,
      roomId: "room-1",
      tenantId: "tenant-1",
    });
    const second = createRuntimePresentationEventsSync({
      client,
      queryClient,
      roomId: "room-1",
      tenantId: "tenant-1",
    });

    first.request("run-status-1", 1);
    await waitFor(() =>
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(1),
    );
    second.request("run-status-1", 2);
    firstRevision.resolve(eventPage(["1"], "1"));

    await waitFor(() =>
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(2),
    );
    expect(eventRead(listRoomRuntimePresentationEvents.mock.calls[1]!)).toEqual(
      ["room-1", "run-status-1", "1", 200],
    );
    first.dispose();
    second.dispose();
  });

  it("finishes active Run Status catch-up and retains cached events after it becomes terminal", async () => {
    const finalCatchUp = deferred<TeamHubRuntimePresentationEventPage>();
    const runtime = createTestTeamHubRuntime();
    const listRoomRuntimePresentationEvents = vi
      .fn<TestRouteHandler>()
      .mockReturnValueOnce(eventPage(["1"], "1"))
      .mockReturnValueOnce(finalCatchUp.promise);
    runtime.server.on("GET", EVENTS_PATH, listRoomRuntimePresentationEvents);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
    const { result, rerender } = renderHook(
      ({
        revision,
        status,
        visible,
      }: {
        revision: number;
        status: "active" | "completed";
        visible: boolean;
      }) => {
        const visibleRunStatus = { ...testRunStatus(revision), status };
        return useRoomRuntimePresentations({
          activeRunStatuses:
            visible && status === "active" ? [visibleRunStatus] : [],
          runStatuses: visible ? [visibleRunStatus] : [],
          roomId: "room-1",
          tenantId: "tenant-1",
        });
      },
      {
        initialProps: {
          revision: 1,
          status: "active" as "active" | "completed",
          visible: true,
        },
        wrapper,
      },
    );

    await waitFor(() =>
      expect(result.current.progressVersion).toBe("run-status-1:1"),
    );
    rerender({ revision: 2, status: "completed", visible: true });
    await waitFor(() =>
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(2),
    );
    expect(result.current.eventsByRunStatusId["run-status-1"]).toHaveLength(1);
    rerender({ revision: 2, status: "completed", visible: false });

    await act(async () => {
      finalCatchUp.resolve(eventPage(["2"], "2"));
      await finalCatchUp.promise;
    });
    await waitFor(() => {
      const cached =
        queryClient.getQueryData<TeamHubRuntimePresentationEventPage>(
          roomRuntimePresentationEventsQueryKey(
            "tenant-1",
            "room-1",
            "run-status-1",
          ),
        );
      expect(cached?.items).toHaveLength(2);
      expect(cached?.published_through_ordinal).toBe("2");
    });
  });

  it("stops observing a terminal Run after its final sync once it left the timeline", async () => {
    const finalCatchUp = deferred<TeamHubRuntimePresentationEventPage>();
    const runtime = createTestTeamHubRuntime();
    const listRoomRuntimePresentationEvents = vi
      .fn<TestRouteHandler>()
      .mockReturnValueOnce(eventPage(["1"], "1"))
      .mockReturnValueOnce(finalCatchUp.promise);
    runtime.server.on("GET", EVENTS_PATH, listRoomRuntimePresentationEvents);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const initialProps: { runStatus?: TeamHubRunStatus } = {
      runStatus: testRunStatus(1),
    };
    const { rerender } = renderHook(
      ({ runStatus }: { runStatus?: TeamHubRunStatus }) =>
        useRoomRuntimePresentations({
          activeRunStatuses: runStatus?.status === "active" ? [runStatus] : [],
          runStatuses: runStatus ? [runStatus] : [],
          roomId: "room-1",
          tenantId: "tenant-1",
        }),
      {
        initialProps,
        wrapper: queryWrapper(queryClient, runtime),
      },
    );
    await waitFor(() =>
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalledOnce(),
    );
    rerender({ runStatus: { ...testRunStatus(2), status: "completed" } });
    await waitFor(() =>
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(2),
    );
    // The live set drops the ended Run before its tail arrives.
    rerender({ runStatus: undefined });
    expect(observerCount(queryClient)).toBe(1);

    await act(async () => {
      finalCatchUp.resolve(eventPage(["2"], "2"));
      await finalCatchUp.promise;
    });
    await waitFor(() => expect(observerCount(queryClient)).toBe(0));
    expect(cachedEvents(queryClient)?.published_through_ordinal).toBe("2");
  });

  it("reads once more and releases a Run that left before its end arrived", async () => {
    const runtime = createTestTeamHubRuntime();
    const listRoomRuntimePresentationEvents = vi
      .fn<TestRouteHandler>()
      .mockReturnValueOnce(eventPage(["1"], "1"))
      .mockReturnValueOnce(eventPage(["2", "3"], "3"));
    runtime.server.on("GET", EVENTS_PATH, listRoomRuntimePresentationEvents);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { rerender } = renderHook(
      ({ visible }: { visible: boolean }) =>
        useRoomRuntimePresentations({
          activeRunStatuses: visible ? [testRunStatus(1)] : [],
          runStatuses: visible ? [testRunStatus(1)] : [],
          roomId: "room-1",
          tenantId: "tenant-1",
        }),
      {
        initialProps: { visible: true },
        wrapper: queryWrapper(queryClient, runtime),
      },
    );
    await waitFor(() =>
      expect(cachedEvents(queryClient)?.published_through_ordinal).toBe("1"),
    );
    // A reconnect snapshot omits the succeeded Run, so no end is ever seen.
    rerender({ visible: false });

    await waitFor(() => expect(observerCount(queryClient)).toBe(0));
    expect(eventRead(listRoomRuntimePresentationEvents.mock.calls[1]!)).toEqual(
      ["room-1", "run-status-1", "1", 200],
    );
    expect(cachedEvents(queryClient)?.published_through_ordinal).toBe("3");
  });

  it("releases an ended Run whose final read stops on a protocol violation", async () => {
    const runtime = createTestTeamHubRuntime();
    const listRoomRuntimePresentationEvents = vi
      .fn<TestRouteHandler>()
      .mockReturnValueOnce(eventPage(["1"], "1"))
      .mockReturnValue(eventPage(["5"], "5"));
    runtime.server.on("GET", EVENTS_PATH, listRoomRuntimePresentationEvents);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const initialProps: { runStatus?: TeamHubRunStatus } = {
      runStatus: testRunStatus(1),
    };
    const { rerender } = renderHook(
      ({ runStatus }: { runStatus?: TeamHubRunStatus }) =>
        useRoomRuntimePresentations({
          runStatuses: runStatus ? [runStatus] : [],
          roomId: "room-1",
          tenantId: "tenant-1",
        }),
      {
        initialProps,
        wrapper: queryWrapper(queryClient, runtime),
      },
    );
    await waitFor(() =>
      expect(cachedEvents(queryClient)?.published_through_ordinal).toBe("1"),
    );
    rerender({ runStatus: { ...testRunStatus(2), status: "completed" } });
    await waitFor(() =>
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(2),
    );
    rerender({ runStatus: undefined });

    await waitFor(() => expect(observerCount(queryClient)).toBe(0), {
      timeout: 4_000,
    });
    expect(
      listRoomRuntimePresentationEvents.mock.calls.map(([request]) =>
        request.query.get("after"),
      ),
    ).toEqual(["0", "1", "0", "0", "0"]);
  });

  it("retries a failed synchronization with backoff instead of waiting for a rerender", async () => {
    vi.useFakeTimers();
    try {
      const runtime = createTestTeamHubRuntime();
      const listRoomRuntimePresentationEvents = vi
        .fn<TestRouteHandler>()
        .mockImplementationOnce(() => {
          throw new TypeError("network unavailable");
        })
        .mockReturnValueOnce(eventPage(["1"], "1"));
      runtime.server.on("GET", EVENTS_PATH, listRoomRuntimePresentationEvents);
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            {children}
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );
      const { result } = renderHook(
        () =>
          useRoomRuntimePresentations({
            runStatuses: [testRunStatus(1)],
            roomId: "room-1",
            tenantId: "tenant-1",
          }),
        { wrapper },
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(result.current.progressVersion).toBe("run-status-1:1");
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["9", "2"])(
    "keeps cached items visible through a full rebuild (cached watermark %s)",
    async (watermark) => {
      const runtime = createTestTeamHubRuntime();
      const lastPage = deferred<TeamHubRuntimePresentationEventPage>();
      const read = vi.fn<TestRouteHandler>(({ query }) => {
        switch (query.get("after")) {
          case "2":
            return eventPage(["4"], "4");
          case "0":
            return { ...eventPage(["1"], "3"), has_more: true };
          case "1":
            return lastPage.promise;
          case "3":
            return eventPage(["4"], "4");
          default:
            throw new Error("Unexpected cursor");
        }
      });
      runtime.server.on("GET", EVENTS_PATH, read);
      const queryClient = new QueryClient();
      const cached = eventPage(["1", "2"], watermark);
      queryClient.setQueryData(eventsQueryKey(), cached);
      const { result, rerender } = renderHook(
        ({ revision }) =>
          useRoomRuntimePresentations({
            runStatuses: [testRunStatus(revision)],
            roomId: "room-1",
            tenantId: "tenant-1",
          }),
        {
          initialProps: { revision: 1 },
          wrapper: queryWrapper(queryClient, runtime),
        },
      );
      const cursors = () =>
        read.mock.calls.map(([request]) => request.query.get("after"));
      await waitFor(() =>
        expect(cursors()).toEqual(
          watermark === "2" ? ["2", "0", "1"] : ["0", "1"],
        ),
      );
      expect(cachedEvents(queryClient)).toBe(cached);
      expect(result.current.eventsByRunStatusId["run-status-1"]).toBe(
        cached.items,
      );

      // A wake during the rebuild must read incrementally after the replacement.
      rerender({ revision: 2 });
      await act(async () => {
        lastPage.resolve(eventPage(["2", "3"], "3"));
        await lastPage.promise;
      });
      await waitFor(() =>
        expect(result.current.progressVersion).toBe("run-status-1:4"),
      );
      expect(cursors().at(-1)).toBe("3");
      expect(
        result.current.eventsByRunStatusId["run-status-1"]?.map(
          (item) => item.event_ordinal,
        ),
      ).toEqual(["1", "2", "3", "4"]);
    },
  );

  it("does not restart a non-retryable synchronization when revision advances", async () => {
    const runtime = createTestTeamHubRuntime();
    const listRoomRuntimePresentationEvents = vi.fn<TestRouteHandler>(() =>
      teamHubErrorResponse(
        401,
        "AUTHENTICATION_REQUIRED",
        "Sign in to continue.",
      ),
    );
    runtime.server.on("GET", EVENTS_PATH, listRoomRuntimePresentationEvents);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
    const { rerender } = renderHook(
      ({ revision }) =>
        useRoomRuntimePresentations({
          runStatuses: [testRunStatus(revision)],
          roomId: "room-1",
          tenantId: "tenant-1",
        }),
      { initialProps: { revision: 1 }, wrapper },
    );

    await waitFor(() =>
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(1),
    );
    rerender({ revision: 2 });
    await act(
      async () => await new Promise((resolve) => setTimeout(resolve, 400)),
    );

    expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(1);
  });

  it("cancels the previous Room request when identity changes", async () => {
    const runtime = createTestTeamHubRuntime();
    let previousSignal: AbortSignal | undefined;
    const listRoomRuntimePresentationEvents = vi.fn<TestRouteHandler>(
      ({ params, request }) => {
        if (params.roomId !== "room-1") {
          return eventPage(["1"], "1");
        }
        previousSignal = request.signal;
        return new Promise<TeamHubRuntimePresentationEventPage>(
          (_resolve, reject) =>
            previousSignal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            ),
        );
      },
    );
    runtime.server.on("GET", EVENTS_PATH, listRoomRuntimePresentationEvents);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
    const { result, rerender } = renderHook(
      ({ roomId }) =>
        useRoomRuntimePresentations({
          runStatuses: [testRunStatus(1, roomId)],
          roomId,
          tenantId: "tenant-1",
        }),
      { initialProps: { roomId: "room-1" }, wrapper },
    );

    await waitFor(() =>
      expect(listRoomRuntimePresentationEvents).toHaveBeenCalledTimes(1),
    );
    rerender({ roomId: "room-2" });

    await waitFor(() => expect(previousSignal?.aborted).toBe(true));
    await waitFor(() =>
      expect(result.current.progressVersion).toBe("run-status-1:1"),
    );
    expect(
      listRoomRuntimePresentationEvents.mock.calls[1]?.[0].params.roomId,
    ).toBe("room-2");
  });
});

const EVENTS_PATH =
  "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events";

describe("Runtime presentation rebuild incidents", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup() {
    const runtime = createTestTeamHubRuntime();
    const read = vi
      .fn<TestRouteHandler>()
      .mockReturnValue(eventPage(["5"], "5"));
    runtime.server.on("GET", EVENTS_PATH, read);
    const queryClient = new QueryClient();
    const cached = eventPage(["1"], "1");
    queryClient.setQueryData(eventsQueryKey(), cached);
    function owner() {
      const notify = vi.fn();
      const sync = createRuntimePresentationEventsSync({
        client: runtime.client,
        roomId: "room-1",
        tenantId: "tenant-1",
        queryClient,
        onRevisionComplete: notify,
      });
      return { sync, notify };
    }
    return { owner, read, cached, queryClient };
  }

  it("caps shared rebuilds despite newer wakes and reopens for a new revision after cooldown", async () => {
    const { owner, read, cached, queryClient } = setup();
    const first = owner();
    const second = owner();
    const id = "run-status-1";
    first.sync.request(id, 1);
    second.sync.request(id, 2);
    await vi.advanceTimersByTimeAsync(100);
    for (const [index, delay] of [250, 500, 1000].entries()) {
      if (index === 1) {
        read.mockImplementationOnce(() => {
          throw new TypeError("Connection reset");
        });
      }
      first.sync.request(id, 10 + index);
      second.sync.request(id, 20 + index);
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(read).toHaveBeenCalledTimes(index + 1);
      expect(first.notify).not.toHaveBeenCalled();
      expect(second.sync.isRevisionComplete(id, 20 + index)).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(
      read.mock.calls.map(([request]) => request.query.get("after")),
    ).toEqual(["1", "0", "0", "0"]);
    expect(first.notify).toHaveBeenCalledExactlyOnceWith(id);
    expect(second.notify).toHaveBeenCalledExactlyOnceWith(id);
    expect(first.sync.isRevisionComplete(id, 22)).toBe(true);
    expect(cachedEvents(queryClient)).toBe(cached);

    second.sync.request(id, 23);
    await vi.advanceTimersByTimeAsync(30_001);
    second.sync.request(id, 23);
    await vi.advanceTimersByTimeAsync(100);
    expect(read).toHaveBeenCalledTimes(4);
    read.mockReturnValue(eventPage(["1", "2"], "2"));
    first.sync.request(id, 24);
    expect(first.sync.isRevisionComplete(id, 24)).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(read.mock.calls.at(-1)?.[0].query.get("after")).toBe("0");
    expect(first.notify).toHaveBeenCalledTimes(2);
    expect(second.notify).toHaveBeenCalledTimes(2);
    expect(cachedEvents(queryClient)).toEqual(eventPage(["1", "2"], "2"));
    first.sync.dispose();
    second.sync.dispose();
  });

  it.each([403, 404])(
    "keeps a permanent HTTP %i during a rebuild blocked after cooldown",
    async (status) => {
      const { owner, read } = setup();
      read.mockReturnValueOnce(eventPage(["5"], "5"));
      read.mockImplementation(() =>
        teamHubErrorResponse(
          status,
          status === 403 ? "FORBIDDEN" : "NOT_FOUND",
        ),
      );
      const { sync, notify } = owner();
      sync.request("run-status-1", 1);
      await vi.advanceTimersByTimeAsync(350);
      expect(notify).toHaveBeenCalledExactlyOnceWith("run-status-1");
      await vi.advanceTimersByTimeAsync(60_000);
      sync.request("run-status-1", 2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(read).toHaveBeenCalledTimes(2);
      expect(sync.isRevisionComplete("run-status-1", 2)).toBe(true);
      sync.dispose();
    },
  );

  it("aborts an in-flight rebuild only after its last owner releases it", async () => {
    const { owner, read, cached, queryClient } = setup();
    const pending = deferred<TeamHubRuntimePresentationEventPage>();
    read
      .mockReturnValueOnce(eventPage(["5"], "5"))
      .mockReturnValueOnce(pending.promise);
    const first = owner();
    const second = owner();
    first.sync.request("run-status-1", 1);
    second.sync.request("run-status-1", 2);
    await vi.advanceTimersByTimeAsync(350);
    const signal = read.mock.calls[1]![0].request.signal;
    first.sync.dispose();
    expect(signal.aborted).toBe(false);
    second.sync.retain(new Set());
    expect(signal.aborted).toBe(true);
    pending.resolve(eventPage(["1", "2"], "2"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(first.notify).not.toHaveBeenCalled();
    expect(second.notify).not.toHaveBeenCalled();
    expect(cachedEvents(queryClient)).toBe(cached);
    second.sync.dispose();
  });
});

/** The Room, Run, ordinal and page size one event read requested. */
function eventRead([request]: [TestRouteRequest]) {
  return [
    request.params.roomId,
    request.params.runId,
    request.query.get("after"),
    Number(request.query.get("limit")),
  ];
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function eventPage(
  eventOrdinals: readonly string[],
  publishedThroughOrdinal: string,
): TeamHubRuntimePresentationEventPage {
  return {
    has_more: false,
    items: eventOrdinals.map((eventOrdinal) => ({
      event: { status: "working" as const, type: "status.changed" as const },
      event_ordinal: eventOrdinal,
      segment_id: "segment-1",
    })),
    published_through_ordinal: publishedThroughOrdinal,
  };
}

function testRunStatus(
  revision: number,
  roomId = "room-1",
  runStatusId = "run-status-1",
): TeamHubRunStatus {
  return {
    agent: {
      display_name: "Codex",
      id: "agent-1",
      kind: "agent",
    },
    created_at: "2026-08-25T00:00:00Z",
    id: runStatusId,
    run_id: runStatusId,
    replied: false,
    revision,
    room_id: roomId,
    status: "active",
    updated_at: `2026-08-25T00:00:0${revision}Z`,
  };
}

function queryWrapper(
  queryClient: QueryClient,
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
) {
  return function QueryWrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
  };
}

function eventsQueryKey() {
  return roomRuntimePresentationEventsQueryKey(
    "tenant-1",
    "room-1",
    "run-status-1",
  );
}

function observerCount(queryClient: QueryClient) {
  return (
    queryClient
      .getQueryCache()
      .find({ exact: true, queryKey: eventsQueryKey() })
      ?.getObserversCount() ?? 0
  );
}

function cachedEvents(queryClient: QueryClient) {
  return queryClient.getQueryData<TeamHubRuntimePresentationEventPage>(
    eventsQueryKey(),
  );
}
