import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  TeamHubMessage,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  buildActivityDisplayBlocks,
  projectRuntimeActivityPath,
  type RuntimeActivityPathItem,
} from "./runtime-activity-path";
import { ActivityMorphText } from "./runtime-activity-morph";
import {
  hasActivityDetails,
  displayActivityPath,
} from "./runtime-activity-details";
import { RuntimeActivityEntries } from "./runtime-activity-entries";
import type {
  RuntimeActivityEntry,
  RuntimeActivityPresentation,
} from "./runtime-presentation-events";
import { RuntimeActivityPath } from "./runtime-activity-path-view";

const worktreeHeader = "~/worktrees/my-branch/apps/web/package.json";
const worktreeFile = "/Users/alice" + worktreeHeader.slice(1);

describe("Runtime activity path", () => {
  afterEach(resetLanguageForTest);

  it("omits only succeeded composition from concise step counts", () => {
    const records: TeamHubRuntimePresentationEventRecord[] = [];
    for (const outcome of [
      "succeeded",
      "failed",
      "canceled",
      undefined,
    ] as const) {
      const activity_id = `phase-${outcome ?? "active"}`;
      records.push(
        record(String(records.length + 1), {
          type: "activity.started",
          activity_id,
          kind: "tool",
          title: "compose_read",
        }),
      );
      if (outcome)
        records.push(
          record(String(records.length + 1), {
            type: "activity.finished",
            activity_id,
            outcome,
          }),
        );
    }
    const items = projectRuntimeActivityPath(records);
    const ids = (includeIntermediate: boolean) =>
      buildActivityDisplayBlocks(items, {
        isRunActive: true,
        includeIntermediate,
      }).flatMap((block) =>
        block.kind === "action_cluster"
          ? block.steps.map((step) => step.id)
          : [],
      );
    expect(ids(false)).toEqual([
      "phase-failed",
      "phase-canceled",
      "phase-active",
    ]);
    expect(ids(true)).toEqual([
      "phase-failed",
      "phase-canceled",
      "phase-succeeded",
      "phase-active",
    ]);
  });

  it.each(["ended", "interrupted", "paused"] as const)(
    "stops unfinished tool and plan spinners when the Run Status is %s",
    (lifecycle) => {
      const records = [
        record("1", {
          type: "activity.started",
          activity_id: "command",
          kind: "command",
          title: "Checking workspace",
        }),
        record("2", {
          type: "plan.updated",
          steps: [{ content: "Review", status: "in_progress" }],
        }),
      ];
      const items = projectRuntimeActivityPath(records, new Map(), lifecycle);
      expect(items[0]).toMatchObject({ active: false, unconfirmed: true });
      expect(items[1]).toMatchObject({ steps: [{ status: "pending" }] });
      render(
        <RuntimeActivityPath
          records={records}
          lifecycle={lifecycle}
          embedded
        />,
      );
      expect(screen.queryByLabelText("In progress")).toBeNull();
      expect(screen.getByText("Unconfirmed")).toBeVisible();
    },
  );
  it("shows an interrupted Run as a stop and any other failure as an error", () => {
    const stopped = (code: "interrupted" | "timeout") =>
      projectRuntimeActivityPath(
        [
          record("1", {
            type: "status.changed",
            status: "stopped",
            outcome: "failed",
            failure: { code, runtime_type: "claude" },
          }),
        ],
        new Map(),
        "ended",
      );
    expect(stopped("interrupted")).toEqual([
      expect.objectContaining({ kind: "outcome", tone: "canceled" }),
    ]);
    expect(stopped("timeout")).toEqual([
      expect.objectContaining({ kind: "outcome", tone: "failed" }),
    ]);
  });
  it("names the cause and keeps the diagnostic and raw error collapsed under Technical details", () => {
    const detail =
      "Request timed out.: Connect Timeout Error (attempted address: 10.0.0.8:3425, timeout: 10000ms) (UND_ERR_CONNECT_TIMEOUT)";
    const { container } = render(
      <RuntimeActivityPath
        records={[
          record("1", {
            type: "status.changed",
            status: "stopped",
            outcome: "failed",
            failure: {
              code: "execution_failed",
              runtime_type: "pi",
              runtime_version: "1.5.2",
              detail,
            },
          }),
        ]}
        lifecycle="ended"
        embedded
      />,
    );
    expect(
      screen.getByText("Something went wrong in its AI app. Try again."),
    ).toBeVisible();
    const toggle = screen.getByRole("button", { name: "Technical details" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const panel = container.querySelector(
      `#${CSS.escape(toggle.getAttribute("aria-controls")!)}`,
    )!;
    expect(panel).toHaveAttribute("data-open", "false");
    expect(panel.querySelector("[inert]")).toContainElement(
      container.querySelector("[data-runtime-failure-detail]"),
    );

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(panel).toHaveAttribute("data-open", "true");
    expect(panel.querySelector("[inert]")).toBeNull();
    expect(
      container.querySelector("[data-runtime-failure-diagnostic]"),
    ).toHaveTextContent("pi 1.5.2 \u00b7 execution_failed");
    expect(
      container.querySelector("[data-runtime-failure-detail]"),
    ).toHaveTextContent(detail);
  });
  it.each([
    ["a canceled Run", { outcome: "canceled" as const }],
    [
      "an interrupted Run",
      {
        outcome: "failed" as const,
        failure: {
          code: "interrupted" as const,
          runtime_type: "claude" as const,
          detail: "stopped by restart",
        },
      },
    ],
  ])("offers no Technical details for %s", (_, outcome) => {
    render(
      <RuntimeActivityPath
        records={[
          record("1", {
            type: "status.changed",
            status: "stopped",
            ...outcome,
          }),
        ]}
        lifecycle="ended"
        embedded
      />,
    );
    expect(
      screen.queryByRole("button", { name: "Technical details" }),
    ).toBeNull();
  });
  it("renders redacted failure detail in Activity when present and omits the detail block when absent", () => {
    const detail =
      "FAILED_PRECONDITION (code 400): User location is not supported for the API use.";
    const { container, rerender } = render(
      <RuntimeActivityPath
        records={[
          record("1", {
            type: "status.changed",
            status: "stopped",
            outcome: "failed",
            failure: {
              code: "execution_failed",
              runtime_type: "antigravity",
              runtime_version: "1.5.16",
              detail,
            },
          }),
        ]}
        lifecycle="ended"
        embedded
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Technical details" }));
    expect(
      container.querySelector("[data-runtime-failure-detail]"),
    ).toHaveTextContent(detail);

    rerender(
      <RuntimeActivityPath
        records={[
          record("2", {
            type: "status.changed",
            status: "stopped",
            outcome: "failed",
            failure: {
              code: "execution_failed",
              runtime_type: "antigravity",
              runtime_version: "1.5.16",
            },
          }),
        ]}
        lifecycle="ended"
        embedded
      />,
    );
    expect(container.querySelector("[data-runtime-failure-detail]")).toBeNull();
  });
  it("renders BYOK API key guidance for byok_authentication_failed and preserves sign-in guidance for authentication_required", () => {
    const byokDetail =
      '401: {"type":"authentication_error","message":"missing or wrong API key"}';
    const { container, rerender } = render(
      <RuntimeActivityPath
        records={[
          record("1", {
            type: "status.changed",
            status: "stopped",
            outcome: "failed",
            failure: {
              code: "byok_authentication_failed",
              runtime_type: "pi",
              runtime_version: "1.5.2",
              detail: byokDetail,
            },
          }),
        ]}
        lifecycle="ended"
        embedded
      />,
    );
    expect(
      screen.getByText(
        "Its BYOK API key was rejected. Check Settings › Models.",
      ),
    ).toBeVisible();
    expect(
      screen.queryByText("Its AI app needs you to sign in again."),
    ).toBeNull();
    expect(
      container.querySelector("[data-runtime-failure-diagnostic]"),
    ).toHaveTextContent("pi 1.5.2 · byok_authentication_failed");
    expect(
      container.querySelector("[data-runtime-failure-detail]"),
    ).toHaveTextContent(byokDetail);

    rerender(
      <RuntimeActivityPath
        records={[
          record("2", {
            type: "status.changed",
            status: "stopped",
            outcome: "failed",
            failure: {
              code: "authentication_required",
              runtime_type: "codex",
              runtime_version: "0.170.0",
            },
          }),
        ]}
        lifecycle="ended"
        embedded
      />,
    );
    expect(
      screen.getByText("Its AI app needs you to sign in again."),
    ).toBeVisible();
    expect(
      screen.queryByText(
        "Its BYOK API key was rejected. Check Settings › Models.",
      ),
    ).toBeNull();
    expect(
      container.querySelector("[data-runtime-failure-diagnostic]"),
    ).toHaveTextContent("codex 0.170.0 · authentication_required");
  });
  it("keeps each Task step its own item whatever kind the Computer gave it", () => {
    const input = (command: string) => [
      {
        content: JSON.stringify({ command }),
        format: "json" as const,
        label: "Input",
      },
    ];
    const created = "workitem_0123456789abcdef0123456789abcdef";
    const receipt = (text: string) => [
      { content: text, format: "text" as const, label: "Output" },
    ];
    const items = projectRuntimeActivityPath([
      record("1", {
        activity_id: "create",
        content: input(
          'teamhub task create --name "Rivals" --requirement "Compare"',
        ),
        kind: "delegation",
        title: "Bash",
        type: "activity.started",
      }),
      record("2", {
        activity_id: "create",
        content: receipt(`Task created and running\nTask ID: ${created}`),
        outcome: "succeeded",
        type: "activity.finished",
      }),
      record("3", {
        activity_id: "send",
        content: input(
          'teamhub task send --task-id workitem_1 --message "Add pricing"',
        ),
        kind: "tool",
        title: "Bash",
        type: "activity.started",
      }),
      record("4", {
        activity_id: "check",
        content: input("teamhub task check"),
        kind: "tool",
        title: "Bash",
        type: "activity.started",
      }),
      record("5", {
        activity_id: "check",
        // A check lists many Tasks; none of them is the step's own.
        content: receipt(`Rivals ${created} running`),
        outcome: "succeeded",
        type: "activity.finished",
      }),
    ]);
    expect(items).toMatchObject([
      {
        active: false,
        command: { name: "Rivals", operation: "create" },
        kind: "task",
        taskId: created,
      },
      {
        active: true,
        command: { operation: "send" },
        kind: "task",
        taskId: "workitem_1",
      },
      { command: { operation: "check" }, kind: "task" },
    ]);
    expect(items[2]).not.toHaveProperty("taskId");
  });

  it.each(["canceled", "declined"] as const)(
    "preserves a %s Task operation and message write in concise activity",
    (outcome) => {
      const records = [
        record("1", {
          type: "activity.started",
          activity_id: "task",
          kind: "command",
          title: "Shell",
          content: [
            {
              format: "code",
              label: "Input",
              content: "teamhub task stop workitem_1",
            },
          ],
        }),
        record("2", {
          type: "activity.finished",
          activity_id: "task",
          outcome,
        }),
        record("3", {
          type: "activity.started",
          activity_id: "message",
          kind: "message",
          title: "Send",
        }),
        record("4", {
          type: "activity.finished",
          activity_id: "message",
          outcome,
        }),
        record("5", {
          type: "activity.started",
          activity_id: "sent",
          kind: "message",
          title: "Send",
        }),
        record("6", {
          type: "activity.finished",
          activity_id: "sent",
          outcome: "succeeded",
        }),
      ];
      const items = projectRuntimeActivityPath(records);
      expect(items[0]).toMatchObject({ kind: "task", outcome, active: false });
      expect(
        buildActivityDisplayBlocks(items, { isRunActive: false }),
      ).toMatchObject([
        { kind: "task", outcome },
        { kind: "action_cluster", steps: [{ id: "message", outcome }] },
      ]);
      const runtime = createTestTeamHubRuntime();
      render(
        <QueryClientProvider client={new QueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RuntimeActivityPath embedded lifecycle="ended" records={records} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      const send = screen.getByTitle("Message: Send");
      expect(send).toHaveClass("text-app-ink");
      expect(
        within(send).getByText("Sent update").nextElementSibling,
      ).toHaveTextContent(outcome === "canceled" ? "Canceled" : "Declined");
      expect(
        screen.getAllByText(outcome === "canceled" ? "Canceled" : "Declined", {
          selector: "span",
        }),
      ).toHaveLength(2);
    },
  );

  it("localizes standard block labels", async () => {
    await setLanguage("zh-CN");
    const m = zhCN.runtimeStatus;
    const labels = [
      ["iNpuT", m.blockInput],
      ["OuTPut", m.blockOutput],
      ["Command", m.toolCommand],
      ["Path", m.blockPath],
      ["File", m.blockFile],
      ["Query", m.blockQuery],
      ["URL", m.blockUrl],
      ["Patch", m.blockPatch],
      ["Diff", m.blockDiff],
      ["Plan", m.blockPlan],
      ["Result", m.blockResult],
      ["Response", m.blockResponse],
      ["Details", m.details],
      ["Arguments", m.blockArguments],
      ["Custom receipt", "Custom receipt"],
    ];
    render(
      <RuntimeActivityEntries
        title="Task step"
        tool="Task step"
        entries={[
          {
            type: "content",
            block: {
              label: "ERROR",
              format: "text",
              content: "Access refused",
            },
          },
          ...labels.map(([label], index) => ({
            type: "content" as const,
            block: {
              label,
              format: "text" as const,
              content: `payload ${index}`,
            },
          })),
          { type: "progress", detail: "Working" },
          { type: "progress", detail: "Custom progress" },
        ]}
      />,
    );
    for (const [, localized] of labels)
      expect(screen.getByText(localized!)).toBeVisible();
    expect(screen.queryByText(/^(?:Error|ERROR)$/)).toBeNull();
    for (const label of [
      "OuTPut",
      "Command",
      "Path",
      "File",
      "Result",
      "Response",
    ]) {
      const index = labels.findIndex(([name]) => name === label);
      expect(screen.getByText(`payload ${index}`).closest("pre")).toHaveClass(
        "font-mono",
        "text-[12px]",
        "leading-[1.65]",
      );
    }
    const error = screen.getByText("Access refused").closest("pre");
    expect(error).toHaveClass("font-mono", "text-[12px]", "leading-[1.65]");
    expect(error?.parentElement).toHaveClass("text-app-activity-muted");
    expect(screen.getByText(m.stateWorking)).toBeVisible();
    expect(screen.getByText("Custom progress")).toBeVisible();
    expect(screen.queryByText("Working")).toBeNull();
  });

  it.each(["en", "zh-CN"] as const)(
    "renders fixed progress labels and free-form notes in %s",
    async (language) => {
      await setLanguage(language);
      const m = zhCN.runtimeStatus;
      const notes = [
        ["Working", m.stateWorking],
        ["Receiving output", m.progressReceivingOutput],
        ["Applying patch", m.progressApplyingPatch],
        ["Running tool", m.progressRunningTool],
        ["Running delegated task", m.progressRunningDelegatedTask],
        ["Receiving output from build", "Receiving output from build"],
      ] as const;
      render(
        <RuntimeActivityEntries
          title="Task step"
          tool="Task step"
          entries={notes.map(([detail]) => ({ type: "progress", detail }))}
        />,
      );
      for (const [english, translated] of notes)
        expect(
          screen.getByText(language === "en" ? english : translated),
        ).toBeVisible();
    },
  );

  it.each(["card", "message"] as const)(
    "retains the identity of a %s even when its message is outside the loaded pages",
    async (outputKind) => {
      await setLanguage("zh-CN");
      const output = record("1", {
        type: "presentation.output_created",
        output_kind: outputKind,
        output_id: "separate-output-id",
        surface: "room_timeline",
      });
      const records = [
        outputKind === "message"
          ? { ...output, message_id: "unloaded-message" }
          : output,
      ];
      expect(projectRuntimeActivityPath(records)).toEqual([
        {
          key: "reply:separate-output-id",
          kind: "reply",
          outputId: "separate-output-id",
          outputKind,
          messageId:
            outputKind === "message"
              ? "unloaded-message"
              : "separate-output-id",
        },
      ]);
      const label =
        outputKind === "card"
          ? zhCN.runtimeStatus.sentCard
          : zhCN.runtimeStatus.preparedReply;
      const onSelectMessage = vi.fn();
      const view = render(<RuntimeActivityPath embedded records={records} />);
      expect(screen.getByText(label)).toBeVisible();
      expect(screen.queryByRole("button", { name: label })).toBeNull();

      view.rerender(
        <RuntimeActivityPath
          embedded
          records={records}
          onSelectMessage={onSelectMessage}
        />,
      );
      const button = screen.getByRole("button", { name: label });
      expect(button).toHaveClass("text-app-ink");
      expect(button).not.toHaveAttribute("aria-expanded");
      fireEvent.click(button);
      expect(onSelectMessage).toHaveBeenCalledExactlyOnceWith(
        outputKind === "message" ? "unloaded-message" : "separate-output-id",
        undefined,
      );
    },
  );

  it("shows an attachment-only output and opens the loaded reply directly from the timeline", () => {
    const records = [
      {
        ...record("1", {
          type: "presentation.output_created",
          output_kind: "message",
          output_id: "output",
          surface: "room_timeline",
        }),
        message_id: "file-message",
      },
    ];
    const message: TeamHubMessage = {
      id: "file-message",
      tenant_id: "tenant-1",
      room_id: "room-1",
      author: {
        id: "agent-1",
        tenant_id: "tenant-1",
        kind: "agent",
        display_name: "Codex",
      },
      created_at: "2026-10-09T09:00:00Z",
      message_kind: "conversation",
      raw_message: " ",
      segments: [],
      attachments: [
        {
          id: "attachment",
          document_id: "report",
          document_version_id: "report-v1",
          filename: "report_final.csv",
          media_type: "text/csv",
          size_bytes: 42,
          sha256: "report-digest",
          available: true,
        },
      ],
    };
    const onSelectMessage = vi.fn();
    const { rerender } = render(
      <RuntimeActivityPath embedded records={records} messages={[message]} />,
    );
    const file = screen.getByText("report_final.csv");
    expect(file).toBeVisible();
    expect(file.parentElement).toHaveClass("text-app-ink");
    expect(file.parentElement).toHaveTextContent("Prepared a reply");
    expect(
      screen.queryByRole("button", { name: "Prepared a reply" }),
    ).toBeNull();

    rerender(
      <RuntimeActivityPath
        embedded
        records={records}
        messages={[message]}
        onSelectMessage={onSelectMessage}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: /Prepared a reply.*report_final\.csv/,
      }),
    );
    expect(onSelectMessage).toHaveBeenCalledExactlyOnceWith(
      "file-message",
      "room-1",
    );

    rerender(
      <RuntimeActivityPath
        embedded
        records={records}
        messages={[
          {
            ...message,
            segments: [{ type: "text", content: "The report is ready." }],
          },
        ]}
        onSelectMessage={onSelectMessage}
      />,
    );
    expect(
      screen.queryByRole("button", { name: "Prepared a reply" }),
    ).toBeNull();
    expect(screen.getByText("The report is ready.")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Open reply in chat" }),
    ).toBeNull();
  });

  it("positions the viewport at the bottom of the latest activity without vertical guide lines", async () => {
    render(
      <RuntimeActivityPath
        records={[
          record("latest", {
            status: "thinking",
            title: "Latest activity",
            type: "status.changed",
          }),
        ]}
      />,
    );
    const list = screen.getByRole("list", { name: "Activity log" });
    expect(list.querySelector(".runtime-activity-step")).toBeNull();
    Object.defineProperties(list, {
      scrollHeight: { value: 1800, configurable: true },
      clientHeight: { value: 400, configurable: true },
    });
    const scrollTo = vi.fn();
    list.scrollTo = scrollTo;
    await waitFor(() =>
      expect(scrollTo).toHaveBeenCalledWith(
        expect.objectContaining({ top: 1400 }),
      ),
    );
  });

  it("shows the current plan and recent activity before older steps", () => {
    render(
      <RuntimeActivityPath
        records={[
          record("plan", {
            explanation: "Start with the highest-priority work",
            steps: [{ content: "Review the request", status: "in_progress" }],
            type: "plan.updated",
          }),
          ...Array.from({ length: 10 }, (_, index) =>
            record(String(index + 1), {
              status: "thinking" as const,
              title: `Activity ${index + 1}`,
              type: "status.changed" as const,
            }),
          ),
        ]}
      />,
    );

    expect(screen.getByText("Plan")).toBeVisible();
    expect(screen.getByText("Review the request")).toBeVisible();
    expect(screen.queryByText("Activity 1")).not.toBeInTheDocument();
    expect(screen.getByText("Activity 10")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Show all activity (2 more)" }),
    );
    expect(screen.getByText("Activity 1")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Show less activity" }),
    ).toBeVisible();
  });

  it("omits intermediate updates and old replies by default and reveals them via Show all activity", () => {
    render(
      <RuntimeActivityPath
        lifecycle="ended"
        messages={[
          {
            id: "reply-1",
            raw_message: "First reply",
          } as TeamHubMessage,
          {
            id: "reply-2",
            raw_message: "Final reply",
          } as TeamHubMessage,
        ]}
        records={[
          record("1", {
            activity_id: "send-1",
            kind: "message",
            title: "Bash",
            type: "activity.started",
          }),
          record("1b", {
            activity_id: "send-1",
            outcome: "succeeded",
            type: "activity.finished",
          }),
          record("2", {
            output_id: "reply-1",
            output_kind: "message",
            surface: "room_timeline",
            type: "presentation.output_created",
          }),
          record("3", {
            activity_id: "command-1",
            kind: "command",
            title: "exec_command",
            type: "activity.started",
          }),
          record("3b", {
            activity_id: "command-1",
            outcome: "succeeded",
            type: "activity.finished",
          }),
          record("4", {
            activity_id: "command-2",
            kind: "command",
            title: "exec_command",
            type: "activity.started",
          }),
          record("4b", {
            activity_id: "command-2",
            outcome: "succeeded",
            type: "activity.finished",
          }),
          record("5", {
            output_id: "reply-2",
            output_kind: "message",
            surface: "room_timeline",
            type: "presentation.output_created",
          }),
        ]}
      />,
    );

    expect(screen.queryByText("Sent update")).not.toBeInTheDocument();
    expect(screen.queryByText("First reply")).not.toBeInTheDocument();
    const clusterButton = screen.getByRole("button", {
      name: "Ran command · 2 steps",
    });
    expect(clusterButton).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Final reply")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Show all activity (2 more)" }),
    );
    expect(screen.getByText("Sent update").parentElement).toHaveClass(
      "text-app-ink",
    );
    expect(clusterButton).toHaveClass("text-app-activity-muted");
    expect(
      screen.queryByRole("button", { name: "Prepared a reply" }),
    ).toBeNull();
    expect(screen.getByText("First reply")).toBeInTheDocument();
  });

  it("uses distinct operation icons across folded steps once settled", () => {
    render(
      <RuntimeActivityPath
        lifecycle="ended"
        records={[
          record("1", {
            type: "activity.started",
            activity_id: "read",
            kind: "read",
            title: "Read",
          }),
          record("1b", {
            type: "activity.finished",
            activity_id: "read",
            outcome: "succeeded",
          }),
          record("2", {
            type: "activity.started",
            activity_id: "command",
            kind: "search",
            title: "exec_command",
            content: [
              {
                format: "json",
                label: "Input",
                content: JSON.stringify({ cmd: "rg needle src" }),
              },
            ],
          }),
          record("2b", {
            type: "activity.finished",
            activity_id: "command",
            outcome: "succeeded",
          }),
          record("3", {
            type: "activity.started",
            activity_id: "edit",
            kind: "file_change",
            title: "edit_file",
          }),
          record("3b", {
            type: "activity.finished",
            activity_id: "edit",
            outcome: "succeeded",
          }),
        ]}
      />,
    );
    const groupButton = screen.getByRole("button", {
      name: "Read files · 3 steps",
    });
    fireEvent.click(groupButton);
    const glyphs = ["Read file", "Search", "Edit files"].map(
      (label) => screen.getByLabelText(label).querySelector("svg")?.innerHTML,
    );
    expect(glyphs.every(Boolean)).toBe(true);
    expect(new Set(glyphs).size).toBe(3);
  });

  it("keeps a published Command block behind the step disclosure", () => {
    render(
      <RuntimeActivityPath
        lifecycle="ended"
        records={[
          record("1", {
            type: "activity.started",
            activity_id: "cmd",
            title: "Running a command",
            kind: "command",
            content: [
              {
                label: "Command",
                format: "code",
                content: "git status --short",
              },
            ],
          }),
          record("2", {
            type: "activity.finished",
            activity_id: "cmd",
            outcome: "succeeded",
          }),
        ]}
      />,
    );
    const toggle = screen.getByRole("button", { name: /Ran command/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const panel = document.getElementById(
      toggle.getAttribute("aria-controls")!,
    )!;
    expect(panel).toHaveAttribute("data-open", "false");
    expect(toggle.textContent).not.toContain("git status --short");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(panel).toHaveAttribute("data-open", "true");
    expect(within(panel).getByTitle("git status --short")).toHaveClass(
      "font-mono",
      "whitespace-pre-wrap",
    );
    expect(within(panel).getAllByText("git status --short")).toHaveLength(1);
  });

  it.each([
    ["response", "responding", "Typing"],
    ["response", "awaiting_model", "Waiting for model"],
    ["response", "prefilling_context", "Prefilling your context"],
    ["review", "permission_review", "Reviewing permission"],
    ["review", "stop_review", "Checking completion"],
    ["recovery", "context_compaction", "Compacting context"],
  ] as const)(
    "shows the live %s phase %s and reconciles its history",
    (kind, title, label) => {
      const records = [
        record("1", {
          type: "activity.started",
          activity_id: "phase-1",
          kind,
          title,
        }),
        record("2", {
          type: "activity.started",
          activity_id: "read",
          kind: "read",
          title: "Read",
        }),
      ];
      const { rerender } = render(
        <RuntimeActivityPath records={records} embedded />,
      );
      expect(screen.getByText(label)).toBeVisible();
      expect(projectRuntimeActivityPath(records).at(-1)).toMatchObject({
        kind: "phase",
        key: "phase-1",
      });
      const interrupted = projectRuntimeActivityPath(
        records,
        new Map(),
        "ended",
      );
      expect(interrupted.some((item) => item.kind === "phase")).toBe(false);
      if (kind === "recovery" || kind === "review") {
        expect(
          interrupted.flatMap((item) =>
            item.kind === "tool_calls" ? item.calls : [],
          ),
        ).toContainEqual(
          expect.objectContaining({
            id: "phase-1",
            active: false,
            unconfirmed: true,
          }),
        );
      }
      const finish = (outcome: "succeeded" | "declined") => [
        ...records,
        record("3", {
          type: "activity.finished",
          activity_id: "phase-1",
          outcome,
        }),
      ];
      rerender(
        <RuntimeActivityPath
          records={finish("succeeded")}
          lifecycle="ended"
          embedded
        />,
      );
      if (kind === "recovery") expect(screen.getByText(label)).toBeVisible();
      else expect(screen.queryByText(label)).toBeNull();
      if (title === "permission_review") {
        const blocks = buildActivityDisplayBlocks(
          projectRuntimeActivityPath(finish("declined")),
          { isRunActive: true },
        );
        expect(blocks).toContainEqual(
          expect.objectContaining({
            steps: expect.arrayContaining([
              expect.objectContaining({ id: "phase-1", outcome: "declined" }),
            ]),
          }),
        );
      }
      expect(
        projectRuntimeActivityPath(records).some(
          (item) => item.kind === "reply",
        ),
      ).toBe(false);
    },
  );

  it.each([
    ["awaiting_model", "Waiting for model"],
    ["prefilling_context", "Prefilling your context"],
    ["responding", "Typing"],
  ] as const)(
    "renders adverse %s outcomes in Sidebar history",
    (title, label) => {
      const started = record("1", {
        type: "activity.started",
        activity_id: "phase",
        kind: "response",
        title,
      });
      const { rerender } = render(
        <RuntimeActivityPath records={[started]} lifecycle="ended" embedded />,
      );
      expect(screen.queryByText(label)).toBeNull();
      for (const [outcome, outcomeLabel] of [
        ["failed", "Failed"],
        ["canceled", "Canceled"],
        ["declined", "Declined"],
      ] as const) {
        rerender(
          <RuntimeActivityPath
            records={[
              started,
              record("2", {
                type: "activity.finished",
                activity_id: "phase",
                outcome,
              }),
            ]}
            lifecycle="ended"
            embedded
          />,
        );
        const row = screen.getByText(label).parentElement!;
        const badge = within(row).getByText(outcomeLabel);
        expect(badge).toBeVisible();
        expect(badge).toHaveClass(
          "bg-app-activity-hover",
          "text-app-activity-muted",
        );
      }
    },
  );

  it("updates prefilling_context percentage in place without blur-morphing even after morph cleanup", () => {
    vi.useFakeTimers();
    try {
      const waiting = [
        record("1", {
          type: "activity.started",
          activity_id: "phase-wait",
          kind: "response",
          title: "awaiting_model",
        }),
      ];
      const prefillStart = [
        ...waiting,
        record("2", {
          type: "activity.finished",
          activity_id: "phase-wait",
          outcome: "succeeded",
        }),
        record("3", {
          type: "activity.started",
          activity_id: "phase-prefill",
          kind: "response",
          title: "prefilling_context",
          progress: { done: 200, total: 1000, cached: 50, percent: 20 },
        }),
      ];
      const { container, rerender } = render(
        <RuntimeActivityPath records={waiting} embedded />,
      );
      expect(screen.getByText("Waiting for model")).toBeVisible();

      rerender(<RuntimeActivityPath records={prefillStart} embedded />);
      expect(screen.getByText("Prefilling your context (20%)")).toBeVisible();
      expect(container.querySelector(".tabular-nums")).not.toBeNull();
      // Transition from Waiting for model into prefilling_context blur-morphs in place.
      expect(container.querySelector(".activity-morph-out")?.textContent).toBe(
        "Waiting for model",
      );
      expect(container.querySelector(".activity-morph-in")?.textContent).toBe(
        "Prefilling your context (20%)",
      );

      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(container.querySelector(".activity-morph-out")).toBeNull();

      const prefillUpdated = [
        ...prefillStart,
        record("4", {
          type: "activity.updated",
          activity_id: "phase-prefill",
          detail: "Working",
          progress: { done: 720, total: 1000, cached: 50, percent: 72 },
        }),
      ];
      rerender(<RuntimeActivityPath records={prefillUpdated} embedded />);
      expect(screen.getByText("Prefilling your context (72%)")).toBeVisible();
      expect(container.querySelector(".activity-morph-out")).toBeNull();
      expect(container.querySelector(".activity-morph-in")).toBeNull();

      // Finishing prefilling_context into Thinking blur-morphs cleanly without hard swap.
      const thinkingRecords = [
        ...prefillUpdated,
        record("5", {
          type: "activity.finished",
          activity_id: "phase-prefill",
          outcome: "succeeded",
        }),
        record("6", {
          type: "status.changed",
          status: "thinking",
        }),
      ];
      rerender(<RuntimeActivityPath records={thinkingRecords} embedded />);
      expect(screen.getByText("Thinking")).toBeVisible();
      expect(container.querySelector(".activity-morph-out")?.textContent).toBe(
        "Prefilling your context (72%)",
      );
      expect(container.querySelector(".activity-morph-in")?.textContent).toBe(
        "Thinking",
      );
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(container.querySelector(".activity-morph-out")).toBeNull();

      // Transitioning into Responding also blur-morphs cleanly.
      const respondingRecords = [
        ...thinkingRecords,
        record("7", {
          type: "activity.started",
          activity_id: "phase-responding",
          kind: "response",
          title: "responding",
        }),
      ];
      rerender(<RuntimeActivityPath records={respondingRecords} embedded />);
      expect(screen.getByText("Typing")).toBeVisible();
      expect(container.querySelector(".activity-morph-out")?.textContent).toBe(
        "Thinking",
      );
      expect(container.querySelector(".activity-morph-in")?.textContent).toBe(
        "Typing",
      );

      // Directly verify ActivityMorphText preserves morphKey across the 340ms
      // cleanup timer after morphing from awaiting_model into prefilling_context.
      const morph = render(
        <ActivityMorphText shimmer text="Waiting for model" />,
      );
      morph.rerender(
        <ActivityMorphText
          morphKey="prefilling_context:phase-prefill"
          shimmer
          text="Prefilling your context (20%)"
        />,
      );
      expect(
        morph.container.querySelector(".activity-morph-out"),
      ).not.toBeNull();
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(morph.container.querySelector(".activity-morph-out")).toBeNull();

      morph.rerender(
        <ActivityMorphText
          morphKey="prefilling_context:phase-prefill"
          shimmer
          text="Prefilling your context (72%)"
        />,
      );
      expect(morph.container.textContent).toBe("Prefilling your context (72%)");
      expect(morph.container.querySelector(".activity-morph-out")).toBeNull();
      expect(morph.container.querySelector(".activity-morph-in")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the live status row mounted across split snapshots and earlier-history toggles", () => {
    vi.useFakeTimers();
    try {
      const priorThoughts = Array.from({ length: 11 }, (_, idx) =>
        record(String(idx + 1), {
          type: "status.changed",
          status: "thinking",
          title: `Step ${idx + 1}`,
        }),
      );
      const baseWait = [
        ...priorThoughts,
        record("12", {
          type: "activity.started",
          activity_id: "phase-wait",
          kind: "response",
          title: "awaiting_model",
        }),
      ];
      const { container, rerender } = render(
        <RuntimeActivityPath
          records={baseWait}
          emptyLiveStatus="Working"
          embedded
        />,
      );
      const list = screen.getByRole("list", { name: "Activity log" });
      const liveRow = list.lastElementChild;
      expect(liveRow).toHaveTextContent("Waiting for model");
      // 1 Show-all button + 7 recent thoughts + 1 trailing live row = 9 list items, 4 hidden.
      expect(list.children).toHaveLength(9);
      expect(
        screen.getByRole("button", { name: "Show all activity (4 more)" }),
      ).toBeVisible();

      // Split snapshot 1: awaiting_model finishes before prefilling_context arrives.
      // History budget stays identical (no extra visible thought, no hidden-count churn).
      const splitBeforePrefill = [
        ...baseWait,
        record("13", {
          type: "activity.finished",
          activity_id: "phase-wait",
          outcome: "succeeded",
        }),
      ];
      rerender(
        <RuntimeActivityPath
          records={splitBeforePrefill}
          emptyLiveStatus="Working"
          embedded
        />,
      );
      expect(list.lastElementChild).toBe(liveRow);
      expect(screen.getByText("Working")).toBeVisible();
      expect(list.children).toHaveLength(9);
      expect(
        screen.getByRole("button", { name: "Show all activity (4 more)" }),
      ).toBeVisible();

      // Prefilling arrives in the next snapshot: same live row morphs cleanly.
      const prefillStart = [
        ...splitBeforePrefill,
        record("14", {
          type: "activity.started",
          activity_id: "phase-prefill",
          kind: "response",
          title: "prefilling_context",
          progress: { done: 2000, total: 10000, percent: 20 },
        }),
      ];
      rerender(
        <RuntimeActivityPath
          records={prefillStart}
          emptyLiveStatus="Working"
          embedded
        />,
      );
      expect(list.lastElementChild).toBe(liveRow);
      expect(screen.getByText("Prefilling your context (20%)")).toBeVisible();
      expect(list.children).toHaveLength(9);
      expect(
        screen.getByRole("button", { name: "Show all activity (4 more)" }),
      ).toBeVisible();
      act(() => {
        vi.advanceTimersByTime(400);
      });

      // Expanding earlier activity shifts visible block count from 8 to 12+,
      // yet the live prefill row must stay mounted without interrupting in-place updates.
      fireEvent.click(
        screen.getByRole("button", { name: "Show all activity (4 more)" }),
      );
      expect(list.lastElementChild).toBe(liveRow);

      const prefillTick = [
        ...prefillStart,
        record("15", {
          type: "activity.updated",
          activity_id: "phase-prefill",
          detail: "Working",
          progress: { done: 6500, total: 10000, percent: 65 },
        }),
      ];
      rerender(
        <RuntimeActivityPath
          records={prefillTick}
          emptyLiveStatus="Working"
          embedded
        />,
      );
      expect(list.lastElementChild).toBe(liveRow);
      expect(screen.getByText("Prefilling your context (65%)")).toBeVisible();
      expect(container.querySelector(".activity-morph-out")).toBeNull();

      // Split snapshot 2: prefilling_context finishes before Thinking arrives.
      const splitAfterPrefill = [
        ...prefillTick,
        record("16", {
          type: "activity.finished",
          activity_id: "phase-prefill",
          outcome: "succeeded",
        }),
      ];
      rerender(
        <RuntimeActivityPath
          records={splitAfterPrefill}
          emptyLiveStatus="Working"
          embedded
        />,
      );
      expect(list.lastElementChild).toBe(liveRow);
      expect(screen.getByText("Working")).toBeVisible();

      rerender(
        <RuntimeActivityPath
          records={[
            ...splitAfterPrefill,
            record("17", { type: "status.changed", status: "thinking" }),
          ]}
          emptyLiveStatus="Working"
          embedded
        />,
      );
      expect(list.lastElementChild).toBe(liveRow);
      expect(screen.getByText("Thinking")).toBeVisible();

      // Boundary check: with exactly 8 prior thoughts, Show all activity (1 more)
      // stays visible across Waiting -> Working fallback -> Prefilling without flickering.
      const exactEight = Array.from({ length: 8 }, (_, idx) =>
        record(String(idx + 1), {
          type: "status.changed",
          status: "thinking",
          title: `Boundary ${idx + 1}`,
        }),
      );
      const boundaryWait = [
        ...exactEight,
        record("9", {
          type: "activity.started",
          activity_id: "phase-b-wait",
          kind: "response",
          title: "awaiting_model",
        }),
      ];
      const boundary = render(
        <RuntimeActivityPath
          records={boundaryWait}
          emptyLiveStatus="Working"
          embedded
        />,
      );
      expect(
        within(boundary.container).getByRole("button", {
          name: "Show all activity (1 more)",
        }),
      ).toBeVisible();
      boundary.rerender(
        <RuntimeActivityPath
          records={[
            ...boundaryWait,
            record("10", {
              type: "activity.finished",
              activity_id: "phase-b-wait",
              outcome: "succeeded",
            }),
          ]}
          emptyLiveStatus="Working"
          embedded
        />,
      );
      expect(
        within(boundary.container).getByRole("button", {
          name: "Show all activity (1 more)",
        }),
      ).toBeVisible();
      boundary.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("omits fallback Working notice when expanding earlier history reveals an active message activity", () => {
    const records: TeamHubRuntimePresentationEventRecord[] = [
      record("1", {
        type: "activity.started",
        activity_id: "msg-live",
        kind: "message",
        title: "teamhub_post_message",
      }),
    ];

    render(
      <RuntimeActivityPath
        lifecycle="active"
        records={records}
        emptyLiveStatus="Working"
        embedded
      />,
    );

    // Concise view hides intermediate message steps and displays the fallback live notice.
    expect(screen.getByText("Working")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Show all activity (1 more)" }),
    );
    // Expanded view shows the live message step itself without duplicating Working.
    expect(screen.getByText("Sending update")).toBeVisible();
    expect(screen.queryByText("Working")).toBeNull();
  });

  it("keeps failed and canceled prefilling_context histories free of intermediate percentage messages in en and zh-CN", async () => {
    for (const locale of ["en", "zh-CN"] as const) {
      await setLanguage(locale);
      for (const outcome of ["failed", "canceled"] as const) {
        const records = [
          record("1", {
            type: "activity.started",
            activity_id: "phase-prefill",
            kind: "response",
            title: "prefilling_context",
            progress: { done: 450, total: 1000, percent: 45 },
          }),
          record("2", {
            type: "activity.updated",
            activity_id: "phase-prefill",
            detail: "Working",
            progress: { done: 650, total: 1000, percent: 65 },
          }),
          record("3", {
            type: "activity.updated",
            activity_id: "phase-prefill",
            detail: "Prefilling context (79%)",
            progress: { done: 790, total: 1000, percent: 79 },
          }),
          record("4", {
            type: "activity.finished",
            activity_id: "phase-prefill",
            outcome,
          }),
        ];
        const items = projectRuntimeActivityPath(records, new Map(), "ended");
        const call = items
          .flatMap((item) => (item.kind === "tool_calls" ? item.calls : []))
          .find((entry) => entry.id === "phase-prefill");
        expect(call).toBeDefined();
        expect(call?.entries).toEqual([]);
        const { unmount } = render(
          <RuntimeActivityPath records={records} lifecycle="ended" embedded />,
        );
        const expectedLabel =
          locale === "zh-CN"
            ? zhCN.runtimeStatus.prefillingContext
            : "Prefilling your context";
        expect(screen.getByText(expectedLabel)).toBeVisible();
        expect(screen.queryByRole("button")).toBeNull();
        expect(screen.queryByText(/Prefilling context \(/)).toBeNull();
        unmount();
      }
    }
  });

  it("shows each public thinking title and skips response composition", () => {
    const items = projectRuntimeActivityPath([
      record("1", {
        type: "status.changed",
        status: "thinking",
        title: "Plan the reply",
      }),
      record("2", {
        type: "activity.started",
        activity_id: "search-1",
        kind: "search",
        title: "Reviewing release risks",
      }),
      record("3", {
        type: "activity.started",
        activity_id: "tool-1",
        kind: "tool",
        title: "get_room",
      }),
      record("4", {
        type: "activity.started",
        activity_id: "reply-1",
        kind: "response",
        title: "Composing a response",
        content: [
          {
            content: "Generating response text",
            format: "text",
            label: "Progress",
          },
        ],
      }),
    ]);

    expect(items).toEqual([
      {
        active: false,
        kind: "thinking",
        key: "thinking:1",
        title: "Plan the reply",
      },
      {
        calls: [
          {
            active: true,
            entries: [],
            id: "search-1",
            kind: "search",
            name: "Reviewing release risks",
          },
          {
            active: true,
            entries: [],
            id: "tool-1",
            kind: "tool",
            name: "get_room",
          },
        ],
        kind: "tool_calls",
        key: "tools:search-1",
      },
    ]);
    expect(JSON.stringify(items)).not.toContain("Composing a response");
  });

  it("omits thinking with no public title", () => {
    expect(
      projectRuntimeActivityPath([
        record("1", { type: "status.changed", status: "thinking" }),
        record("2", {
          type: "activity.started",
          activity_id: "tool-1",
          kind: "tool",
          title: "get_room",
        }),
      ]),
    ).toEqual([
      {
        calls: [
          {
            active: true,
            entries: [],
            id: "tool-1",
            kind: "tool",
            name: "get_room",
          },
        ],
        kind: "tool_calls",
        key: "tools:tool-1",
      },
    ]);
  });

  it("relays consecutive live tools in one blur-morph line and collapses them once settled", async () => {
    const records = [
      record("1", {
        type: "status.changed",
        status: "thinking",
        title: "Check the Room members first",
      }),
      record("2", {
        type: "activity.started",
        activity_id: "command-1",
        content: [
          {
            content: "/bin/zsh -lc 'cat ~/.env'",
            format: "code",
            label: "COMMAND",
          },
        ],
        kind: "command",
        title: "exec_command",
      }),
      record("2b", {
        type: "activity.finished",
        activity_id: "command-1",
        outcome: "succeeded",
      }),
      record("3", {
        type: "activity.started",
        activity_id: "tool-1",
        content: [{ content: '{"id":"room"}', format: "json", label: "Input" }],
        kind: "tool",
        title: "get_room",
      }),
      record("3b", {
        type: "activity.finished",
        activity_id: "tool-1",
        outcome: "succeeded",
      }),
      record("4", {
        type: "activity.started",
        activity_id: "tool-2",
        kind: "tool",
        title: "list_members",
      }),
    ];

    const { rerender, container } = render(
      <RuntimeActivityPath lifecycle="active" records={records} />,
    );

    expect(screen.getByRole("list", { name: "Activity log" })).toBeVisible();
    expect(
      await screen.findByText("Check the Room members first"),
    ).toBeVisible();
    // While live, consecutive tools stay on one single in-place morph line.
    const liveRow = container.querySelector('[data-activity-live="true"]')!;
    expect(liveRow).not.toBeNull();
    const liveButton = liveRow.querySelector("button")!;
    expect(liveButton.textContent).toContain("List members");
    expect(liveButton.textContent).not.toContain("cat ~/.env");
    expect(liveButton).toHaveAttribute("aria-expanded", "false");
    expect(
      document.getElementById(liveButton.getAttribute("aria-controls")!),
    ).toHaveAttribute("data-open", "false");
    expect(screen.queryByText(/Working through/)).not.toBeInTheDocument();

    // Once settled, the cluster folds into one summary row and opens in 2 levels.
    rerender(
      <RuntimeActivityPath
        lifecycle="ended"
        records={[
          ...records,
          record("5", {
            type: "activity.finished",
            activity_id: "tool-2",
            outcome: "succeeded",
          }),
        ]}
      />,
    );
    const foldToggle = screen.getByRole("button", {
      name: "Ran command · 3 steps",
    });
    expect(foldToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(foldToggle);
    expect(foldToggle).toHaveAttribute("aria-expanded", "true");

    const getRoomBtn = screen.getByRole("button", { name: /Get room/ });
    expect(getRoomBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(getRoomBtn);
    expect(getRoomBtn).toHaveAttribute("aria-expanded", "true");
    expect(
      document.getElementById(getRoomBtn.getAttribute("aria-controls")!),
    ).toHaveAttribute("data-open", "true");
    // Step with no details renders statically without a chevron button.
    expect(screen.queryByRole("button", { name: /List members/ })).toBeNull();
    expect(screen.getByText("List members")).toBeVisible();
  });

  it("shows a failure chip on an empty step and keeps protocol-only completed steps static", () => {
    const privateInput = {
      content: JSON.stringify({
        status_steps: ["Looking at a window"],
        status_actions: [{ id: "read_file" }],
      }),
      format: "json" as const,
      label: "iNpUt",
    };
    expect(hasActivityDetails([{ type: "content", block: privateInput }])).toBe(
      false,
    );

    const { container } = render(
      <RuntimeActivityPath
        lifecycle="ended"
        records={[
          record("1", {
            type: "activity.started",
            activity_id: "launch",
            kind: "tool",
            title: "mcp__computer__launch_app",
          }),
          record("2", {
            type: "activity.finished",
            activity_id: "launch",
            outcome: "failed",
          }),
          record("3", {
            type: "activity.started",
            activity_id: "read",
            kind: "tool",
            title: "mcp__computer__get_window_state",
            content: [privateInput],
          }),
          record("4", {
            type: "activity.finished",
            activity_id: "read",
            outcome: "succeeded",
          }),
        ]}
      />,
    );

    expect(screen.queryByRole("button", { name: /Launch app/ })).toBeNull();
    const launch = screen.getByText("Launch app");
    const failed = screen.getByText("Failed");
    expect(launch.nextElementSibling).toBe(failed);
    expect(failed).toHaveClass(
      "bg-app-activity-hover",
      "text-app-activity-muted",
    );
    expect(
      within(launch.parentElement!)
        .getByRole("img")
        .closest(".text-app-activity-muted"),
    ).toBe(launch.parentElement);
    expect(screen.queryByRole("region")).toBeNull();

    expect(
      screen.queryByRole("button", { name: /Get window state/ }),
    ).toBeNull();
    expect(screen.getByText("Get window state")).toBeVisible();
    expect(container).not.toHaveTextContent(
      /status_steps|status_actions|Succeeded/,
    );
  });

  it.each([
    [worktreeFile, worktreeHeader],
    ["/Users/alice/Desktop/notes.md", "~/Desktop/notes.md"],
    ["/Users/alice/.config/linger/config.json", "~/.config/linger/config.json"],
    [
      "/Users/alice/worktrees/my-branch/src/app.ts",
      "~/worktrees/my-branch/src/app.ts",
    ],
    ["/home/alice/project/src/app.ts", "~/project/src/app.ts"],
    [
      String.raw`C:\Users\alice\project\src\app.ts`,
      String.raw`~\project\src\app.ts`,
    ],
    [
      String.raw`C:\repos\worktrees\linger\branch\src\app.ts`,
      String.raw`C:\repos\worktrees\linger\branch\src\app.ts`,
    ],
    [
      "/workspace/docs/strategy-and-analysis.md",
      "/workspace/docs/strategy-and-analysis.md",
    ],
    ["/etc/hosts", "/etc/hosts"],
    ["/nonexistent-whi1442-v3-check", "/nonexistent-whi1442-v3-check"],
    ["apps/web/package.json", "apps/web/package.json"],
    ["docs/guide.md", "docs/guide.md"],
  ])("displays %s as %s", (raw, display) => {
    expect(displayActivityPath(raw)).toBe(display);
  });

  it("does not expand a step with no renderable content or progress", () => {
    expect(hasActivityDetails([])).toBe(false);
    expect(
      hasActivityDetails([
        {
          type: "content",
          block: { label: "Error", format: "text", content: "\n " },
        },
        {
          type: "content",
          block: {
            label: "Input",
            format: "json",
            content: '{"status_actions":[',
          },
        },
        { type: "progress", detail: " " },
      ]),
    ).toBe(false);
  });

  it.each([
    { kind: "read", input: { path: worktreeFile }, expandable: false },
    { kind: "read", input: { cmd: `cat ${worktreeFile}` }, expandable: false },
    {
      kind: "read",
      input: { paths: [worktreeFile, "docs/guide.md"] },
      expandable: true,
    },
    {
      kind: "command",
      input: { cmd: "git status --short" },
      expandable: false,
    },
    {
      kind: "search",
      input: { command: "ls /tmp", path: "/tmp", duration_ms: 42 },
      expandable: false,
    },
    {
      kind: "tool",
      input: { cmd: "pwd", paths: ["/tmp"], yield_time_ms: 20 },
      expandable: false,
    },
    { kind: "search", input: { query: "Q3 report" }, expandable: true },
    { kind: "browse", input: { url: "https://example.com" }, expandable: true },
    {
      kind: "file_change",
      input: { paths: ["docs/guide.md"] },
      expandable: true,
    },
    { kind: "tool", input: { role: "button", name: "Save" }, expandable: true },
  ] satisfies {
    kind: RuntimeActivityPresentation["kind"];
    input: Record<string, unknown>;
    expandable: boolean;
  }[])(
    "gives input-only $kind steps the expected disclosure for $input",
    ({ kind, input, expandable }) => {
      const entry = {
        type: "content",
        block: {
          label: "Input",
          format: "json",
          content: JSON.stringify(input),
        },
      } satisfies RuntimeActivityEntry;
      expect(hasActivityDetails([entry], kind)).toBe(expandable);
      expect(
        hasActivityDetails(
          [entry, { type: "progress", detail: "Working" }],
          kind,
        ),
      ).toBe(true);
      for (const label of [
        "Output",
        "Error",
        "Diff",
        "Patch",
        "Result",
        "Response",
        "Plan",
      ]) {
        expect(
          hasActivityDetails(
            [
              entry,
              {
                type: "content",
                block: { label, format: "text", content: "Published detail" },
              },
            ],
            kind,
          ),
        ).toBe(true);
      }
    },
  );

  it.each([
    {
      kind: "read",
      input: { cmd: `cat ${worktreeFile}`, path: worktreeFile },
      name: "Read package.json",
      tooltip: worktreeFile,
    },
    {
      kind: "command",
      input: {
        cmd: "git status --short",
        path: "/tmp",
        status_actions: [{ id: "git_check_changes" }],
      },
      name: "Checked changes",
      tooltip: "git status --short",
    },
  ] as const)(
    "keeps $name quiet with its full tooltip",
    ({ kind, input, name, tooltip }) => {
      const started = record("1", {
        type: "activity.started",
        activity_id: "quiet",
        kind,
        title: "exec_command",
        content: [
          { label: "Input", format: "json", content: JSON.stringify(input) },
        ],
      });
      const { rerender } = render(
        <RuntimeActivityPath lifecycle="active" records={[started]} />,
      );
      const live = screen.getByLabelText("In progress").closest("button");
      expect(live).toBeDisabled();
      expect(live).not.toHaveAttribute("aria-expanded");

      rerender(
        <RuntimeActivityPath
          lifecycle="ended"
          records={[
            started,
            record("2", {
              type: "activity.finished",
              activity_id: "quiet",
              outcome: "succeeded",
            }),
          ]}
        />,
      );
      expect(within(screen.getByTitle(tooltip)).getByText(name)).toBeVisible();
      expect(screen.queryByRole("button", { name })).toBeNull();
      expect(screen.queryByRole("region", { name: /details/ })).toBeNull();
    },
  );

  it("shows a failed step's error inside its pure white card after its input", () => {
    render(
      <RuntimeActivityPath
        records={[
          record("1", {
            type: "activity.started",
            activity_id: "key",
            kind: "tool",
            title: "mcp__computer__press_key",
            content: [
              {
                content: JSON.stringify({ key: "return" }),
                format: "json",
                label: "Input",
              },
            ],
          }),
          record("2", {
            type: "activity.finished",
            activity_id: "key",
            outcome: "failed",
            content: [
              {
                content: "COMPUTER_KEYS_REFUSED: no focused window",
                format: "text",
                label: "Error",
              },
            ],
          }),
        ]}
      />,
    );

    const stepButton = screen.getByRole("button", { name: /Press key/ });
    fireEvent.click(stepButton);
    const details = screen.getByLabelText(
      "Tool: mcp__computer__press_key details",
    );
    expect(details).toBeVisible();
    expect(details.textContent).toMatch(
      /Press key.*Key.*return.*COMPUTER_KEYS_REFUSED: no focused window/,
    );
    expect(within(stepButton).getByText("Failed")).toHaveClass(
      "text-app-activity-muted",
    );
    expect(details).not.toHaveTextContent(/mcp__|Input|Error|Failed/);
  });

  it.each([
    [
      { file_path: worktreeFile, cmd: `cat ${worktreeFile}` },
      worktreeFile,
      worktreeHeader,
      undefined,
    ],
    [
      { file_path: "docs/guide.md" },
      "docs/guide.md",
      "docs/guide.md",
      undefined,
    ],
    [
      { paths: ["apps/web/package.json", "docs/guide.md"] },
      "apps/web/package.json",
      "apps/web/package.json",
      "apps/web/package.json\ndocs/guide.md",
    ],
    [
      { cmd: "cat apps/web/package.json" },
      "cat apps/web/package.json",
      "cat apps/web/package.json",
      undefined,
    ],
    [
      { command: "sed -n '1,20p' docs/guide.md" },
      "sed -n '1,20p' docs/guide.md",
      "sed -n '1,20p' docs/guide.md",
      undefined,
    ],
  ])(
    "shows the read input %j once unless it lists multiple paths",
    (input, tooltip, header, body) => {
      const { container } = render(
        <RuntimeActivityEntries
          entries={[
            {
              type: "content",
              block: {
                content: JSON.stringify(input),
                format: "json",
                label: "Input",
              },
            },
          ]}
          kind="read"
          outcome="succeeded"
          title="Read file"
          tool="read_file"
        />,
      );
      const heading = screen.getByTitle(tooltip);
      expect(heading).toHaveClass("font-mono");
      expect(heading).toHaveTextContent(header);
      expect(container.querySelector("pre code")?.textContent).toBe(body);
      expect(container).not.toHaveTextContent(/Input|Succeeded|\{/);
    },
  );

  it("preserves protocol-like text inside commands, errors, and progress", () => {
    const command = `echo '{"status_actions":[]}'`;
    const error = "status_title: unexpected";
    const progress = "status_steps: checking the output";
    const entries: RuntimeActivityEntry[] = [
      {
        type: "content",
        block: {
          content: JSON.stringify({ command, status_title: "Private title" }),
          format: "json",
          label: "Input",
        },
      },
      {
        type: "content",
        block: { content: error, format: "text", label: "Error" },
      },
      { type: "progress", detail: progress },
    ];
    expect(hasActivityDetails(entries.slice(1, 2), "command")).toBe(true);
    expect(hasActivityDetails(entries.slice(2), "command")).toBe(true);
    render(
      <RuntimeActivityEntries
        entries={entries}
        kind="command"
        title="Run command"
        tool="exec_command"
      />,
    );
    const card = screen.getByRole("region");
    expect(within(card).getByText(command)).toBeVisible();
    expect(within(card).getByText(error)).toBeVisible();
    expect(within(card).getByText(progress)).toBeVisible();
    expect(card).not.toHaveTextContent("Private title");
  });

  it("shows patch colors and counts beside the path and keeps malformed public details readable", () => {
    render(
      <RuntimeActivityEntries
        entries={[
          {
            type: "content",
            block: {
              content: '{"TargetFile":"docs/guide.md"}',
              format: "json",
            },
          },
          {
            type: "content",
            block: {
              content: "-old line\n+new line",
              format: "code",
              label: "Patch",
            },
          },
          {
            type: "content",
            block: {
              content: "Truncated output:",
              format: "json",
              label: "Output",
            },
          },
          {
            type: "content",
            block: {
              content: '{"status_actions":[',
              format: "json",
              label: "Input",
            },
          },
        ]}
        kind="file_change"
        outcome="succeeded"
        title="Edit file"
        tool="apply_patch"
      />,
    );
    const card = screen.getByRole("region");
    expect(
      within(card).getByTitle("docs/guide.md").nextElementSibling,
    ).toHaveTextContent("+1-1");
    expect(within(card).getByText("-old line")).toHaveClass(
      "text-app-activity-diff-del",
    );
    expect(within(card).getByText("+new line")).toHaveClass(
      "text-app-activity-diff-add",
    );
    expect(
      within(card).getByText("Truncated output:", { selector: "code" }),
    ).toBeVisible();
    expect(card).not.toHaveTextContent(/TargetFile|status_actions|Succeeded/);
  });

  it.each(["search", "tool", "file_change", "read"] as const)(
    "uses the actual shell command as the %s card header when it describes the input",
    (kind) => {
      const command = "ls /nonexistent-whi1442-v3-check";
      const error = "ls: no such file or directory";
      const input =
        kind === "read"
          ? { cmd: command }
          : {
              cmd: command,
              paths: ["/workspace"],
              TargetFile: "/workspace/notes.md",
              duration_ms: 120,
              yield_time_ms: 100,
            };
      render(
        <RuntimeActivityEntries
          title="Shell call"
          tool="exec_command"
          kind={kind}
          entries={[
            {
              type: "content",
              block: {
                label: "Input",
                format: "json",
                content: JSON.stringify(input),
              },
            },
            {
              type: "content",
              block: { label: "Error", format: "text", content: error },
            },
          ]}
        />,
      );
      const card = screen.getByRole("region");
      expect(within(card).getAllByText(command)).toHaveLength(1);
      expect(within(card).getByTitle(command)).toHaveClass(
        "font-mono",
        "whitespace-pre-wrap",
        "break-words",
      );
      expect(card.querySelector("pre")?.textContent).toBe(error);
      expect(card).not.toHaveTextContent(
        /Exec command|\/workspace|Duration|Yield time|Error/,
      );
      expect(within(card).getByRole("button", { name: "Copy" })).toBeVisible();
    },
  );

  it("folds muted thinking at two lines and shows the full published reply directly in ink", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly callback: ResizeObserverCallback) {}
        observe(target: Element) {
          this.callback(
            [
              {
                target,
                contentRect: { height: 60, width: 320 },
              } as ResizeObserverEntry,
            ],
            this,
          );
        }
        disconnect() {}
        unobserve() {}
      },
    );
    const title =
      "First stage narrative paragraph.\nSecond line of full narrative. "
        .repeat(3)
        .trim();
    const reply = "Final conclusion.".repeat(20);
    render(
      <RuntimeActivityPath
        lifecycle="ended"
        messages={[
          {
            id: "message-1",
            raw_message: reply,
          } as TeamHubMessage,
        ]}
        records={[
          record("1", {
            status: "thinking",
            title,
            type: "status.changed",
          }),
          record("2", {
            output_id: "message-1",
            output_kind: "message",
            surface: "room_timeline",
            type: "presentation.output_created",
          }),
        ]}
      />,
    );

    const thought = screen
      .getByText(/Second line of full narrative/)
      .closest("li")!;
    expect(thought).toHaveClass(
      "text-xs",
      "leading-5",
      "text-app-activity-muted",
    );
    expect(thought).not.toHaveClass("text-app-ink");
    expect(thought).not.toHaveClass("text-[15px]");
    expect(thought.querySelector("svg")).toHaveAttribute("width", "14");
    const more = await within(thought).findByRole("button", {
      name: "Show more",
    });
    const region = document.getElementById(more.getAttribute("aria-controls")!);
    expect(region?.style.maxHeight).toContain("2.5rem");
    fireEvent.click(more);
    const less = within(thought).getByRole("button", { name: "Show less" });
    expect(less).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(less);
    expect(more).toHaveAttribute("aria-expanded", "false");

    const output = screen.getByText(reply).closest(".message-markdown")!;
    expect(output).toBeVisible();
    expect(output).toHaveAttribute("data-variant", "activity-output");
    const row = output.parentElement!;
    expect(row.tagName).toBe("LI");
    expect(row).toHaveClass(
      "text-app-ink",
      "text-[15px]",
      "leading-[1.66]",
      "tracking-[-0.005em]",
    );
    expect(within(row).queryByRole("button")).toBeNull();
    expect(row.querySelector("section, [data-open]")).toBeNull();
  });

  it("shows all Markdown response paragraphs and list items without clipping", () => {
    const body = "**Done**\n\n- First item\n- Second item\n- Third item";
    render(
      <RuntimeActivityPath
        lifecycle="ended"
        messages={[{ id: "short-reply", raw_message: body } as TeamHubMessage]}
        records={[
          record("1", {
            type: "presentation.output_created",
            output_kind: "message",
            output_id: "short-reply",
            surface: "room_timeline",
          }),
        ]}
      />,
    );
    expect(screen.getByText("Done").tagName).toBe("STRONG");
    expect(screen.getByText("Third item").tagName).toBe("LI");
    expect(
      screen.queryByRole("button", { name: "Show more" }),
    ).not.toBeInTheDocument();
  });

  it("renders the response entry with the shared Markdown message renderer", async () => {
    render(
      <RuntimeActivityPath
        lifecycle="ended"
        messages={[
          {
            id: "message-markdown",
            raw_message: "Check complete: **fixed**.",
          } as TeamHubMessage,
        ]}
        records={[
          record("1", {
            output_id: "message-markdown",
            output_kind: "message",
            surface: "room_timeline",
            type: "presentation.output_created",
          }),
        ]}
      />,
    );

    expect(screen.getByText("fixed").tagName).toBe("STRONG");
  });

  it("renders the elapsed anchor with live shimmer and freezes on completion, plus scroll-to-bottom FAB", () => {
    const startIso = "2026-12-09T10:00:00Z";
    const endIso = "2026-12-09T10:00:21Z";
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T10:00:08Z"));
    try {
      const { rerender } = render(
        <RuntimeActivityPath
          lifecycle="active"
          records={[
            record("1", {
              status: "thinking",
              title: "Drafting deck outline",
              type: "status.changed",
            }),
          ]}
          startedAt={startIso}
        />,
      );

      const elapsed = screen.getByTestId("activity-elapsed-bar");
      expect(
        screen.getByText("Drafting deck outline").querySelector(".town-caret"),
      ).not.toBeNull();
      expect(elapsed).toHaveTextContent("Working for 8s");
      expect(elapsed.querySelector(".activity-shimmer")).not.toBeNull();

      act(() => {
        vi.advanceTimersByTime(3000);
      });
      expect(elapsed).toHaveTextContent("Working for 11s");

      rerender(
        <RuntimeActivityPath
          lifecycle="ended"
          records={[
            record("1", {
              status: "thinking",
              title: "Drafting deck outline",
              type: "status.changed",
            }),
          ]}
          startedAt={startIso}
          updatedAt={endIso}
        />,
      );
      expect(
        screen.getByText("Drafting deck outline").querySelector(".town-caret"),
      ).toBeNull();
      expect(elapsed).toHaveTextContent("Worked for 21s");
      expect(elapsed.querySelector(".activity-shimmer")).toBeNull();

      const list = screen.getByRole("list", { name: "Activity log" });
      const scrollTo = vi.fn();
      list.scrollTo = scrollTo;
      Object.defineProperties(list, {
        scrollHeight: { value: 1200, configurable: true },
        clientHeight: { value: 400, configurable: true },
        scrollTop: { value: 200, configurable: true, writable: true },
      });
      fireEvent.scroll(list);

      const fab = screen.getByTestId("activity-scroll-to-bottom");
      expect(fab).not.toHaveAttribute("aria-hidden");
      fireEvent.click(fab);
      expect(scrollTo).toHaveBeenCalledWith(
        expect.objectContaining({ top: 800 }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("copies clean input and output and keeps search details read-only", async () => {
    const command =
      "pnpm --filter @linger/web test src/i18n/catalog.test.ts\npnpm typecheck";
    const commandOutput = "12 passed";
    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
      writable: true,
    });
    try {
      render(
        <RuntimeActivityPath
          lifecycle="ended"
          records={[
            record("1", {
              type: "activity.started",
              activity_id: "read-1",
              kind: "read",
              title: "read_file",
              content: [
                {
                  format: "json",
                  label: "Input",
                  content: JSON.stringify({
                    file_path: worktreeFile,
                    cmd: `cat ${worktreeFile}`,
                  }),
                },
              ],
            }),
            record("1b", {
              type: "activity.finished",
              activity_id: "read-1",
              outcome: "failed",
              content: [
                {
                  format: "text",
                  label: "Error",
                  content: "ENOENT: file not found",
                },
              ],
            }),
            record("2", {
              type: "activity.started",
              activity_id: "del-1",
              kind: "delegation",
              title: "invoke_subagent",
              content: [
                {
                  format: "json",
                  label: "Input",
                  content: JSON.stringify({ role: "Researcher" }),
                },
              ],
            }),
            record("2b", {
              type: "activity.finished",
              activity_id: "del-1",
              outcome: "failed",
              content: [
                {
                  format: "text",
                  label: "Error",
                  content: "Subagent quota exceeded",
                },
              ],
            }),
            record("3", {
              type: "activity.started",
              activity_id: "search-1",
              kind: "search",
              title: "web_search",
              content: [
                {
                  format: "json",
                  label: "Input",
                  content: JSON.stringify({ query: "Q3 report" }),
                },
              ],
            }),
            record("3b", {
              type: "activity.finished",
              activity_id: "search-1",
              outcome: "succeeded",
            }),
            record("4", {
              type: "activity.started",
              activity_id: "cmd-1",
              kind: "command",
              title: "exec_command",
              content: [
                {
                  format: "json",
                  label: "iNpUt",
                  content: JSON.stringify({
                    command,
                    duration_ms: 42,
                    yield_time_ms: 20,
                    path: "/workspace",
                    paths: ["/workspace/extra"],
                    status_title: "Private command title",
                    status_steps: ["Private step"],
                    status_actions: [{ id: "git_check_changes" }],
                  }),
                },
              ],
            }),
            record("4b", {
              type: "activity.finished",
              activity_id: "cmd-1",
              outcome: "succeeded",
              content: [
                { format: "text", label: "Output", content: commandOutput },
              ],
            }),
          ]}
        />,
      );

      fireEvent.click(
        screen.getByRole("button", {
          name: /Read package\.json/,
        }),
      );
      const readSection = screen.getByLabelText("Read file: read_file details");
      const readHeader = within(readSection).getByTitle(worktreeFile);
      expect(readHeader).toHaveClass("font-mono");
      expect(readHeader).toHaveTextContent(worktreeHeader);
      expect(readSection).not.toHaveTextContent(
        /Input|file_path|Failed|Error|\bcat\b|\{/,
      );
      expect(readSection.querySelector("pre code")?.textContent).toBe(
        "ENOENT: file not found",
      );

      // Copy succeeds -> shows Copied
      fireEvent.click(
        within(readSection).getByRole("button", { name: "Copy" }),
      );
      await waitFor(() =>
        expect(
          within(readSection).getByRole("button", { name: "Copied" }),
        ).toBeVisible(),
      );
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenLastCalledWith(
        worktreeFile + "\n\nENOENT: file not found",
      );

      // Failed delegation surfaces Error block rather than hiding it
      fireEvent.click(
        screen.getByRole("button", { name: /Delegated subtask/ }),
      );
      const delSection = screen.getByLabelText(
        "Agent collaboration: invoke_subagent details",
      );
      expect(
        within(delSection).getByText("Subagent quota exceeded").closest("pre")
          ?.parentElement,
      ).toHaveClass("text-app-activity-muted");

      const groupBtn = screen.getByRole("button", {
        name: /Searched.*2 steps/,
      });
      fireEvent.click(groupBtn);
      const groupPanel = document.getElementById(
        groupBtn.getAttribute("aria-controls")!,
      )!;

      // Search card omits copy button
      fireEvent.click(
        within(groupPanel).getByRole("button", { name: /Searched/ }),
      );
      const searchSection = screen.getByLabelText("Search: web_search details");
      expect(within(searchSection).getByTitle("Q3 report")).not.toHaveClass(
        "font-mono",
      );
      expect(within(searchSection).getAllByText("Q3 report")).toHaveLength(1);
      expect(within(searchSection).queryByText("Query")).toBeNull();
      expect(
        within(searchSection).queryByRole("button", { name: "Copy" }),
      ).toBeNull();

      fireEvent.click(
        within(groupPanel).getByRole("button", {
          name: /Private command title/,
        }),
      );
      const commandSection = screen.getByRole("region", {
        name: "Command: exec_command details",
      });
      const commandHeader = within(commandSection).getByTitle(command, {
        normalizer: (text) => text,
      });
      expect(commandHeader.textContent).toBe(command);
      expect(commandHeader).toHaveClass(
        "font-mono",
        "whitespace-pre-wrap",
        "break-words",
      );
      expect(commandSection).toHaveClass("text-app-activity-muted");
      expect(commandHeader).not.toHaveClass("truncate");
      const commandBody = commandSection.querySelector("pre code");
      expect(commandBody?.textContent).toBe(commandOutput);
      expect(commandSection).not.toHaveTextContent(
        /Input|\/workspace|Duration|Yield time|status_title|status_steps|status_actions|Private|Succeeded|\u6210\u529f|\u5df2\u5b8c\u6210/,
      );
      const copyCommand = within(commandSection).getByRole("button", {
        name: "Copy",
      });
      expect(copyCommand).toHaveClass("shrink-0");
      expect(copyCommand.parentElement).toHaveClass(
        "min-h-10",
        "items-start",
        "justify-between",
      );
      fireEvent.click(copyCommand);
      await waitFor(() =>
        expect(writeText).toHaveBeenLastCalledWith(
          `${command}\n\n${commandOutput}`,
        ),
      );
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, "clipboard", originalClipboard);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
    }
  });

  it("keeps live shimmer intact across blur-morph transitions and separates settled/failed prefixes from active steps", () => {
    const { rerender, container } = render(
      <RuntimeActivityPath
        lifecycle="active"
        records={[
          record("1", {
            type: "activity.started",
            activity_id: "cmd-1",
            kind: "command",
            title: "exec_command",
          }),
        ]}
      />,
    );
    expect(
      container.querySelector('[data-activity-live="true"]'),
    ).not.toBeNull();

    // Same-cluster relay (step 1 succeeds -> step 2 active): morph-in sits on
    // outer span while shimmer sits on inner span so shimmer stays alive.
    rerender(
      <RuntimeActivityPath
        lifecycle="active"
        records={[
          record("1", {
            type: "activity.started",
            activity_id: "cmd-1",
            kind: "command",
            title: "exec_command",
          }),
          record("1b", {
            type: "activity.finished",
            activity_id: "cmd-1",
            outcome: "succeeded",
          }),
          record("2", {
            type: "activity.started",
            activity_id: "read-1",
            kind: "read",
            title: "read_file",
          }),
        ]}
      />,
    );
    const live = container.querySelector('[data-activity-live="true"]')!;
    expect(live).not.toBeNull();
    const morphIn = live.querySelector(".activity-morph-in");
    expect(morphIn).not.toBeNull();
    expect(morphIn).not.toHaveClass("activity-shimmer");
    expect(morphIn?.querySelector(".activity-shimmer")).toHaveTextContent(
      "Reading files",
    );

    // Earlier failed step splits into a settled block ahead of the active step.
    rerender(
      <RuntimeActivityPath
        lifecycle="active"
        records={[
          record("1", {
            type: "activity.started",
            activity_id: "cmd-1",
            kind: "command",
            title: "exec_command",
          }),
          record("1b", {
            type: "activity.finished",
            activity_id: "cmd-1",
            outcome: "failed",
          }),
          record("2", {
            type: "activity.started",
            activity_id: "read-1",
            kind: "read",
            title: "read_file",
          }),
        ]}
      />,
    );
    const settled = screen.getByText("Ran command");
    expect(settled.nextElementSibling).toHaveTextContent("Failed");
    expect(settled.closest("button")).toBeNull();
    expect(
      container.querySelector('[data-activity-live="true"]'),
    ).toHaveTextContent("Reading files");

    // The frontier stays mounted between tools, with no running indication.
    rerender(
      <RuntimeActivityPath
        lifecycle="active"
        records={[
          record("1", {
            type: "activity.started",
            activity_id: "cmd-1",
            kind: "command",
            title: "exec_command",
          }),
          record("1b", {
            type: "activity.finished",
            activity_id: "cmd-1",
            outcome: "succeeded",
          }),
        ]}
      />,
    );
    expect(container.querySelector('[data-activity-live="true"]')).toBe(live);
    expect(live.querySelector(".activity-shimmer")).toBeNull();
    expect(screen.queryByLabelText("In progress")).toBeNull();
  });

  it.each(["failed", "canceled", "declined"] as const)(
    "shows a %s sibling above the running tool",
    (outcome) => {
      const { startTool, finishTool } = toolWave();
      const records = [
        startTool("alpha"),
        startTool("beta"),
        finishTool("beta", outcome),
      ];
      const { rerender } = render(
        <RuntimeActivityPath embedded records={records} />,
      );
      const log = screen.getByRole("list", { name: "Activity log" });
      const [settled, frontier] = Array.from(log.children);
      expect(settled).toHaveTextContent(new RegExp(`beta.*${outcome}`, "i"));
      expect(within(settled as HTMLElement).queryByRole("button")).toBeNull();
      expect(
        within(settled as HTMLElement).getByText(new RegExp(outcome, "i")),
      ).toHaveClass("bg-app-activity-hover", "text-app-activity-muted");
      expect(frontier?.querySelector(".activity-shimmer")).toHaveTextContent(
        /alpha/i,
      );

      rerender(
        <RuntimeActivityPath
          embedded
          records={[...records, startTool("gamma"), finishTool("gamma")]}
        />,
      );
      expect(log.lastElementChild).toBe(frontier);
      fireEvent.click(within(frontier as HTMLElement).getByRole("button"));
      const history = within(frontier as HTMLElement).getByRole("list");
      expect(
        within(history)
          .getAllByRole("listitem")
          .map((item) => item.textContent),
      ).toEqual(["Alpha", "Gamma"]);
    },
  );

  it("shows the latest running tool and keeps its accordion mounted through reverse completions", () => {
    const { startTool, finishTool } = toolWave();
    const records = ["alpha", "beta", "gamma"].map(startTool);
    const { rerender } = render(
      <RuntimeActivityPath embedded records={records} />,
    );
    const log = screen.getByRole("list", { name: "Activity log" });
    const row = log.lastElementChild!;
    const toggle = within(log).getByRole("button");
    expect(toggle.querySelector(".activity-shimmer")).toHaveTextContent(
      "Gamma",
    );
    expect(toggle).toHaveTextContent("3 steps in progress");
    fireEvent.click(toggle);

    function update(event: TeamHubRuntimePresentationEventRecord) {
      records.push(event);
      rerender(<RuntimeActivityPath embedded records={[...records]} />);
      expect(row).toBe(log.lastElementChild);
      expect(row.firstElementChild).toBe(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "true");
    }

    update(finishTool("gamma"));
    expect(toggle.querySelector(".activity-shimmer")).toHaveTextContent("Beta");
    expect(toggle).toHaveTextContent("2 steps in progress");
    update(finishTool("beta"));
    expect(toggle.querySelector(".activity-shimmer")).toHaveTextContent(
      "Alpha",
    );
    expect(toggle).not.toHaveTextContent("steps in progress");
    update(finishTool("alpha"));
    expect(toggle.querySelector(".activity-shimmer")).toBeNull();
    expect(within(toggle).queryByLabelText("In progress")).toBeNull();
    update(startTool("delta"));
    expect(toggle.querySelector(".activity-shimmer")).toHaveTextContent(
      "Delta",
    );
    expect(within(toggle).getByLabelText("In progress")).toBeVisible();
    rerender(
      <RuntimeActivityPath embedded lifecycle="paused" records={records} />,
    );
    expect(log.querySelector("[data-activity-live]")).toBeNull();
  });

  it("keeps succeeded composition only at the live handoff and shows Working after a phase settles", () => {
    const { next, startTool, finishTool } = toolWave();
    const handoff = [
      next({
        type: "activity.started",
        activity_id: "phase-edit",
        kind: "tool",
        title: "compose_file_change",
      }),
      finishTool("phase-edit"),
    ];
    const view = (
      records: TeamHubRuntimePresentationEventRecord[],
      lifecycle: "active" | "ended" = "active",
    ) => (
      <RuntimeActivityPath
        embedded
        emptyLiveStatus="Working"
        records={records}
        lifecycle={lifecycle}
      />
    );
    const { rerender } = render(view(handoff));
    const log = screen.getByRole("list", { name: "Activity log" });
    expect(log.lastElementChild).toHaveTextContent("Preparing file edit");
    expect(within(log).queryByText("Working")).toBeNull();
    rerender(view(handoff, "ended"));
    expect(within(log).queryByText("Preparing file edit")).toBeNull();

    const writing = [...handoff, startTool("write")];
    rerender(view(writing));
    expect(
      log.lastElementChild?.querySelector(".activity-shimmer"),
    ).toHaveTextContent("Write");
    const waiting = [
      ...writing,
      finishTool("write"),
      next({
        type: "activity.started",
        activity_id: "wait",
        kind: "response",
        title: "awaiting_model",
      }),
    ];
    rerender(view(waiting));
    expect(log.lastElementChild).toHaveTextContent("Waiting for model");
    expect(within(log).queryByText("Working")).toBeNull();
    const gap = [...waiting, finishTool("wait")];
    rerender(view(gap));
    expect(log.lastElementChild).toHaveTextContent("Working");
    expect(within(log).getByText("Write")).toBeVisible();
    rerender(view(gap, "ended"));
    expect(within(log).queryByText("Working")).toBeNull();
  });

  it("keeps the frontier identity when its first composition step is filtered on success", () => {
    const { startTool, finishTool } = toolWave();
    const records = [startTool("phase-compose"), startTool("alpha")];
    const { rerender } = render(
      <RuntimeActivityPath embedded records={records} />,
    );
    const row = screen
      .getByRole("button", { name: /2 steps in progress/ })
      .closest("li");
    rerender(
      <RuntimeActivityPath
        embedded
        records={[...records, finishTool("phase-compose")]}
      />,
    );
    const next = screen.getByRole("button", { name: /In progress.*Alpha/ });
    expect(next.closest("li")).toBe(row);
    expect(next.querySelector(".activity-shimmer")).toHaveTextContent("Alpha");
  });

  it.each([
    { kind: "thinking", key: "thought", title: "Look closer", active: true },
    {
      kind: "reply",
      key: "reply",
      messageId: "message",
      outputId: "output",
      outputKind: "message",
    },
    {
      kind: "task",
      key: "task",
      command: { operation: "check" },
      active: true,
    },
    { kind: "plan", key: "plan", steps: [] },
    { kind: "status_notice", key: "notice", stateKind: "queued", active: true },
    {
      kind: "phase",
      key: "phase",
      activity: {
        activityId: "phase",
        kind: "review",
        title: "permission_review",
      },
    },
  ] satisfies RuntimeActivityPathItem[])(
    "seals a clean frontier at a $kind boundary while preserving unfinished tools",
    (beat) => {
      const { startTool, finishTool } = toolWave();
      const running = projectRuntimeActivityPath([startTool("alpha")]);
      const settled = projectRuntimeActivityPath([
        startTool("alpha"),
        finishTool("alpha"),
      ]);
      const options = { isRunActive: true };
      expect(buildActivityDisplayBlocks(settled, options)).toMatchObject([
        { live: true },
      ]);
      expect(
        buildActivityDisplayBlocks(settled, { isRunActive: false }),
      ).toMatchObject([{ live: false }]);
      expect(
        buildActivityDisplayBlocks([...settled, beat], options),
      ).toMatchObject([{ live: false }, beat]);
      expect(
        buildActivityDisplayBlocks([...running, beat], options),
      ).toMatchObject([
        { live: true, steps: [{ id: "alpha", active: true }] },
        beat,
      ]);
    },
  );

  it("preserves hidden message and reply boundaries when grouping compact activity", () => {
    const { startTool, finishTool, next } = toolWave();
    const reply = (id: string) =>
      next({
        type: "presentation.output_created",
        output_id: id,
        output_kind: "message",
        surface: "room_timeline",
      });
    const message = () =>
      next({
        type: "activity.started",
        activity_id: "send",
        kind: "message",
        title: "Send",
      });
    const records = [
      startTool("alpha"),
      finishTool("alpha"),
      message(),
      finishTool("send"),
    ];
    const compact = () =>
      buildActivityDisplayBlocks(projectRuntimeActivityPath(records), {
        isRunActive: true,
      });
    expect(compact()).toMatchObject([
      { live: false, steps: [{ id: "alpha" }] },
    ]);
    records.push(
      startTool("beta"),
      reply("first"),
      startTool("gamma"),
      finishTool("gamma"),
      reply("last"),
    );
    expect(compact()).toMatchObject([
      { live: false, steps: [{ id: "alpha" }] },
      { live: true, steps: [{ id: "beta" }] },
      { live: false, steps: [{ id: "gamma" }] },
      { kind: "reply", messageId: "last" },
    ]);
  });

  it.each(["notice", "phase", "revised plan"] as const)(
    "starts a new tool wave after the %s leaves the frontier",
    (beat) => {
      const { startTool, finishTool, next } = toolWave();
      const plan = () =>
        next({
          type: "plan.updated",
          steps: [{ content: "Check", status: "pending" }],
        });
      const records = beat === "revised plan" ? [plan()] : [];
      records.push(startTool("alpha"), finishTool("alpha"));
      if (beat === "notice") {
        records.push(next({ type: "status.changed", status: "queued" }));
      } else if (beat === "phase") {
        records.push(
          next({
            type: "activity.started",
            activity_id: "response",
            kind: "response",
            title: "responding",
          }),
          finishTool("response"),
        );
      } else {
        records.push(plan());
      }
      records.push(startTool("beta"));
      const blocks = buildActivityDisplayBlocks(
        projectRuntimeActivityPath(records),
        { isRunActive: true },
      );
      expect(
        blocks.filter((block) => block.kind === "action_cluster"),
      ).toMatchObject([
        { live: false, steps: [{ id: "alpha" }] },
        { live: true, steps: [{ id: "beta" }] },
      ]);
    },
  );

  it("keeps a running tool and its failed sibling visible beyond the recent history limit", () => {
    const { startTool, finishTool, next } = toolWave();
    const records = [
      startTool("alpha"),
      startTool("beta"),
      finishTool("beta", "failed"),
    ];
    for (let i = 1; i <= 10; i++)
      records.push(
        next({
          type: "status.changed",
          status: "thinking",
          title: `Narrative ${i}`,
        }),
      );
    render(<RuntimeActivityPath embedded records={records} />);
    const beta = screen.getByText("Beta");
    expect(beta).toBeVisible();
    expect(beta.nextElementSibling).toHaveTextContent("Failed");
    expect(beta.nextElementSibling).toHaveClass(
      "bg-app-activity-hover",
      "text-app-activity-muted",
    );
    expect(
      screen
        .getByRole("button", { name: /In progress.*Alpha/ })
        .querySelector(".activity-shimmer"),
    ).toHaveTextContent("Alpha");
  });

  it("keeps a failed Task command visible beyond the recent history limit", () => {
    const { next, finishTool } = toolWave();
    const records = [
      next({
        type: "activity.started",
        activity_id: "task",
        kind: "command",
        title: "Shell",
        content: [
          { format: "code", label: "Input", content: "teamhub task check" },
        ],
      }),
      finishTool("task", "failed"),
      ...Array.from({ length: 12 }, (_, index) =>
        next({
          type: "status.changed",
          status: "thinking",
          title: `Narrative ${index}`,
        }),
      ),
    ];
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={createTestTeamHubRuntime()}>
          <RuntimeActivityPath embedded records={records} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByText("Failed")).toBeVisible();
    expect(screen.queryByText("Narrative 0")).not.toBeInTheDocument();
  });

  it("keeps thinking text after later working and command events", () => {
    const items = projectRuntimeActivityPath([
      record("1", {
        type: "status.changed",
        status: "thinking",
        title: "Inspect the previous peer skill and current runtime settings",
      }),
      record("2", { type: "status.changed", status: "working" }),
      record("3", {
        type: "activity.started",
        activity_id: "command-1",
        content: [
          {
            content: "/bin/zsh -lc 'cat .agents/skills/agent-worker/SKILL.md'",
            format: "code",
            label: "COMMAND",
          },
        ],
        kind: "command",
        title: "Running a command",
      }),
      record("4", { type: "status.changed", status: "working" }),
      record("5", {
        type: "activity.started",
        activity_id: "command-2",
        content: [
          {
            content: "/bin/zsh -lc 'cat playground/agent.json'",
            format: "code",
            label: "COMMAND",
          },
        ],
        kind: "command",
        title: "Running a command",
      }),
      record("6", {
        type: "status.changed",
        status: "thinking",
        title: "Next I will search matching skills",
      }),
      record("7", {
        type: "activity.started",
        activity_id: "tool-1",
        kind: "tool",
        title: "skill_search",
      }),
    ]);

    expect(items).toEqual([
      {
        active: false,
        kind: "thinking",
        key: "thinking:1",
        title: "Inspect the previous peer skill and current runtime settings",
      },
      {
        active: true,
        entries: [
          {
            block: {
              content:
                "/bin/zsh -lc 'cat .agents/skills/agent-worker/SKILL.md'",
              format: "code",
              label: "COMMAND",
            },
            type: "content",
          },
        ],
        key: "command-1",
        kind: "command",
        name: "/bin/zsh -lc 'cat .agents/skills/agent-worker/SKILL.md'",
        title: "Running a command",
      },
      {
        active: true,
        entries: [
          {
            block: {
              content: "/bin/zsh -lc 'cat playground/agent.json'",
              format: "code",
              label: "COMMAND",
            },
            type: "content",
          },
        ],
        key: "command-2",
        kind: "command",
        name: "/bin/zsh -lc 'cat playground/agent.json'",
        title: "Running a command",
      },
      {
        active: false,
        kind: "thinking",
        key: "thinking:6",
        title: "Next I will search matching skills",
      },
      {
        calls: [
          {
            active: true,
            entries: [],
            id: "tool-1",
            kind: "tool",
            name: "skill_search",
          },
        ],
        kind: "tool_calls",
        key: "tools:tool-1",
      },
    ]);
  });

  it("keeps every distinct thinking title from status changes", () => {
    expect(
      projectRuntimeActivityPath([
        record("1", {
          status: "thinking",
          title: "First look at the files",
          type: "status.changed",
        }),
        record("2", {
          status: "thinking",
          title: "The schema does not match the form",
          type: "status.changed",
        }),
        record("3", {
          status: "queued",
          title: "Waiting for the Room",
          type: "status.changed",
        }),
      ]).map((item) => (item.kind === "thinking" ? item.title : item.kind)),
    ).toEqual([
      "First look at the files",
      "The schema does not match the form",
      "status_notice",
    ]);
  });

  it("keeps command output, tool results, plan steps, and the published reply", () => {
    const items = projectRuntimeActivityPath(
      [
        record("1", {
          explanation: "Check the room, then reply",
          steps: [{ content: "Read members", status: "in_progress" }],
          type: "plan.updated",
        }),
        record("2", {
          activity_id: "command-1",
          content: [{ content: "pwd", format: "code", label: "Command" }],
          kind: "command",
          title: "Running a command",
          type: "activity.started",
        }),
        record("3", {
          activity_id: "command-1",
          content: [{ content: "/repo", format: "code", label: "Output" }],
          outcome: "succeeded",
          type: "activity.finished",
        }),
        record("4", {
          activity_id: "tool-1",
          content: [{ content: "{}", format: "json", label: "Input" }],
          kind: "tool",
          title: "get_room",
          type: "activity.started",
        }),
        record("5", {
          activity_id: "tool-1",
          detail: "Reading members",
          type: "activity.updated",
        }),
        record("6", {
          activity_id: "tool-1",
          content: [
            { content: '{"ok":true}', format: "json", label: "Result" },
          ],
          outcome: "failed",
          type: "activity.finished",
        }),
        record("7", {
          output_id: "message-1",
          output_kind: "message",
          surface: "room_timeline",
          type: "presentation.output_created",
        }),
      ],
      new Map([["message-1", "The Room has two members."]]),
    );

    expect(items).toEqual([
      {
        explanation: "Check the room, then reply",
        key: "plan",
        kind: "plan",
        steps: [{ content: "Read members", status: "in_progress" }],
      },
      {
        active: false,
        entries: [
          {
            block: { content: "pwd", format: "code", label: "Command" },
            type: "content",
          },
          {
            block: { content: "/repo", format: "code", label: "Output" },
            type: "content",
          },
        ],
        key: "command-1",
        kind: "command",
        name: "pwd",
        outcome: "succeeded",
        title: "Running a command",
      },
      {
        calls: [
          {
            active: false,
            entries: [
              {
                block: { content: "{}", format: "json", label: "Input" },
                type: "content",
              },
              { detail: "Reading members", type: "progress" },
              {
                block: {
                  content: '{"ok":true}',
                  format: "json",
                  label: "Result",
                },
                type: "content",
              },
            ],
            id: "tool-1",
            kind: "tool",
            name: "get_room",
            outcome: "failed",
          },
        ],
        key: "tools:tool-1",
        kind: "tool_calls",
      },
      {
        key: "reply:message-1",
        kind: "reply",
        outputId: "message-1",
        outputKind: "message",
        messageId: "message-1",
        text: "The Room has two members.",
      },
    ]);
  });

  it.each(["en", "zh-CN"] as const)(
    "renders only the current live notice in %s",
    async (language) => {
      await setLanguage(language);
      const m = zhCN.runtimeStatus;
      const localized = (en: string, zh: string) =>
        language === "en" ? en : zh;
      const cases = [
        [
          { type: "status.changed", status: "thinking", title: " " },
          localized("Thinking", m.stateThinking),
        ],
        [
          { type: "status.changed", status: "queued" },
          localized("Queued · 3 ahead", m.queuedAhead.replace("{count}", "3")),
        ],
        [
          { type: "status.changed", status: "queued", queue_ahead: 0 },
          localized("Starting", m.starting),
        ],
        [
          {
            type: "status.changed",
            status: "queued",
            title: "Internal queue title",
            queue_ahead: 2,
          },
          localized("Queued · 2 ahead", m.queuedAhead.replace("{count}", "2")),
        ],
        [
          {
            type: "status.changed",
            status: "queued",
            stage: "loading_local_model",
            title: "Internal load title",
          },
          localized("Loading local model…", m.loadingLocalModel),
        ],
        [
          {
            type: "status.changed",
            status: "queued",
            stage: "yielded",
            queue_ahead: 2,
          },
          localized("Queued · 2 ahead", m.queuedAhead.replace("{count}", "2")),
        ],
        [
          { type: "status.changed", status: "waiting_background" },
          localized("Waiting for background task", m.stateWaitingBackground),
        ],
      ] as const;
      const { rerender } = render(
        <RuntimeActivityPath records={[]} embedded />,
      );
      const records: TeamHubRuntimePresentationEventRecord[] = [];
      for (const [index, [event, expected]] of cases.entries()) {
        records.push(record(String(index + 1), event));
        const snapshot = [...records];
        rerender(
          <RuntimeActivityPath records={snapshot} queueAhead={3} embedded />,
        );
        expect(screen.queryByText(/Internal (queue|load) title/)).toBeNull();
        const log = screen.getByRole("list", {
          name: localized("Activity log", m.activityLog),
        });
        expect(within(log).getAllByRole("listitem")).toHaveLength(1);
        expect(within(log).getByText(expected)).toHaveClass("activity-shimmer");
      }
    },
  );

  it("keeps titled thinking when a titleless thinking update follows and settles it on a wait", () => {
    const records = [
      record("1", {
        status: "thinking",
        title: "Checking workspace",
        type: "status.changed",
      }),
      record("2", { status: "thinking", type: "status.changed" }),
    ];
    expect(projectRuntimeActivityPath(records)).toEqual([
      expect.objectContaining({
        active: true,
        kind: "thinking",
        title: "Checking workspace",
      }),
    ]);
    records.push(
      record("3", { type: "status.changed", status: "waiting_background" }),
    );
    expect(projectRuntimeActivityPath(records)).toEqual([
      expect.objectContaining({ active: false, kind: "thinking" }),
      expect.objectContaining({
        active: true,
        kind: "status_notice",
        stateKind: "waiting_background",
      }),
    ]);
  });

  it("marks unfinished work unconfirmed, pauses plan spinners, and renders a yielded notice when a run yields", () => {
    const records = [
      record("1", {
        type: "activity.started",
        activity_id: "cmd-1",
        kind: "command",
        title: "Running tests",
      }),
      record("2", {
        type: "activity.started",
        activity_id: "edit-1",
        kind: "file_change",
        title: "Editing app.ts",
      }),
      record("3", {
        type: "plan.updated",
        steps: [{ content: "Finish edits", status: "in_progress" }],
      }),
      record("4", {
        type: "status.changed",
        status: "queued",
        stage: "yielded",
      }),
    ];
    expect(projectRuntimeActivityPath(records)).toEqual([
      expect.objectContaining({
        key: "cmd-1",
        active: false,
        unconfirmed: true,
      }),
      expect.objectContaining({
        kind: "tool_calls",
        calls: [
          expect.objectContaining({
            id: "edit-1",
            active: false,
            unconfirmed: true,
          }),
        ],
      }),
      expect.objectContaining({
        kind: "plan",
        steps: [{ content: "Finish edits", status: "pending" }],
      }),
      expect.objectContaining({
        kind: "status_notice",
        stateKind: "yielded",
        active: true,
      }),
    ]);
    const { container, rerender } = render(
      <RuntimeActivityPath records={records} queueAhead={3} embedded />,
    );
    // Yielded status without an event-level queue_ahead must not inherit stale runStatus.queue_ahead.
    expect(screen.getByText("Queued")).toBeVisible();
    expect(screen.queryByText("Queued · 3 ahead")).toBeNull();
    expect(screen.queryByLabelText("In progress")).toBeNull();
    expect(container.querySelector(".animate-spin")).toBeNull();
    expect(screen.getAllByText("Unconfirmed")).toHaveLength(2);

    // Embedded task activity renders Queued (never Starting) in soft warning tone when queued without count.
    rerender(
      <RuntimeActivityPath
        records={[record("1", { type: "status.changed", status: "queued" })]}
        embedded
        useTaskQueueStatus
      />,
    );
    const taskQueuedNotice = screen.getByText("Queued");
    expect(taskQueuedNotice).toBeVisible();
    expect(screen.queryByText("Starting")).toBeNull();
    expect(taskQueuedNotice.closest("span.text-app-warning")).not.toBeNull();

    // Empty-event queued runs suppress the elapsed Working timer above the warning notice.
    rerender(
      <RuntimeActivityPath
        records={[]}
        emptyLiveStatus="Queued"
        emptyLiveStatusWarning
        startedAt="2026-10-09T09:00:00Z"
        embedded
        useTaskQueueStatus
      />,
    );
    expect(screen.getByText("Queued")).toBeVisible();
    expect(screen.queryByTestId("activity-elapsed-bar")).toBeNull();

    // hideWaitingStatusNotice suppresses duplicate queued/loading notices while keeping prior steps paused.
    rerender(
      <RuntimeActivityPath
        records={records}
        embedded
        hideWaitingStatusNotice
        useTaskQueueStatus
      />,
    );
    expect(screen.queryByText("Queued")).toBeNull();
    expect(screen.getAllByText("Unconfirmed")).toHaveLength(2);
    expect(screen.queryByLabelText("In progress")).toBeNull();

    // hideWaitingStatusNotice filters hidden waiting notices before slicing the 8-block recent window
    // and suppresses fallback emptyLiveStatus while waiting.
    const eightDistinctBlocks: TeamHubRuntimePresentationEventRecord[] = [
      ...Array.from({ length: 8 }, (_, index) =>
        record(String(index + 1), {
          type: "status.changed",
          status: "thinking",
          title: `Step thought ${index + 1}`,
        }),
      ),
      record("9", {
        type: "status.changed",
        status: "queued",
        stage: "yielded",
        queue_ahead: 1,
      }),
    ];
    rerender(
      <RuntimeActivityPath
        records={eightDistinctBlocks}
        emptyLiveStatus="Running command"
        embedded
        hideWaitingStatusNotice
        useTaskQueueStatus
      />,
    );
    expect(screen.getByText("Step thought 1")).toBeVisible();
    expect(screen.getByText("Step thought 8")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /Show all activity/ }),
    ).toBeNull();
    expect(screen.queryByText("Queued · 1 ahead")).toBeNull();
    expect(screen.queryByText("Running command")).toBeNull();
  });

  it("keeps an explicitly titled queue status at the live frontier", () => {
    const queued = record("1", {
      type: "status.changed",
      status: "queued",
      title: "Queue explanation",
      queue_ahead: 3,
    });
    expect(projectRuntimeActivityPath([queued])).toEqual([
      {
        active: true,
        key: "notice:1",
        kind: "status_notice",
        stateKind: "queued",
        queueAhead: 3,
      },
    ]);
    expect(
      projectRuntimeActivityPath([
        queued,
        record("2", {
          type: "status.changed",
          status: "stopped",
          outcome: "completed",
        }),
      ]),
    ).toEqual([]);
  });

  it.each([
    { type: "status.changed", status: "thinking", title: "Checking files" },
    {
      type: "activity.started",
      activity_id: "shell",
      kind: "command",
      title: "Shell",
    },
    { type: "plan.updated", steps: [{ content: "Check", status: "pending" }] },
    {
      type: "presentation.output_created",
      output_kind: "message",
      output_id: "reply",
      surface: "room_timeline",
    },
    { type: "status.changed", status: "working" },
    { type: "status.changed", status: "stopped", outcome: "completed" },
  ] as const)(
    "clears the live notice when a new frontier arrives ($type)",
    (event) => {
      expect(
        projectRuntimeActivityPath([
          record("1", { type: "status.changed", status: "queued" }),
          record(
            "2",
            event.type === "plan.updated"
              ? { ...event, steps: [...event.steps] }
              : event,
          ),
        ]).some((item) => item.kind === "status_notice"),
      ).toBe(false);
    },
  );

  it.each(["ended", "interrupted", "paused"] as const)(
    "omits live-only notices in a %s run",
    (lifecycle) => {
      expect(
        projectRuntimeActivityPath(
          [
            record("1", {
              type: "status.changed",
              status: "waiting_background",
            }),
          ],
          new Map(),
          lifecycle,
        ),
      ).toEqual([]);
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "renders terminal follow-up warnings in %s",
    async (language) => {
      await setLanguage(language);
      const m = zhCN.runtimeStatus;
      const completed =
        language === "en"
          ? "Your follow-up may not have arrived"
          : m.followUpUnconfirmed;
      const canceled =
        language === "en"
          ? "Run canceled. Your follow-up may not have arrived."
          : m.stoppedFollowUpUnconfirmedAfterLabel.replace(
              "{reason}",
              m.runCanceled,
            );
      const failed =
        language === "en"
          ? "It took too long. Try smaller steps. Your follow-up may not have arrived."
          : m.stoppedFollowUpUnconfirmed.replace("{reason}", m.failureTimeout);
      const { rerender } = render(
        <RuntimeActivityPath records={[]} embedded />,
      );
      for (const [outcome, text] of [
        ["completed", completed],
        ["canceled", canceled],
        ["failed", failed],
      ] as const) {
        rerender(
          <RuntimeActivityPath
            embedded
            records={[
              record("1", {
                type: "status.changed",
                status: "stopped",
                outcome,
                unconfirmed_input_ids: ["follow-up"],
                ...(outcome === "failed"
                  ? { failure: { code: "timeout" as const } }
                  : {}),
              }),
            ]}
          />,
        );
        const notice = screen.getByText(text);
        expect(notice).toBeVisible();
        if (outcome === "completed")
          expect(notice.querySelector(".bg-app-warning")).toBeInTheDocument();
      }
    },
  );

  it("folds recovered TeamHub failures into their cluster, simplifies CLI errors, hides settled ephemeral progress, and upgrades legacy web open", () => {
    const records: TeamHubRuntimePresentationEventRecord[] = [
      record("1", {
        type: "activity.started",
        activity_id: "search-1",
        kind: "search",
        title: "bash",
        content: [
          {
            label: "Input",
            format: "json",
            content: JSON.stringify({
              command:
                'teamhub web search "ModelScope DevCon 2026" 2>&1 | head -50',
              status_actions: [{ id: "search_web" }],
            }),
          },
        ],
      }),
      record("2", {
        type: "activity.updated",
        activity_id: "search-1",
        detail: "Receiving output",
      }),
      record("3", {
        type: "activity.finished",
        activity_id: "search-1",
        outcome: "failed",
        content: [
          {
            label: "Error",
            format: "text",
            content: [
              "teamhub: search_quota_exhausted: The Brave Search account has no credit or quota left. Run again with --backend set to a ready backend (you), or tell the user.",
              "Command: teamhub web search",
              "Backend: brave",
              "Request ID: request_83db299769baf0f04de21d3d9d07786a",
              "Ready backends: you",
              "",
              "Command exited with code 1",
            ].join("\n"),
          },
        ],
      }),
      record("4", {
        type: "activity.started",
        activity_id: "search-2",
        kind: "search",
        title: "bash",
        content: [
          {
            label: "Input",
            format: "json",
            content: JSON.stringify({
              command:
                'teamhub web search "ModelScope DevCon 2026" --backend you',
              status_actions: [{ id: "search_web" }],
            }),
          },
        ],
      }),
      record("5", {
        type: "activity.updated",
        activity_id: "search-2",
        detail: "Receiving output",
      }),
      record("6", {
        type: "activity.finished",
        activity_id: "search-2",
        outcome: "succeeded",
      }),
      record("7", {
        type: "activity.started",
        activity_id: "open-1",
        kind: "read",
        title: "bash",
        content: [
          {
            label: "Input",
            format: "json",
            content: JSON.stringify({
              command:
                'teamhub web open "https://www.modelscope.cn/posts/439687" 2>&1 | head -200',
              status_actions: [{ id: "teamhub_open_web" }],
              status_steps: ["Reading a page"],
            }),
          },
        ],
      }),
      record("8", {
        type: "activity.updated",
        activity_id: "open-1",
        detail: "Receiving output",
      }),
      record("9", {
        type: "activity.finished",
        activity_id: "open-1",
        outcome: "failed",
        content: [
          {
            label: "Error",
            format: "text",
            content: [
              "teamhub: page_unreadable: The page has no readable text; it may need JavaScript. Try a provider backend with --backend.",
              "Command: teamhub web open",
              "Reason: javascript_required",
              "",
              "Command exited with code 1",
            ].join("\n"),
          },
        ],
      }),
    ];

    render(
      <RuntimeActivityPath embedded lifecycle="ended" records={records} />,
    );

    // Collapsed by default under the succeeded lead summary, never "Read a page".
    const clusterButton = screen.getByRole("button", {
      name: /Searched the web · 3 steps/,
    });
    expect(clusterButton).toBeVisible();
    expect(clusterButton).toHaveAttribute("aria-expanded", "false");
    expect(screen.getAllByRole("button")).toEqual([clusterButton]);
    expect(screen.queryByText(/Read a page/i)).toBeNull();
    expect(within(clusterButton).queryByText("Failed")).toBeNull();
    expect(
      document.getElementById(clusterButton.getAttribute("aria-controls")!),
    ).toHaveAttribute("data-open", "false");

    // Expand cluster: first search shows Retried, second search is quiet (settled ephemeral progress ignored),
    // and web open shows Fetch modelscope.cn [Failed] with browse label.
    fireEvent.click(clusterButton);
    const retriedSearch = screen.getByRole("button", {
      name: /Search the web.*Retried/,
    });
    expect(retriedSearch).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /^Searched the web$/ }),
    ).toBeNull();
    const failedOpen = screen.getByRole("button", {
      name: /Fetch modelscope\.cn.*Failed/,
    });
    expect(failedOpen).toBeVisible();

    // Expand both cards: concise single-line localized reasons, zero CLI metadata or stale Receiving output.
    fireEvent.click(retriedSearch);
    fireEvent.click(failedOpen);
    expect(screen.getByText("Brave Search quota reached.")).toBeVisible();
    expect(screen.getByText("Page requires JavaScript to read.")).toBeVisible();
    expect(
      screen.queryByText(
        /Request ID|Ready backends|Command exited|Receiving output/,
      ),
    ).toBeNull();
  });

  it("keeps unrecovered TeamHub failures visible individually, labels skipped duplicates, and does not pin old TeamHub errors beyond the recent limit", () => {
    const records: TeamHubRuntimePresentationEventRecord[] = [
      record("1", {
        type: "activity.started",
        activity_id: "gmail-1",
        kind: "tool",
        title: "bash",
        content: [
          {
            label: "Input",
            format: "json",
            content: JSON.stringify({
              command:
                'teamhub gmail send --to team@example.com --subject "Hi"',
              status_actions: [{ id: "connector_post", target: "Gmail" }],
            }),
          },
        ],
      }),
      record("2", {
        type: "activity.finished",
        activity_id: "gmail-1",
        outcome: "failed",
        content: [
          {
            label: "Error",
            format: "text",
            content:
              "teamhub: provider_auth_failed: The application rejected the account's authorization.\nCommand: teamhub gmail send\nRequest ID: req_9",
          },
        ],
      }),
      record("3", {
        type: "activity.started",
        activity_id: "dup-1",
        kind: "message",
        title: "bash",
        content: [
          {
            label: "Input",
            format: "json",
            content: JSON.stringify({
              command: 'teamhub message send --content "Done"',
            }),
          },
        ],
      }),
      record("4", {
        type: "activity.finished",
        activity_id: "dup-1",
        outcome: "failed",
        content: [
          {
            label: "Error",
            format: "text",
            content:
              "teamhub: duplicate_message: You already sent a matching visible message.\nCommand: teamhub message send",
          },
        ],
      }),
    ];

    const { rerender } = render(
      <RuntimeActivityPath embedded lifecycle="ended" records={records} />,
    );
    expect(
      screen.getByRole("button", { name: /Post in Gmail.*Failed/ }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: /Send update.*Skipped/ }),
    ).toBeVisible();

    // Once 10 newer narrative blocks arrive, old TeamHub failures fold behind "Show all activity".
    const padded = [
      ...records,
      ...Array.from({ length: 10 }, (_, index) =>
        record(String(10 + index), {
          type: "status.changed",
          status: "thinking",
          title: `Later thought ${index}`,
        }),
      ),
    ];
    rerender(
      <RuntimeActivityPath embedded lifecycle="ended" records={padded} />,
    );
    expect(screen.queryByText(/Post in Gmail/)).toBeNull();
    expect(screen.queryByText(/Send update/)).toBeNull();
    expect(
      screen.getByRole("button", { name: /Show all activity/ }),
    ).toBeVisible();
  });

  it("does not mark unrelated TeamHub commands as Retried and keeps failure-only sub-segments visible", () => {
    const records: TeamHubRuntimePresentationEventRecord[] = [
      record("1", {
        type: "activity.started",
        activity_id: "gmail-fail",
        kind: "tool",
        title: "bash",
        content: [
          {
            label: "Input",
            format: "json",
            content: JSON.stringify({
              command: "teamhub gmail send --to a@example.com",
              status_actions: [{ id: "connector_post", target: "Gmail" }],
            }),
          },
        ],
      }),
      record("2", {
        type: "activity.finished",
        activity_id: "gmail-fail",
        outcome: "failed",
        content: [
          {
            label: "Error",
            format: "text",
            content: "teamhub: provider_auth_failed: Reconnect Gmail.",
          },
        ],
      }),
      record("3", {
        type: "activity.started",
        activity_id: "apps-ok",
        kind: "tool",
        title: "bash",
        content: [
          {
            label: "Input",
            format: "json",
            content: JSON.stringify({
              command: "teamhub apps list",
              status_actions: [{ id: "teamhub_list_apps" }],
            }),
          },
        ],
      }),
      record("4", {
        type: "activity.finished",
        activity_id: "apps-ok",
        outcome: "succeeded",
      }),
      record("5", {
        type: "activity.started",
        activity_id: "ordinary-fail",
        kind: "command",
        title: "bash",
        content: [
          {
            label: "Input",
            format: "json",
            content: JSON.stringify({ command: "npm test" }),
          },
        ],
      }),
      record("6", {
        type: "activity.finished",
        activity_id: "ordinary-fail",
        outcome: "failed",
      }),
      record("7", {
        type: "activity.started",
        activity_id: "th-fail-a",
        kind: "search",
        title: "bash",
        content: [
          {
            label: "Input",
            format: "json",
            content: JSON.stringify({
              command: 'teamhub web search "q1"',
              status_actions: [{ id: "search_web" }],
            }),
          },
        ],
      }),
      record("8", {
        type: "activity.finished",
        activity_id: "th-fail-a",
        outcome: "failed",
      }),
      record("9", {
        type: "activity.started",
        activity_id: "th-fail-b",
        kind: "browse",
        title: "bash",
        content: [
          {
            label: "Input",
            format: "json",
            content: JSON.stringify({
              command: "teamhub web open https://example.com",
              status_actions: [{ id: "fetch_web", target: "example.com" }],
            }),
          },
        ],
      }),
      record("10", {
        type: "activity.finished",
        activity_id: "th-fail-b",
        outcome: "failed",
      }),
    ];

    render(
      <RuntimeActivityPath embedded lifecycle="ended" records={records} />,
    );

    // First cluster folded `[gmail-fail, apps-ok]`; expanding shows Gmail as Failed, NOT Retried.
    const firstCluster = screen.getByRole("button", {
      name: /Checked connected apps · 2 steps/,
    });
    fireEvent.click(firstCluster);
    expect(
      screen.getByRole("button", { name: /Post in Gmail.*Failed/ }),
    ).toBeVisible();
    expect(screen.queryByText("Retried")).toBeNull();

    // After the ordinary failure split, the trailing two failed TeamHub steps have no
    // forward progress of their own and must stay visible individually (not collapsed).
    expect(screen.getByText("Search the web")).toBeVisible();
    expect(screen.getByText("Fetch example.com")).toBeVisible();
  });

  it("keeps live shimmer on an active phase composition after a failed TeamHub step without duplicating Working", () => {
    const records: TeamHubRuntimePresentationEventRecord[] = [
      record("1", {
        type: "activity.started",
        activity_id: "search-fail",
        kind: "search",
        title: "bash",
        content: [
          {
            label: "Input",
            format: "json",
            content: JSON.stringify({
              command: 'teamhub web search "rust"',
              status_actions: [{ id: "search_web" }],
            }),
          },
        ],
      }),
      record("2", {
        type: "activity.finished",
        activity_id: "search-fail",
        outcome: "failed",
        content: [
          {
            label: "Error",
            format: "text",
            content:
              "teamhub: provider_rate_limited: DuckDuckGo is rate limiting web search.\nCommand: teamhub web search\nBackend: duckduckgo",
          },
        ],
      }),
      record("3", {
        type: "activity.started",
        activity_id: "phase-2",
        kind: "tool",
        title: "Preparing command",
      }),
    ];

    const { container } = render(
      <RuntimeActivityPath embedded lifecycle="active" records={records} />,
    );
    expect(
      container.querySelector('[data-activity-live="true"]'),
    ).not.toBeNull();
    expect(screen.getByText("Preparing command")).toBeVisible();
    expect(screen.queryByText("Working")).toBeNull();
  });

  it("marks single-word positional web search retries as Retried", () => {
    const records: TeamHubRuntimePresentationEventRecord[] = [
      record("1", {
        type: "activity.started",
        activity_id: "s1",
        kind: "search",
        title: "bash",
        content: [
          {
            label: "Input",
            format: "json",
            content: JSON.stringify({
              command: 'teamhub web search "rust"',
              status_actions: [{ id: "search_web" }],
            }),
          },
        ],
      }),
      record("2", {
        type: "activity.finished",
        activity_id: "s1",
        outcome: "failed",
        content: [
          {
            label: "Error",
            format: "text",
            content:
              "teamhub: provider_rate_limited: DuckDuckGo is rate limiting web search.\nCommand: teamhub web search\nBackend: duckduckgo",
          },
        ],
      }),
      record("3", {
        type: "activity.started",
        activity_id: "s2",
        kind: "search",
        title: "bash",
        content: [
          {
            label: "Input",
            format: "json",
            content: JSON.stringify({
              command: 'teamhub web search --backend you "rust"',
              status_actions: [{ id: "search_web" }],
            }),
          },
        ],
      }),
      record("4", {
        type: "activity.finished",
        activity_id: "s2",
        outcome: "succeeded",
      }),
    ];

    render(
      <RuntimeActivityPath embedded lifecycle="ended" records={records} />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: /Searched the web · 2 steps/ }),
    );
    expect(
      screen.getByRole("button", { name: /Search the web.*Retried/ }),
    ).toBeVisible();
  });

  it("pauses in-progress plan steps while yielded and restores them on resume without re-emitting the plan", () => {
    const yieldedRecords: TeamHubRuntimePresentationEventRecord[] = [
      record("1", {
        type: "plan.updated",
        steps: [
          { content: "Collect logs", status: "completed" },
          { content: "Run diagnostics", status: "in_progress" },
        ],
      }),
      record("2", {
        type: "activity.started",
        activity_id: "cmd-1",
        kind: "command",
        title: "bash",
      }),
      record("3", {
        type: "status.changed",
        status: "queued",
        stage: "yielded",
        queue_ahead: 1,
      }),
    ];

    const whileYielded = projectRuntimeActivityPath(yieldedRecords);
    expect(whileYielded).toMatchObject([
      {
        kind: "plan",
        steps: [
          { content: "Collect logs", status: "completed" },
          { content: "Run diagnostics", status: "pending" },
        ],
      },
      {
        kind: "command",
        active: false,
        unconfirmed: true,
      },
      {
        kind: "status_notice",
        stateKind: "yielded",
        queueAhead: 1,
      },
    ]);

    const resumedRecords: TeamHubRuntimePresentationEventRecord[] = [
      ...yieldedRecords,
      record("4", { type: "status.changed", status: "working" }),
      record("5", {
        type: "activity.started",
        activity_id: "read-2",
        kind: "read",
        title: "Read summary",
      }),
    ];
    const afterResume = projectRuntimeActivityPath(resumedRecords);
    expect(afterResume).toMatchObject([
      {
        kind: "plan",
        steps: [
          { content: "Collect logs", status: "completed" },
          { content: "Run diagnostics", status: "in_progress" },
        ],
      },
      {
        kind: "command",
        active: false,
        unconfirmed: true,
      },
      {
        kind: "tool_calls",
        calls: [{ active: true, kind: "read" }],
      },
    ]);
  });

  it("pauses in-progress plan steps during waiting_background without settling live background commands", () => {
    const waitingRecords: TeamHubRuntimePresentationEventRecord[] = [
      record("1", {
        type: "plan.updated",
        steps: [{ content: "Wait for build", status: "in_progress" }],
      }),
      record("2", {
        type: "activity.started",
        activity_id: "bg-1",
        kind: "command",
        title: "make build",
      }),
      record("3", {
        type: "status.changed",
        status: "waiting_background",
      }),
    ];
    const projected = projectRuntimeActivityPath(waitingRecords);
    expect(projected).toMatchObject([
      {
        kind: "plan",
        steps: [{ content: "Wait for build", status: "pending" }],
      },
      {
        kind: "command",
        active: true,
      },
      {
        kind: "status_notice",
        stateKind: "waiting_background",
      },
    ]);
  });
});

function record(
  eventOrdinal: string,
  event: TeamHubRuntimePresentationEventRecord["event"],
): TeamHubRuntimePresentationEventRecord {
  return {
    event,
    event_ordinal: eventOrdinal,
    segment_id: "segment-1",
  };
}

function toolWave() {
  let ordinal = 0;
  function next(event: TeamHubRuntimePresentationEventRecord["event"]) {
    return record(String(++ordinal), event);
  }
  return {
    next,
    startTool(id: string) {
      return next({
        type: "activity.started",
        activity_id: id,
        kind: "tool",
        title: id,
      });
    },
    finishTool(
      id: string,
      outcome: "succeeded" | "failed" | "canceled" | "declined" = "succeeded",
    ) {
      return next({ type: "activity.finished", activity_id: id, outcome });
    },
  };
}
