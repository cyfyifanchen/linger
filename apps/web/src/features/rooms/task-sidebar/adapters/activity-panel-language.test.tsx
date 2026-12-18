import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { roomRunStatusesQueryKey } from "@/features/rooms/room-queries";
import { AgentLiveActivities } from "@/features/rooms/members/agent-live-activities";
import { RuntimeActivityPath } from "@/features/rooms/runtime-status/runtime-activity-path-view";
import type { RunStatusSubscription } from "@/features/teamhub/run-status-transport";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubMessageActivityRecord,
  TeamHubRunStatus,
  TeamHubTaskExecution,
  TeamHubRuntimePresentationEventPage,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AgentLiveActivityPanelTab } from "./agent-live-activity-panel-tab";
import { RuntimeTrajectoryView } from "./runtime-trajectory-view";
import { TaskActivitiesPanelTab } from "./task-activities-panel-tab";
import { TaskConversationDialog } from "./task-conversation-dialog";

const panel = zhCN.activityPanel;
const run = zhCN.runPanel;
const stamp = "2026-10-09T09:00:00Z";

function zhTime(value: string) {
  return new Intl.DateTimeFormat("zh-CN", {
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    month: "short",
  }).format(new Date(value));
}

function renderTaskPanel(
  view: "panel" | "dialog" = "panel",
  options?: {
    executionStatus?: TeamHubTaskExecution["status"];
    nativeRecords?: TeamHubMessageActivityRecord[];
    readEvents?: () => Response | TeamHubRuntimePresentationEventPage;
  },
) {
  const runtime = createTestTeamHubRuntime();
  const actor = {
    display_name: "Jenny",
    id: "actor-jenny",
    kind: "human" as const,
    tenant_id: "tenant-northstar",
  };
  runtime.server.on("GET", "/v0/work-items/{workItemId}", ({ params }) => ({
    assignees: [],
    created_at: stamp,
    created_by: actor,
    description: "Inspect the workspace",
    explicit_access_grants: [],
    id: params.workItemId,
    kind: "task",
    number: 17,
    priority: "medium",
    referenced_actors: [],
    state: "in_progress",
    tenant_id: "tenant-northstar",
    title: "Check the workspace",
    updated_at: stamp,
    updated_by: actor,
    version: 1,
    work_room_id: "room-all",
  }));
  const execution: TeamHubTaskExecution = {
    control_revision: 0,
    control_settled_revision: 0,
    current_attempt: { attempt_number: 2 } as never,
    desired_control: "run",
    execution_revision: 1,
    execution_updated_at: stamp,
    generation: 1,
    run_spec: {
      attempt_policy: {
        max_retries: 0,
        policy_version: 1,
        retry_on_agent_failure: false,
        retry_on_timeout: false,
        timeout_seconds: 60,
      },
      result_agent_actor_id: "agent-codex",
      schema_version: 1,
    },
    status: options?.executionStatus ?? "running",
    task_id: "task-a",
  };
  runtime.server.on("GET", "/v0/tasks/{taskId}/execution", () => execution);
  const active: TeamHubRunStatus = {
    agent: { display_name: "Codex", id: "agent-codex", kind: "agent" },
    created_at: stamp,
    id: "run-1",
    replied: false,
    revision: 1,
    room_id: "room-all",
    run_id: "run-1",
    status: "active",
    updated_at: stamp,
  };
  vi.spyOn(runtime.client.workItems, "listActivities").mockResolvedValue({
    active_items: [active],
    history_items: [],
    work_room_id: "room-all",
  });
  const reply: TeamHubMessage = {
    id: "task-reply",
    author: { ...active.agent, tenant_id: "tenant-northstar" },
    tenant_id: "tenant-northstar",
    room_id: "room-all",
    created_at: stamp,
    raw_message: "The workspace is ready.",
    message_kind: "conversation",
    segments: [{ type: "text", content: "The workspace is ready." }],
    attachments: [],
  };
  runtime.server.on("GET", "/v0/tasks/{taskId}/conversation", () => ({
    inputs: [],
    cards: [],
  }));
  runtime.server.on("GET", "/v0/rooms/{roomId}/messages", () => ({
    items: view === "dialog" ? [reply] : [],
    page: { has_more: false },
    snapshot_room_seq: 0,
  }));
  runtime.server.on(
    "GET",
    "/v0/rooms/{roomId}/runs/{runId}/activities",
    () => ({
      status: options?.nativeRecords ? "available" : "unavailable",
      provider_kind: "codex",
      has_native_turn: Boolean(options?.nativeRecords),
      truncated: false,
      records: options?.nativeRecords ?? [],
    }),
  );
  runtime.server.on(
    "GET",
    "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events",
    options?.readEvents ??
      (() =>
        view === "dialog"
          ? {
              has_more: false,
              items: [
                {
                  event_ordinal: "1",
                  segment_id: "segment-1",
                  message_id: reply.id,
                  event: {
                    type: "presentation.output_created",
                    output_kind: "message",
                    output_id: reply.id,
                    surface: "room_timeline",
                  },
                },
              ],
              published_through_ordinal: "1",
            }
          : { has_more: false, items: [], published_through_ordinal: "0" }),
  );
  const testRuntime = {
    ...runtime,
    runStatuses: {
      subscribe: (_input: RunStatusSubscription) => vi.fn(),
    },
  };
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={testRuntime}>
        <MemoryRouter>
          {view === "panel" ? (
            <TaskActivitiesPanelTab
              hidden={false}
              taskId="task-a"
              tenantId="tenant-northstar"
            />
          ) : (
            <TaskConversationDialog
              onClose={vi.fn()}
              originRoomId="room-all"
              taskId="task-a"
              tenantId="tenant-northstar"
              title="Check the workspace"
            />
          )}
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("activity panels in the language on screen", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it.each(["en", "zh-CN"] as const)(
    "places one neutral outcome chip beside the step and localizes input fields in %s",
    async (language) => {
      await setLanguage(language);
      const zh = language === "zh-CN";
      const m = zhCN.runtimeStatus;
      for (const [outcome, label] of [
        ["failed", zh ? m.outcomeFailed : "Failed"],
        ["canceled", zh ? m.outcomeCanceled : "Canceled"],
        ["declined", zh ? m.outcomeDeclined : "Declined"],
        ["succeeded", undefined],
      ] as const) {
        const { unmount } = render(
          <RuntimeActivityPath
            embedded
            lifecycle="ended"
            records={[
              {
                event_ordinal: "1",
                segment_id: "click",
                event: {
                  type: "activity.started",
                  activity_id: "click",
                  kind: "tool",
                  title: "mcp__computer__click",
                  content: [
                    {
                      content: JSON.stringify({ role: "button", name: "Save" }),
                      format: "json",
                      label: "Input",
                    },
                  ],
                },
              },
              {
                event_ordinal: "2",
                segment_id: "click",
                event: {
                  type: "activity.finished",
                  activity_id: "click",
                  outcome,
                  ...(outcome === "failed"
                    ? {
                        content: [
                          {
                            label: "Error",
                            format: "text",
                            content: "Target unavailable",
                          },
                        ],
                      }
                    : {}),
                },
              },
            ]}
          />,
        );
        const row = screen.getByRole("button", { name: /Click/ });
        const summary = within(row).getByText("Click");
        fireEvent.click(row);
        const card = screen.getByRole("region");
        const header = within(card).getByTitle("Click");
        expect(header).not.toHaveClass("font-mono");
        expect(header.nextElementSibling).toBeNull();
        if (label) {
          const rowStatus = within(row).getByText(label);
          expect(summary.nextElementSibling).toBe(rowStatus);
          expect(screen.getAllByText(label)).toHaveLength(1);
          expect(rowStatus).toHaveClass(
            "bg-app-activity-hover",
            "text-app-activity-muted",
          );
          expect(
            within(row).getByRole("img").closest(".text-app-activity-muted"),
          ).toBe(row);
          if (outcome === "failed") {
            expect(
              within(card).queryByText(zh ? "\u9519\u8bef" : "Error"),
            ).toBeNull();
            const error = within(card)
              .getByText("Target unavailable")
              .closest("pre");
            expect(error).toHaveClass(
              "font-mono",
              "text-[12px]",
              "leading-[1.65]",
            );
            expect(error?.parentElement).toHaveClass("text-app-activity-muted");
          }
        } else {
          expect(summary.nextElementSibling).toHaveAttribute(
            "aria-hidden",
            "true",
          );
        }
        expect(
          within(card).getByText(zh ? m.fieldRole : "Role").nextElementSibling,
        ).toHaveClass("font-mono", "text-[12px]", "leading-[1.65]");
        expect(
          within(card).getByText(zh ? m.fieldName : "Name").nextElementSibling,
        ).toHaveTextContent("Save");
        expect(card).not.toHaveTextContent(
          /mcp__|Input|\{|Succeeded|\u6210\u529f|\u5df2\u5b8c\u6210/,
        );
        unmount();
      }
    },
  );

  it.each([
    [
      "aborted",
      { status: "aborted" },
      "Run stopped",
      zhCN.runtimeStatus.runStopped,
    ],
    [
      "queued",
      { queued: true, queue_ahead: 2 },
      "Queued · 2 ahead",
      zhCN.runtimeStatus.queuedAhead.replace("{count}", "2"),
    ],
    [
      "queue count",
      { queue_ahead: 4 },
      "Queued · 4 ahead",
      zhCN.runtimeStatus.queuedAhead.replace("{count}", "4"),
    ],
    [
      "starting",
      { visibility_kind: "starting" },
      "Starting",
      zhCN.runtimeStatus.starting,
    ],
    [
      "active with no events",
      { queued: false, visibility_kind: undefined },
      "Starting",
      zhCN.runtimeStatus.starting,
    ],
    [
      "active with only a working status event",
      { queued: false, visibility_kind: undefined },
      "Working",
      zhCN.runtimeStatus.stateWorking,
      {
        event_ordinal: "1",
        segment_id: "segment-1",
        event: { type: "status.changed", status: "working" },
      },
    ],
    [
      "callback",
      { visibility_kind: "background_callback", visibility_title: "Research" },
      "Reviewing “Research”…",
      zhCN.runtimeStatus.backgroundCallbackWithTitle.replace(
        "{title}",
        "Research",
      ),
    ],
    [
      "background progress",
      { visibility_kind: "background_check" },
      "Checking background task progress…",
      zhCN.runtimeStatus.backgroundCheck,
    ],
    [
      "proactive",
      { visibility_kind: "background_proactive" },
      "Checking new updates…",
      zhCN.runtimeStatus.backgroundProactive,
    ],
    [
      "routine",
      { visibility_kind: "background_routine" },
      "Checking scheduled reminder…",
      zhCN.runtimeStatus.backgroundRoutine,
    ],
  ] as const)(
    "renders the %s snapshot in English and Chinese",
    async (_name, overrides, english, chinese, event?) => {
      const runtime = createTestTeamHubRuntime();
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const runStatus: TeamHubRunStatus = {
        agent: { display_name: "Codex", id: "agent-codex", kind: "agent" },
        created_at: stamp,
        id: "run-1",
        replied: false,
        revision: 0,
        room_id: "room-all",
        run_id: "run-1",
        status: "active",
        updated_at: stamp,
        ...overrides,
      };
      client.setQueryData(
        roomRunStatusesQueryKey("tenant-northstar", "room-all"),
        { livePublishers: 1, items: [runStatus] },
      );
      runtime.server.on(
        "GET",
        "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events",
        ({ query }) => ({
          has_more: false,
          items: event && query.get("after") === "0" ? [event] : [],
          published_through_ordinal: event?.event_ordinal ?? "0",
        }),
      );
      const view = render(
        <QueryClientProvider client={client}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <AgentLiveActivityPanelTab
                actorId="agent-codex"
                actorName="Codex"
                hidden={false}
                messagesRoomId="room-all"
                roomId="room-all"
                runId="run-1"
                tenantId="tenant-northstar"
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      expect(await screen.findByText(english)).toBeVisible();
      expect(screen.queryByText("No activity yet")).toBeNull();
      await setLanguage("zh-CN");
      expect(await screen.findByText(chinese)).toBeVisible();
      expect(screen.queryByText(panel.noActivityTitle)).toBeNull();
      if (runStatus.status === "active")
        expect(screen.getByTestId("activity-elapsed-bar")).toBeVisible();
      view.unmount();
      client.clear();
    },
  );

  it.each(["failed", "missing"] as const)(
    "pins the same decision wait for a Run with %s terminal events",
    async (outcome) => {
      await setLanguage("zh-CN");
      const runtime = createTestTeamHubRuntime();
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const agent = {
        display_name: "Codex",
        id: "agent-codex",
        kind: "agent" as const,
      };
      const runStatus: TeamHubRunStatus = {
        agent,
        created_at: stamp,
        updated_at: stamp,
        id: "run-1",
        replied: false,
        revision: outcome === "failed" ? 1 : 0,
        room_id: "room-all",
        run_id: "run-1",
        status: "aborted",
      };
      const message: TeamHubMessage = {
        id: "permission-card",
        tenant_id: "tenant-northstar",
        room_id: "room-all",
        author: { ...agent, tenant_id: "tenant-northstar" },
        message_kind: "conversation",
        created_at: stamp,
        raw_message: "",
        attachments: [],
        segments: [],
        card: {
          card_type: "personal_notice",
          intent: "decision_requested",
          version: 1,
          decision_id: "permission",
          kind: "computer_permission",
          status: "pending",
          title: "Permission",
          decision_owner: {
            id: "actor-jenny",
            display_name: "Jenny",
            kind: "human",
          },
          requester: agent,
          computer_permission: {
            computer_id: "computer-1",
            subject: "linger",
            permissions: ["accessibility"],
          },
        },
      };
      client.setQueryData(
        roomRunStatusesQueryKey("tenant-northstar", "room-all"),
        { livePublishers: 1, items: [runStatus] },
      );
      runtime.server.on(
        "GET",
        "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events",
        ({ query }) => ({
          has_more: false,
          items:
            outcome === "failed" && query.get("after") === "0"
              ? [
                  {
                    event_ordinal: "1",
                    segment_id: "segment",
                    event: {
                      type: "status.changed",
                      status: "stopped",
                      outcome: "failed",
                      failure: {
                        code: "execution_failed",
                        detail: "Raw failure diagnostic",
                      },
                    },
                  },
                ]
              : [],
          published_through_ordinal: outcome === "failed" ? "1" : "0",
        }),
      );
      const view = (createdAt: string) => (
        <QueryClientProvider client={client}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <AgentLiveActivityPanelTab
                actorId={agent.id}
                actorName={agent.display_name}
                currentActorId="actor-jenny"
                hidden={false}
                messages={[{ ...message, created_at: createdAt }]}
                messagesRoomId="room-all"
                roomId="room-all"
                runId="run-1"
                tenantId="tenant-northstar"
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );
      const { rerender } = render(view(stamp));
      const waiting = await screen.findByText(
        zhCN.runtimeStatus.waitingForDecision,
      );
      expect(waiting).toBeVisible();
      expect(waiting.firstElementChild).toHaveClass(
        "bg-app-warning",
        "motion-safe:animate-pulse",
      );
      expect(
        screen.queryByText(zhCN.runtimeStatus.failureExecutionFailed),
      ).toBeNull();
      expect(screen.queryByText(zhCN.runtimeStatus.runStopped)).toBeNull();

      rerender(view("2026-10-09T08:59:59Z"));
      expect(
        await screen.findByText(
          outcome === "failed"
            ? zhCN.runtimeStatus.failureExecutionFailed
            : zhCN.runtimeStatus.runStopped,
        ),
      ).toBeVisible();
      expect(
        screen.queryByText(zhCN.runtimeStatus.waitingForDecision),
      ).toBeNull();
    },
  );

  it("words a Task's activity panel in Chinese and dates it the Chinese way", async () => {
    await setLanguage("zh-CN");
    renderTaskPanel();

    const section = screen.getByRole("region", { name: panel.taskActivities });
    expect(
      await within(section).findByText(
        panel.taskNumber.replace("{number}", "17"),
      ),
    ).toBeVisible();
    expect(
      within(section).getByRole("heading", { name: "Check the workspace" }),
    ).toBeVisible();
    // Refreshing only reloads; it risks nothing, so it carries no marker.
    expect(
      within(section).getByRole("button", { name: panel.refreshTask }),
    ).not.toHaveAttribute("data-voice-risk");
    expect(
      await within(section).findByText(zhCN.runtimeStatus.taskStatusRunning),
    ).toBeVisible();
    expect(
      within(section).getByText(panel.attempt.replace("{number}", "2")),
    ).toBeVisible();
    expect(
      within(section).getByText(panel.updated.replace("{time}", zhTime(stamp))),
    ).toBeVisible();

    const tabs = within(section).getByRole("navigation", {
      name: panel.taskSections,
    });
    expect(
      within(tabs).getByRole("button", { name: panel.tabActivity }),
    ).toHaveAttribute("aria-current", "page");

    const runRow = await within(section).findByRole("button", {
      name: (name) =>
        name.includes("Codex") &&
        name.includes(
          panel.runStarted
            .replace("{time}", zhTime(stamp))
            .replace("{state}", panel.runWorking),
        ),
    });
    expect(
      within(runRow).getByRole("img", { name: panel.agentWorking }),
    ).toBeVisible();

    fireEvent.click(
      within(tabs).getByRole("button", { name: panel.tabDetails }),
    );
    await waitFor(() => expect(section).toHaveTextContent(panel.assignees));
    expect(section).toHaveTextContent(panel.unassigned);
    expect(section).toHaveTextContent(panel.priority);
    expect(section).toHaveTextContent(panel.execution);
    expect(
      within(section).getByRole("heading", { name: panel.description }),
    ).toBeVisible();
  });

  it("shows the Task room reply and elapsed time in the conversation fallback", async () => {
    renderTaskPanel("dialog");
    const dialog = await screen.findByRole("dialog", {
      name: "Check the workspace",
    });
    expect(
      await within(dialog).findByText("The workspace is ready."),
    ).toBeVisible();
    expect(within(dialog).getByTestId("activity-elapsed-bar")).toBeVisible();
    const working = within(dialog).getByRole("img", {
      name: "Agent working",
    });
    expect(working).toHaveClass("activity-shimmer");
    expect(working).toHaveTextContent("Working");
  });

  it("retries failed Task presentation events in the conversation dialog", async () => {
    await setLanguage("zh-CN");
    const readEvents = vi
      .fn()
      .mockReturnValueOnce(
        Response.json(
          { error: { code: "FORBIDDEN", message: "Could not read events" } },
          { status: 403 },
        ),
      )
      .mockReturnValue({
        has_more: false,
        items: [],
        published_through_ordinal: "0",
      });
    renderTaskPanel("dialog", { readEvents });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(panel.activityLoadFailed);
    fireEvent.click(
      within(alert).getByRole("button", { name: zhCN.common.retry }),
    );
    expect(
      await screen.findByRole("list", { name: zhCN.runtimeStatus.activityLog }),
    ).toBeVisible();
    expect(readEvents).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("pauses unmatched native calls in the Task conversation while approval is pending", async () => {
    renderTaskPanel("dialog", {
      executionStatus: "waiting_for_approval",
      nativeRecords: [
        codex(1, "tool_call", "response_item.function_call", {
          arguments: JSON.stringify({ cmd: "pnpm test" }),
          call_id: "pending-call",
          name: "exec_command",
          type: "function_call",
        }),
      ],
    });
    const dialog = screen.getByRole("dialog");
    expect(await within(dialog).findByText("Paused")).toBeVisible();
    expect(await within(dialog).findByTitle("Ran pnpm test")).toBeVisible();
    expect(dialog.querySelector(".activity-shimmer")).toBeNull();
    expect(
      within(dialog).queryByRole("img", { name: "Agent working" }),
    ).toBeNull();
  });

  it("localizes a composition in a Task activity panel with stripped content", async () => {
    await setLanguage("zh-CN");
    renderTaskPanel("panel", {
      readEvents: () => ({
        has_more: false,
        items: [
          {
            event_ordinal: "1",
            segment_id: "segment",
            event: {
              type: "activity.started",
              activity_id: "phase-read",
              kind: "tool",
              title: "compose_read",
            },
          },
        ],
        published_through_ordinal: "1",
      }),
    });
    expect(
      await screen.findByText(zhCN.runtimeStatus.preparingRead),
    ).toBeVisible();
  });

  it("keeps the paused Task run open without a live frontier in the activity panel", async () => {
    renderTaskPanel("panel", {
      executionStatus: "waiting_for_approval",
      readEvents: () => ({
        has_more: false,
        items: [
          {
            event_ordinal: "1",
            segment_id: "segment",
            event: {
              type: "activity.started",
              activity_id: "pending-call",
              kind: "command",
              title: "Shell",
            },
          },
        ],
        published_through_ordinal: "1",
      }),
    });
    const runRow = await screen.findByRole("button", { name: /Codex.*Paused/ });
    expect(runRow).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByText("Unconfirmed")).toBeVisible();
    expect(screen.queryByLabelText("In progress")).toBeNull();
    expect(runRow.querySelector(".activity-shimmer")).toBeNull();
  });

  it("words a native Run's failure in Chinese and keeps the wrapping command as written", async () => {
    await setLanguage("zh-CN");
    const command = "pnpm --filter @linger/web test src/i18n/catalog.test.ts";
    const records = [
      codex(1, "tool_call", "response_item.function_call", {
        arguments: JSON.stringify({ cmd: command }),
        call_id: "c1",
        name: "exec_command",
        type: "function_call",
      }),
      codex(2, "tool_result", "response_item.function_call_output", {
        call_id: "c1",
        is_error: true,
        output: "Command exited with code 1",
        type: "function_call_output",
      }),
    ];
    render(<RuntimeTrajectoryView live={false} records={records} />);

    expect(
      screen.getByRole("list", { name: zhCN.runtimeStatus.activityLog }),
    ).toBeInTheDocument();
    const ran = screen.getByTitle(
      run.ran.replace("<detail>{detail}</detail>", command),
    );
    fireEvent.click(ran);
    const card = screen.getByRole("region", { name: run.output });
    expect(within(card).getByTitle(command)).toHaveClass(
      "font-mono",
      "whitespace-pre-wrap",
    );
    expect(within(card).getAllByText(command)).toHaveLength(1);
    expect(within(card).getByText("Command exited with code 1")).toHaveClass(
      "text-app-activity-muted",
      "font-mono",
    );
    const failed = screen.getByText(zhCN.runtimeStatus.outcomeFailed);
    expect(ran.nextElementSibling).toBe(failed);
    expect(failed).toHaveClass(
      "bg-app-activity-hover",
      "text-app-activity-muted",
    );
  });

  it("titles an Agent's live activities in Chinese", async () => {
    await setLanguage("zh-CN");
    render(
      <AgentLiveActivities
        activities={[{ detail: "2m", id: "a1", label: "Reviewing notes" }]}
      />,
    );

    expect(
      screen.getByRole("heading", { name: zhCN.agentLiveActivities.title }),
    ).toBeVisible();
    expect(screen.getByText("Reviewing notes")).toBeVisible();
  });
});

function codex(
  ordinal: number,
  category: TeamHubMessageActivityRecord["category"],
  nativeType: string,
  payload: Record<string, unknown>,
): TeamHubMessageActivityRecord {
  return {
    category,
    native_record: { payload, type: nativeType.split(".")[0] },
    native_type: nativeType,
    ordinal,
    redacted_fields: [],
    tool_call_id: payload.call_id as string,
    ...(typeof payload.name === "string" ? { tool_name: payload.name } : {}),
    turn_id: "turn-codex",
  };
}
