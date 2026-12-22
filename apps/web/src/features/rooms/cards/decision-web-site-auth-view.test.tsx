import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { WebSiteAuthDecision } from "./decision-web-site-auth-view";
import { RoomMessageCard } from "./room-message-card";
import type { DecisionMessageCard } from "./room-message-card-contract";

const pendingCard: DecisionMessageCard = {
  card_type: "personal_notice",
  decision_id: "decision_site_1",
  decision_owner: {
    display_name: "Alice",
    id: "human_1",
    kind: "human",
  },
  expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
  intent: "decision_requested",
  kind: "web_site_auth",
  requester: {
    display_name: "Helper",
    id: "agent_1",
    kind: "agent",
  },
  status: "pending",
  title: "Allow me to read github.com using your signed-in local browser?",
  version: 1,
  web_site_auth: {
    site_domain: "github.com",
    url: "https://github.com/org/private-repo",
  },
};

describe("WebSiteAuthDecision", () => {
  it("submits approval_scope once, always (via remember checkbox), or deny", async () => {
    const onDecision = vi.fn().mockResolvedValue(undefined);
    render(
      <RoomMessageCard
        roomId="room-1"
        tenantId="tenant-1"
        card={pendingCard}
        currentActorId="human_1"
        messageId="msg_1"
        onDecision={onDecision}
      />,
    );

    expect(await screen.findByText("github.com")).toBeVisible();
    for (const button of screen.getAllByRole("button")) {
      expect(button).toHaveAttribute("data-voice-risk", "confirm");
    }
    const allowButton = screen.getByRole("button", { name: "Allow once (1h)" });
    fireEvent.click(allowButton);
    await waitFor(() =>
      expect(onDecision).toHaveBeenCalledWith({
        approvalScope: "once",
        decision: "approve",
        expectedVersion: 1,
        messageId: "msg_1",
        requestId: "decision_site_1",
      }),
    );

    const alwaysCheckbox = screen.getByRole("checkbox", {
      name: "Always allow this site",
    });
    expect(alwaysCheckbox).toHaveAttribute("data-voice-risk", "confirm");
    fireEvent.click(alwaysCheckbox);
    // Checking the remember box must update the visible primary button so it never says "Allow once" while submitting "always".
    expect(
      screen.queryByRole("button", { name: "Allow once (1h)" }),
    ).toBeNull();
    const alwaysButton = screen.getByRole("button", { name: "Always allow" });
    fireEvent.click(alwaysButton);
    await waitFor(() =>
      expect(onDecision).toHaveBeenCalledWith({
        approvalScope: "always",
        decision: "approve",
        expectedVersion: 1,
        messageId: "msg_1",
        requestId: "decision_site_1",
      }),
    );

    // Unchecking restores the one-time label and submits "once" again.
    fireEvent.click(alwaysCheckbox);
    expect(
      screen.getByRole("button", { name: "Allow once (1h)" }),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    await waitFor(() =>
      expect(onDecision).toHaveBeenCalledWith({
        approvalScope: undefined,
        decision: "deny",
        expectedVersion: 1,
        messageId: "msg_1",
        requestId: "decision_site_1",
      }),
    );
  });

  it.each([
    { version: 2 },
    { status: "answered" as const },
    { expires_at: "2001-01-01T00:00:00Z" },
  ])(
    "retires the submission error when the decision changes to %o",
    async (change) => {
      const props = {
        currentActorId: "human_1",
        messageId: "msg_1",
        onDecision: vi.fn().mockRejectedValue(new Error("Could not decline")),
      };
      const view = render(
        <WebSiteAuthDecision card={pendingCard} {...props} />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Deny" }));
      expect(await screen.findByText("Could not decline")).toBeVisible();
      view.rerender(
        <WebSiteAuthDecision card={{ ...pendingCard, ...change }} {...props} />,
      );
      expect(screen.queryByText("Could not decline")).toBeNull();
    },
  );

  it("renders settled always-allowed, denied, and expired states", () => {
    const { rerender } = render(
      <WebSiteAuthDecision
        card={{
          ...pendingCard,
          answer: { approval_scope: "always", decision: "approve" },
          status: "answered",
        }}
        currentActorId="human_1"
        messageId="msg_1"
        onDecision={vi.fn()}
      />,
    );
    expect(screen.getByText("Always allowed for github.com")).toBeTruthy();

    rerender(
      <WebSiteAuthDecision
        card={{
          ...pendingCard,
          answer: { decision: "deny" },
          status: "denied",
        }}
        currentActorId="human_1"
        messageId="msg_1"
        onDecision={vi.fn()}
      />,
    );
    expect(screen.getByText("Not allowed")).toBeTruthy();

    rerender(
      <WebSiteAuthDecision
        card={{
          ...pendingCard,
          status: "expired",
        }}
        currentActorId="human_1"
        messageId="msg_1"
        onDecision={vi.fn()}
      />,
    );
    expect(screen.getByText("Expired")).toBeTruthy();
  });
});
