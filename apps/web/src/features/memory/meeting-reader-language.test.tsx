import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { LibraryLayout } from "@/features/library/library-layout";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { MeetingPage } from "./meeting-page";

const meetings = zhCN.meetings;

const entry: TeamHubMemoryEntry = {
  id: "meeting_012345678901234567890123",
  kind: "meeting",
  title: "Meeting 14-30-05",
  path: "Meetings/2026/09/23/Meeting 14-30-05",
  content: [
    "---",
    "type: Session",
    "---",
    "",
    "# Launch kickoff",
    "",
    "## Meeting Summary",
    "",
    "### Release plan [00:01:00 - 00:05:00]",
    "",
    "- Open source by October [R1].",
    "",
    "## Action Items",
    "",
    "None observed.",
    "",
  ].join("\n"),
  summary: "",
  updated_at: "2026-09-23T07:00:00Z",
  meeting: {
    capture_id: "capture_meeting",
    started_at: "2026-09-23T06:30:05Z",
    recording_document_id: "audio",
    recording_version_id: "audio_v1",
    recording_filename: "recording.m4a",
    transcript_document_id: "document-meeting-transcript",
    transcript_version_id: "document-meeting-transcript-version-1",
    summary_ready: true,
  },
};

function renderMeeting(entryToShow = entry) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => ({
    items: query.get("kind") === "meeting" ? [entryToShow] : [],
  }));
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/memory/{entryId}",
    () => entryToShow,
  );
  const router = createMemoryRouter(
    [
      {
        element: <LibraryLayout />,
        children: [
          { element: <MeetingPage />, path: "/t/:tenantId/library/meetings" },
        ],
      },
    ],
    {
      initialEntries: [
        `/t/tenant-northstar/library/meetings?entry=${entry.id}&file=summary`,
      ],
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
}

describe("the meeting reader in the language of the summary", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("retains English headings for a legacy page in the Chinese interface", async () => {
    await setLanguage("zh-CN");
    renderMeeting();
    const summary = await screen.findByRole("article", {
      name: meetings.meetingSummary,
    });
    expect(
      within(summary).getByRole("heading", { name: "Meeting Summary" }),
    ).toBeVisible();
    expect(
      within(summary).getByRole("heading", { name: "To-do list" }),
    ).toBeVisible();
  });

  it("keeps a Chinese page's Next steps heading in the English interface", async () => {
    renderMeeting({
      ...entry,
      content: [
        "---",
        '{"type":"Session","language":"zh-CN","generated":{"by":"linger-llm-wiki/1"}}',
        "---",
        "## Meeting Notes",
        "",
        "Launch review. [R1]",
        "",
        "## Action Items",
        "",
        "- Action: Review launch [R1]",
        "  - Owner: Sam",
        "  - Evidence: [R1]",
      ].join("\n"),
    });
    expect(
      await screen.findByRole("heading", { name: "\u4e0b\u4e00\u6b65" }),
    ).toBeVisible();
    expect(screen.getByText("Review launch")).toBeVisible();
    expect(screen.getByText("\uff08Sam\uff09")).toBeVisible();
  });
});
