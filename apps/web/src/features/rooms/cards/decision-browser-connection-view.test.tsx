import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";

import { isDecisionCardSettled } from "./card-lifecycle";
import { SettledCardReceipt } from "./card-receipt";
import { RoomMessageCard } from "./room-message-card";
import type { DecisionMessageCard } from "./room-message-card-contract";
import { createTeamHubApi } from "@/features/teamhub/teamhub-api";
import { fetchDouble } from "@/features/teamhub/teamhub-client-test-support";

type Card = DecisionMessageCard;
const card: Card = {
  card_type: "personal_notice",
  intent: "decision_requested",
  version: 1,
  decision_id: "browser-1",
  kind: "browser_connection",
  status: "pending",
  title: "Connect Chrome to continue.",
  browser_connection: { computer_id: "computer-mac" },
  decision_owner: { id: "alice", display_name: "Alice", kind: "human" },
  requester: { id: "writer", display_name: "Writer", kind: "agent" },
};
const connected: Card = {
  ...card,
  status: "answered",
  answer: { decision: "connected" },
  decided_by: card.decision_owner,
  decided_at: "2026-11-03T10:00:00Z",
};

function setup(next: Card = card, actorId = "alice") {
  const request = vi.fn(async (path: string) => {
    if (
      path !==
      "/v0/tenants/tenant_one/local-computers/computer-mac/browser-connection"
    )
      throw new Error(path);
    return { mode: "isolated", platform: "darwin", state: "not_connected" };
  });
  const api = createTeamHubApi({
    baseUrl: new URL("https://teamhub.test/"),
    fetchRequest: fetchDouble(async (url) =>
      Response.json(await request(new URL(url).pathname)),
    ),
    onAuthenticationRequired: vi.fn(),
  });
  const client = {
    listTenantLocalComputers: vi.fn().mockResolvedValue({
      items: [
        {
          computer_id: "computer-other",
          display_name: "Other PC",
          status: "online",
        },
        {
          computer_id: "computer-mac",
          display_name: "Alice's Mac",
          status: "online",
        },
      ],
    }),
    api,
  };
  const decision = vi.fn().mockResolvedValue(undefined);
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={{ client } as never}>
        <RoomMessageCard
          card={next}
          currentActorId={actorId}
          messageId="message-1"
          onDecision={decision}
          roomId="room-1"
          tenantId="tenant_one"
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { decision, request };
}

describe("Browser connection card", () => {
  it("retires the controls when the Room stays silent past the deadline", async () => {
    const deadline = Date.now() + 60_000;
    const { decision, request } = setup({
      ...card,
      expires_at: new Date(deadline).toISOString(),
    });
    await screen.findByRole("button", { name: "Connect Chrome" });
    const clock = vi.spyOn(Date, "now").mockReturnValue(deadline);
    try {
      fireEvent(document, new Event("visibilitychange"));
      expect(screen.getByText("Expired")).toBeVisible();
      expect(screen.queryByRole("button")).toBeNull();
      expect(request).not.toHaveBeenCalled();
      expect(decision).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("opens the connection dialog locked to the card's Computer", async () => {
    const { request } = setup();
    const box = await screen.findByRole("region", {
      name: "Browser connection requested",
    });
    expect(
      within(box).getByRole("heading", {
        level: 3,
        name: "Connect Chrome",
      }),
    ).toBeVisible();
    expect(screen.getByRole("checkbox")).not.toBeChecked();
    expect(document.querySelector(".card-prompt")).toBeNull();
    expect(box).toHaveTextContent("Chrome");
    expect(
      screen.getByRole("button", { name: "Skip just this time" }),
    ).toHaveClass("bg-secondary");
    fireEvent.click(screen.getByRole("button", { name: "Connect Chrome" }));
    expect(await screen.findByText("Alice's Mac")).toBeVisible();
    expect(
      screen.queryByRole("combobox", { name: "Computer" }),
    ).not.toBeInTheDocument();
    await waitFor(() => expect(request).toHaveBeenCalled());
  });

  it("declines with a deny decision", async () => {
    const { decision } = setup();
    fireEvent.click(
      await screen.findByRole("button", { name: "Skip just this time" }),
    );
    await waitFor(() =>
      expect(decision).toHaveBeenCalledWith({
        decision: "deny",
        expectedVersion: 1,
        messageId: "message-1",
        requestId: "browser-1",
      }),
    );
  });

  it("skips and remembers with a skipped decision", async () => {
    const { decision } = setup();
    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: "Use the built-in browser from now on",
      }),
    );
    expect(decision).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: "Skip just this time" }),
    ).toBeNull();
    fireEvent.click(
      await screen.findByRole("button", { name: "Skip and remember" }),
    );
    await waitFor(() =>
      expect(decision).toHaveBeenCalledWith({
        decision: "skipped",
        expectedVersion: 1,
        messageId: "message-1",
        requestId: "browser-1",
      }),
    );
  });

  it("shows other members the box without actions or copy", async () => {
    setup(card, "bob");
    expect(
      await screen.findByRole("region", {
        name: "Browser connection requested",
      }),
    ).toBeVisible();
    expect(screen.queryByText(/Waiting for Alice/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it.each([
    [connected, "Connected", "text-app-success"],
    [
      { ...connected, status: "answered", answer: { decision: "skipped" } },
      "Skipped · built-in browser",
      "text-app-muted",
    ],
    [
      { ...connected, status: "denied", answer: { decision: "deny" } },
      "Not connected",
      "text-app-muted",
    ],
    [{ ...card, status: "expired" }, "Expired", "text-app-muted"],
    [
      { ...card, status: "failed" },
      "Failed: the connection did not complete",
      "text-app-danger",
    ],
  ] as const)(
    "puts a done line in place of the actions: %#",
    async (settled, done, tone) => {
      setup(settled);
      const line = await screen.findByText(done);
      expect(line.closest("p")?.querySelector("svg")).toHaveClass(tone);
      expect(
        screen.getByRole("region", { name: "Browser connection requested" }),
      ).toHaveTextContent("Chrome");
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
    },
  );

  it("renders a distinct receipt for skipped vs connected Chrome", () => {
    const skipped: Card = {
      ...connected,
      status: "answered",
      answer: { decision: "skipped" },
    };
    expect(isDecisionCardSettled(card)).toBe(false);
    expect(isDecisionCardSettled(connected)).toBe(true);
    expect(isDecisionCardSettled(skipped)).toBe(true);

    const { rerender } = render(
      <SettledCardReceipt
        card={connected}
        currentActorId="alice"
        messageId="message-1"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant_one"
      />,
    );
    expect(
      screen.getByRole("button", { name: /Authorized Chrome/ }),
    ).toBeVisible();

    rerender(
      <SettledCardReceipt
        card={skipped}
        currentActorId="alice"
        messageId="message-1"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant_one"
      />,
    );
    expect(
      screen.getByRole("button", { name: /Skipped Chrome/ }),
    ).toBeVisible();
  });
});
