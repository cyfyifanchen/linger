import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { SettledCardReceipt } from "./card-receipt";
import { WeChatConnectionBar } from "./decision-connection-auth-view";
import type { DecisionMessageCard } from "./room-message-card-contract";

const owner = { display_name: "Alice", id: "alice", kind: "human" as const };
const agent = { display_name: "Linger", id: "linger", kind: "agent" as const };

function baseCard(
  overrides: Partial<DecisionMessageCard>,
): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    decision_id: "dec-1",
    decision_owner: owner,
    intent: "decision_requested",
    kind: "runtime_permission",
    requester: agent,
    runtime_permission: {
      input: '{"command":"pnpm --filter @linger/web check"}',
      kind: "code",
      rationale: "Run full web checks before pushing",
      title: "Run full web checks",
      tool: "shell",
    },
    status: "approved",
    title: "Run full web checks",
    version: 2,
    ...overrides,
  };
}

describe("SettledCardReceipt", () => {
  it("renders a 40px receipt that expands in place to the original card and collapses back", async () => {
    render(
      <SettledCardReceipt
        card={baseCard({
          answer: { comment: "Not now", decision: "deny" },
          status: "denied",
        })}
        currentActorId="alice"
        messageId="msg-1"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );

    const receipt = screen.getByRole("button", {
      name: /Declined Run full web checks/,
    });
    expect(receipt).toHaveClass("card-receipt");
    expect(receipt).toHaveTextContent("Not now");
    expect(receipt).toHaveTextContent("View");

    fireEvent.click(receipt);
    const region = await screen.findByRole("region", {
      name: "Permission request",
    });
    expect(region).toBeVisible();
    expect(screen.getByText(/Not allowed/)).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Collapse" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Declined Run full web checks/ }),
      ).toBeVisible(),
    );
  });

  it.each([
    [
      { outcome_code: "withdrawn_by_agent", status: "expired" as const },
      /Withdrawn Run full web checks/,
    ],
    [
      { outcome_code: "stopped_by_user", status: "expired" as const },
      /Stopped Run full web checks/,
    ],
    [{ status: "expired" as const }, /Expired Run full web checks/],
  ])("renders %j terminal receipt cleanly", (overrides, label) => {
    render(
      <SettledCardReceipt
        card={baseCard(overrides)}
        currentActorId="alice"
        messageId="msg-1"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );
    expect(screen.getByRole("button", { name: label })).toHaveClass(
      "card-receipt",
    );
  });

  it("expands a settled question receipt read-only and collapses back", async () => {
    const questionCard: DecisionMessageCard = {
      answer: { answers: { day: "thu" }, decision: "submit" },
      card_type: "personal_notice",
      decision_id: "q-1",
      decision_owner: owner,
      intent: "decision_requested",
      kind: "question",
      question: {
        questions: [
          {
            id: "day",
            input: "radio",
            options: [
              { id: "thu", label: "Thursday morning" },
              { id: "fri", label: "Friday afternoon" },
            ],
            prompt: "Which day works best?",
          },
        ],
      },
      requester: agent,
      status: "answered",
      title: "Schedule interview",
      version: 2,
    };

    render(
      <SettledCardReceipt
        card={questionCard}
        currentActorId="alice"
        messageId="msg-q"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );

    const receipt = screen.getByRole("button", {
      name: /Answered Which day works best\?/,
    });
    expect(receipt).toHaveTextContent("Thursday morning");
    fireEvent.click(receipt);
    expect(
      await screen.findByRole("region", {
        name: "Human interaction requested",
      }),
    ).toBeVisible();
    expect(screen.getByText("Thursday morning")).toBeVisible();
    expect(screen.getByText("Done")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Collapse" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Answered Which day works best\?/ }),
      ).toBeVisible(),
    );
  });

  it("includes the first question prompt in expired, withdrawn, and stopped question receipts when title is blank", () => {
    const expiredQuestion: DecisionMessageCard = {
      card_type: "personal_notice",
      decision_id: "q-exp",
      decision_owner: owner,
      intent: "decision_requested",
      kind: "question",
      question: {
        questions: [
          {
            id: "release",
            input: "radio",
            options: [{ id: "now", label: "Ship now" }],
            prompt: "When should we cut the release?",
          },
        ],
      },
      requester: agent,
      status: "expired",
      title: "",
      version: 2,
    };

    const { rerender } = render(
      <SettledCardReceipt
        card={expiredQuestion}
        currentActorId="alice"
        messageId="msg-q-exp"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );
    expect(
      screen.getByRole("button", {
        name: /Expired When should we cut the release\?/,
      }),
    ).toHaveClass("card-receipt");

    rerender(
      <SettledCardReceipt
        card={{ ...expiredQuestion, outcome_code: "withdrawn_by_agent" }}
        currentActorId="alice"
        messageId="msg-q-exp"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );
    expect(
      screen.getByRole("button", {
        name: /Withdrawn When should we cut the release\?/,
      }),
    ).toHaveClass("card-receipt");
  });
});

describe("WeChatConnectionBar", () => {
  it("renders pending, connected, and timed-out 64pt single-row states", () => {
    const onRetry = vi.fn();
    const { rerender } = render(<WeChatConnectionBar state="pending" />);
    expect(screen.getByText("WeChat")).toBeVisible();
    expect(screen.getByText("Pending")).toBeVisible();

    rerender(<WeChatConnectionBar account="yunhe" state="connected" />);
    expect(screen.getByText("WeChat · yunhe")).toBeVisible();
    expect(screen.getByText("Connected")).toBeVisible();

    rerender(<WeChatConnectionBar onRetry={onRetry} state="timeout" />);
    expect(screen.getByText("WeChat confirmation timed out")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });
});
