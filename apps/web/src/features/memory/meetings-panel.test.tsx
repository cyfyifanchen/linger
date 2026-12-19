import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider, useParams } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";

import {
  MeetingsPanel,
  MeetingsRangeControl,
  meetingsRangeFromSearch,
  meetingsTabPath,
} from "./meetings-panel";

function meeting(
  id: string,
  path: string,
  filename: string,
  summaryReady = false,
  title?: string,
): TeamHubMemoryEntry {
  return {
    id,
    kind: "meeting",

    title: title ?? path.split("/").at(-1)!,
    path,
    content: "",
    summary: "",
    updated_at: "2026-10-01T08:00:00Z",
    meeting: {
      capture_id: `capture_${id}`,
      started_at: "2026-10-01T08:00:00Z",
      recording_document_id: "audio",
      recording_version_id: "audio_v1",
      recording_filename: filename,
      transcript_document_id: "transcript",
      transcript_version_id: "transcript_v1",
      summary_ready: summaryReady,
      ...(title ? { title } : {}),
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // 16:00 local time on 2026-10-01.
  vi.setSystemTime(new Date(2026, 9, 1, 16));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function Panel() {
  const { tenantId } = useParams();
  // The Library page shows the range control beside its tabs.
  return (
    <>
      <MeetingsRangeControl tenantId={tenantId!} />
      <MeetingsPanel empty={<p>First meeting intro</p>} tenantId={tenantId!} />
    </>
  );
}

let items: TeamHubMemoryEntry[] = [];

async function chooseRange(name: string) {
  fireEvent.click(screen.getByRole("combobox", { name: "Meeting range" }));
  fireEvent.click(await screen.findByRole("option", { name }));
}

function renderPanel(search = "", empty = false) {
  const runtime = createTestTeamHubRuntime();
  items = [
    meeting(
      "meeting_000000000000000000000002",
      "Meetings/2026/10/01/Meeting 17-41-02",
      "afternoon.m4a",
      true,
    ),
    meeting(
      "meeting_000000000000000000000001",
      "Meetings/2026/10/01/Meeting 09-05-00",
      "morning.m4a",
    ),
    meeting(
      "meeting_000000000000000000000004",
      "Meetings/2026/09/28/Meeting 11-00-00",
      "standup.m4a",
    ),
    meeting(
      "meeting_000000000000000000000003",
      "Meetings/2026/09/23/Meeting 14-30-05",
      "review.m4a",
    ),
  ];
  if (empty) items = [];
  runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => ({
    items: query.get("kind") === "meeting" ? items : [],
  }));
  runtime.server.on(
    "DELETE",
    "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}",
    ({ params }) => {
      items = items.filter(
        (item) => item.meeting?.capture_id !== params.captureSessionId,
      );
    },
  );
  const router = createMemoryRouter(
    [
      { element: <Panel />, path: "/t/:tenantId/library" },
      {
        element: <div>Meeting page</div>,
        path: "/t/:tenantId/library/meetings",
      },
    ],
    {
      initialEntries: [`/t/tenant-northstar/library?tab=meetings${search}`],
    },
  );
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return router;
}

function dayRegions(list: HTMLElement) {
  return within(list)
    .getAllByRole("region", { name: /^Meetings on / })
    .map((day) => day.getAttribute("aria-label"));
}

describe("Meetings panel", () => {
  it("shows its first-meeting intro instead of empty ranges", async () => {
    renderPanel("", true);

    expect(await screen.findByText("First meeting intro")).toBeVisible();
    expect(
      screen.queryByRole("combobox", { name: "Meeting range" }),
    ).toBeNull();
  });

  it("sets each day's meetings beside one date tile", async () => {
    renderPanel();
    const today = await screen.findByRole("region", {
      name: "Meetings on 2026-10-01",
    });
    // One tile for the day, however many meetings it holds.
    expect(today.querySelectorAll(".meeting-date-tile")).toHaveLength(1);
    expect(today.querySelector(".meeting-date-tile")).toHaveTextContent(
      "Today1",
    );
    expect(
      within(today)
        .getAllByRole("link")
        .map((link) => link.getAttribute("aria-label")),
    ).toEqual(["Meeting Oct 1, 09:05", "Meeting Oct 1, 17:41"]);
    expect(
      screen
        .getByRole("region", { name: "Meetings on 2026-09-28" })
        .querySelector(".meeting-date-tile"),
    ).toHaveTextContent("Mon28");
  });

  it("opens on the past seven days without a calendar", async () => {
    renderPanel();
    const recent = await screen.findByRole("region", { name: "Past 7 days" });
    expect(
      screen.getByRole("combobox", { name: "Meeting range" }),
    ).toHaveTextContent("Past 7 days");
    // 2026-09-23 is eight days before 2026-10-01 and stays out of the list.
    expect(dayRegions(recent)).toEqual([
      "Meetings on 2026-10-01",
      "Meetings on 2026-09-28",
    ]);
    expect(
      screen.queryByRole("region", { name: "Meeting calendar" }),
    ).toBeNull();
  });

  it("links each meeting to its entry and tags a ready summary", async () => {
    const router = renderPanel();
    const today = await screen.findByRole("region", {
      name: "Meetings on 2026-10-01",
    });
    const entry =
      "/t/tenant-northstar/library/meetings?entry=meeting_000000000000000000000002";
    const summarized = within(today).getByRole("link", {
      name: "Meeting Oct 1, 17:41",
    });
    expect(summarized).toHaveAttribute("href", entry);
    expect(within(summarized).getByText("Summary")).toBeVisible();
    // A meeting without a summary carries no Summary tag.
    expect(
      within(
        within(today).getByRole("link", { name: "Meeting Oct 1, 09:05" }),
      ).queryByText("Summary"),
    ).toBeNull();
    fireEvent.click(summarized);
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/library/meetings",
    );
  });

  it("deletes a meeting from its actions menu after confirming", async () => {
    renderPanel();
    const today = await screen.findByRole("region", {
      name: "Meetings on 2026-10-01",
    });
    fireEvent.click(
      within(today).getByRole("button", {
        name: "Actions for Meeting Oct 1, 09:05",
      }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Delete meeting" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Delete meeting" });
    expect(dialog).toHaveTextContent(
      "will be hidden from Meetings for everyone in this Space",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(
        screen.queryByRole("link", { name: "Meeting Oct 1, 09:05" }),
      ).toBeNull(),
    );
    expect(
      screen.getByRole("link", { name: "Meeting Oct 1, 17:41" }),
    ).toBeInTheDocument();
  });

  it("groups All meetings by month under a month strip, and searches", async () => {
    const scrollIntoView = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(() => undefined);
    const router = renderPanel();
    await screen.findByRole("region", { name: "Past 7 days" });
    await chooseRange("All meetings");
    expect(router.state.location.search).toBe("?tab=meetings&meetings=all");
    const all = screen.getByRole("region", { name: "All meetings" });
    expect(dayRegions(all)).toEqual([
      "Meetings on 2026-10-01",
      "Meetings on 2026-09-28",
      "Meetings on 2026-09-23",
    ]);
    expect(
      within(all)
        .getAllByRole("heading")
        .map((heading) => heading.textContent),
    ).toEqual(["October 2026", "September 2026"]);
    // The strip shows this month, one slot a day; days ahead are disabled.
    const calendar = screen.getByRole("region", { name: "Meeting calendar" });
    expect(
      within(calendar).getAllByRole("button", { name: /^2026-10-/ }),
    ).toHaveLength(31);
    expect(
      within(calendar).getByRole("button", { name: "2026-10-02: 0 meetings" }),
    ).toBeDisabled();
    expect(
      within(calendar).getByRole("button", { name: "Next month" }),
    ).toBeDisabled();
    // Back to the first meeting's month, then no further.
    fireEvent.click(
      within(calendar).getByRole("button", { name: "Previous month" }),
    );
    expect(
      within(calendar).getByRole("button", { name: "Previous month" }),
    ).toBeDisabled();
    fireEvent.click(
      within(calendar).getByRole("button", { name: "2026-09-23: 1 meeting" }),
    );
    expect(scrollIntoView).toHaveBeenCalled();
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(
      screen.getByRole("region", { name: "Meetings on 2026-09-23" }),
    );
    // Choosing the same day again scrolls back to it.
    const calls = scrollIntoView.mock.calls.length;
    fireEvent.click(
      within(calendar).getByRole("button", { name: "2026-09-23: 1 meeting" }),
    );
    expect(scrollIntoView).toHaveBeenCalledTimes(calls + 1);

    const search = screen.getByRole("searchbox", { name: "Search meetings" });
    fireEvent.change(search, { target: { value: "morning" } });
    expect(
      within(all)
        .getAllByRole("link")
        .map((link) => link.getAttribute("aria-label")),
    ).toEqual(["Meeting Oct 1, 09:05"]);
    // Searching hides the strip, as it does for the daily reports.
    expect(
      screen.queryByRole("region", { name: "Meeting calendar" }),
    ).toBeNull();
    fireEvent.change(search, { target: { value: "nothing" } });
    expect(within(all).getByText("No meetings match “nothing”.")).toBeVisible();
  });

  it("shows only today's meetings and no calendar under Today", async () => {
    renderPanel("&meetings=today");
    const today = await screen.findByRole("region", { name: "Today" });
    expect(
      screen.getByRole("combobox", { name: "Meeting range" }),
    ).toHaveTextContent("Today");
    expect(dayRegions(today)).toEqual(["Meetings on 2026-10-01"]);
    expect(
      screen.queryByRole("region", { name: "Meeting calendar" }),
    ).toBeNull();
  });

  it("keeps the chosen range in the URL", async () => {
    const router = renderPanel("&meetings=all");
    await screen.findByRole("region", { name: "All meetings" });
    await chooseRange("Today");
    expect(router.state.location.search).toBe("?tab=meetings&meetings=today");
    await chooseRange("Past 7 days");
    expect(router.state.location.search).toBe("?tab=meetings&meetings=7d");
    expect(
      screen.getByRole("region", { name: "Past 7 days" }),
    ).toBeInTheDocument();
  });

  it("reads and writes the range parameter", () => {
    expect(meetingsRangeFromSearch(new URLSearchParams(""))).toBe("week");
    expect(meetingsRangeFromSearch(new URLSearchParams("meetings=7d"))).toBe(
      "week",
    );
    expect(meetingsRangeFromSearch(new URLSearchParams("meetings=today"))).toBe(
      "today",
    );
    expect(meetingsRangeFromSearch(new URLSearchParams("meetings=all"))).toBe(
      "all",
    );
    expect(meetingsTabPath("tenant-northstar", "week")).toBe(
      "/t/tenant-northstar/library?tab=meetings&meetings=7d",
    );
    expect(meetingsTabPath("tenant-northstar", "all")).toBe(
      "/t/tenant-northstar/library?tab=meetings&meetings=all",
    );
  });

  it("replaces the timestamp label with the generated title and matches title search", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => ({
      items:
        query.get("kind") === "meeting"
          ? [
              meeting(
                "meeting_000000000000000000000010",
                "Meetings/2026/10/01/Meeting 17-41-02",
                "afternoon.m4a",
                true,
                "Q4 launch review",
              ),
              meeting(
                "meeting_000000000000000000000011",
                "Meetings/2026/10/01/Meeting 09-05-00",
                "morning.m4a",
              ),
            ]
          : [],
    }));
    const router = createMemoryRouter(
      [{ element: <Panel />, path: "/t/:tenantId/library" }],
      { initialEntries: ["/t/tenant-northstar/library?tab=meetings"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const today = await screen.findByRole("region", {
      name: "Meetings on 2026-10-01",
    });
    const titled = within(today).getByRole("link", {
      name: "Q4 launch review",
    });
    expect(within(titled).getByText("17:41")).toBeVisible();
    expect(within(titled).getByText("Summary")).toBeVisible();
    expect(
      within(today).getByRole("button", {
        name: "Actions for Q4 launch review",
      }),
    ).toBeInTheDocument();
    expect(
      within(today).getByRole("link", { name: "Meeting Oct 1, 09:05" }),
    ).toBeVisible();

    const search = screen.getByRole("searchbox", { name: "Search meetings" });
    fireEvent.change(search, { target: { value: "launch" } });
    expect(
      within(today)
        .getAllByRole("link")
        .map((link) => link.getAttribute("aria-label")),
    ).toEqual(["Q4 launch review"]);
  });
});
