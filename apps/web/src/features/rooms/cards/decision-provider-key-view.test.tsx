import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { COMPOSIO_LOGO_URL } from "@/features/apps/app-icon-registry";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { RoomMessageCard } from "./room-message-card";
import type { DecisionMessageCard } from "./room-message-card-contract";

const card: DecisionMessageCard = {
  card_type: "personal_notice",
  intent: "decision_requested",
  version: 1,
  decision_id: "key-1",
  kind: "provider_key",
  status: "pending",
  title:
    "Please add a Composio API key so I can connect higgsfield. Every connected app needs it.",
  provider_key: { app_key: "higgsfield" },
  decision_owner: { id: "alice", display_name: "Alice", kind: "human" },
  requester: { id: "writer", display_name: "Writer", kind: "agent" },
};

function setup(
  next: DecisionMessageCard = card,
  actorId = "alice",
  canSave = true,
) {
  const runtime = createTestTeamHubRuntime();
  const client = {
    api: runtime.client.api,
    listExternalApps: vi.fn().mockResolvedValue({
      apps: [],
      provider_configured: false,
      provider_key: { source: "none", can_save: canSave },
    }),
    saveExternalProviderKey: vi
      .fn()
      .mockResolvedValue({ source: "saved", can_save: true }),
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
  return { client, decision, runtime };
}

describe("Composio key card", () => {
  it("shows a neutral receipt at the local deadline", async () => {
    setup({ ...card, expires_at: "2001-01-01T00:00:00Z" });
    expect(await screen.findByText("Expired")).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("keeps a pending request actionable after saving the masked key", async () => {
    const { client, decision, runtime } = setup();
    runtime.server.on("GET", "/v0/rooms/{roomId}/messages/{messageId}", () => ({
      id: "message-1",
      tenant_id: "tenant_one",
      room_id: "room-1",
      author: { tenant_id: "tenant_one" },
      card,
    }));
    const box = await screen.findByRole("region", {
      name: "Composio API key requested",
    });
    expect(box).toHaveTextContent("Add a Composio key");
    expect(box.querySelector(".card-subtitle")).toBeNull();
    expect(
      await within(box).findByLabelText("Composio API key"),
    ).toHaveAttribute("type", "password");
    fireEvent.change(await screen.findByLabelText("Composio API key"), {
      target: { value: " ak_secret " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(client.saveExternalProviderKey).toHaveBeenCalledWith("ak_secret"),
    );
    await waitFor(() =>
      expect(
        screen.queryByLabelText("Composio API key"),
      ).not.toBeInTheDocument(),
    );
    expect(
      await screen.findByText("Key saved. This request is still pending."),
    ).toBeVisible();
    expect(screen.queryByText("Key added")).toBeNull();
    expect(decision).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(decision).toHaveBeenCalledWith(
      expect.objectContaining({ decision: "deny" }),
    );
  });

  it("asks for the key cleanly without extra filler when no app is named", async () => {
    setup({ ...card, provider_key: {} });
    const box = await screen.findByRole("region", {
      name: "Composio API key requested",
    });
    expect(box).toHaveTextContent("Add a Composio key");
    expect(box.querySelector(".card-subtitle")).toBeNull();
  });

  it("tells the owner how to set the key when TeamHub cannot store one", async () => {
    setup(card, "alice", false);
    expect(await screen.findByText(/COMPOSIO_API_KEY/)).toBeVisible();
    expect(screen.queryByLabelText("Composio API key")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: /Get key/ }),
    ).not.toBeInTheDocument();
  });

  it("declines with a deny decision", async () => {
    const { decision } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Not now" }));
    await waitFor(() =>
      expect(decision).toHaveBeenCalledWith({
        decision: "deny",
        expectedVersion: 1,
        messageId: "message-1",
        requestId: "key-1",
      }),
    );
  });

  it("shows other members the box without actions", async () => {
    setup(card, "bob");
    expect(
      await screen.findByRole("region", { name: "Composio API key requested" }),
    ).toBeVisible();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("uses the shared Composio logo and deduplicates synchronous double-clicks on Save", async () => {
    const { client } = setup();
    let resolveSave!: () => void;
    client.saveExternalProviderKey = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveSave = () => resolve({ source: "saved", can_save: true });
        }),
    );

    const box = await screen.findByRole("region", {
      name: "Composio API key requested",
    });
    expect(box.querySelector(`img[src="${COMPOSIO_LOGO_URL}"]`)).not.toBeNull();
    const field = await within(box).findByLabelText("Composio API key");
    fireEvent.change(field, { target: { value: "cmp-once-only" } });
    const saveButton = within(box).getByRole("button", { name: "Save" });
    fireEvent.click(saveButton);
    fireEvent.click(saveButton);

    await waitFor(() =>
      expect(client.saveExternalProviderKey).toHaveBeenCalledTimes(1),
    );
    resolveSave();
    await waitFor(() =>
      expect(client.saveExternalProviderKey).toHaveBeenCalledTimes(1),
    );
  });

  it.each([
    [
      {
        ...card,
        status: "answered",
        answer: { decision: "configured" },
        decided_by: card.decision_owner,
        decided_at: "2026-11-09T10:00:00Z",
      },
      "Key added",
    ],
    [
      {
        ...card,
        status: "denied",
        answer: { decision: "deny" },
        decided_by: card.decision_owner,
        decided_at: "2026-11-09T10:00:00Z",
      },
      "No key added",
    ],
  ] as const)(
    "puts a done line in place of the actions: %#",
    async (settled, done) => {
      setup(settled);
      expect(await screen.findByText(done)).toBeVisible();
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
    },
  );
});
