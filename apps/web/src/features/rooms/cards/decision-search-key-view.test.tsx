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
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { isDecisionCardSettled } from "./card-lifecycle";
import { SettledCardReceipt } from "./card-receipt";
import { RoomMessageCard } from "./room-message-card";
import type { DecisionMessageCard } from "./room-message-card-contract";

const card: DecisionMessageCard = {
  card_type: "personal_notice",
  intent: "decision_requested",
  version: 1,
  decision_id: "search-1",
  kind: "search_key",
  status: "pending",
  title: "Please add a Tavily API key so I can search the web.",
  search_key: { backend: "tavily", origin: "requested", reason: "missing" },
  decision_owner: { id: "alice", display_name: "Alice", kind: "human" },
  requester: { id: "writer", display_name: "Writer", kind: "agent" },
};

function setup(
  next: DecisionMessageCard = card,
  actorId = "alice",
  runtime = createTestTeamHubRuntime(),
) {
  const saved: { backend: string; body: unknown }[] = [];
  runtime.server.on(
    "PUT",
    "/v0/web-search/backends/{backend}/key",
    ({ body, params }) => {
      saved.push({ backend: params.backend!, body });
      return runtime.seed.webSearch.backends.find(
        (backend) => backend.id === params.backend,
      );
    },
  );
  const decision = vi.fn().mockResolvedValue(undefined);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const renderTree = (currentCard: DecisionMessageCard) => (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RoomMessageCard
          card={currentCard}
          currentActorId={actorId}
          messageId="message-1"
          onDecision={decision}
          roomId="room-1"
          tenantId="tenant_one"
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
  const rendered = render(renderTree(next));
  return {
    decision,
    rerenderCard: (updated: DecisionMessageCard) =>
      rendered.rerender(renderTree(updated)),
    runtime,
    saved,
  };
}

async function findBox() {
  return screen.findByRole("region", { name: "Web search key requested" });
}

describe("Web search key card", () => {
  it("shows a neutral receipt at the local deadline", async () => {
    setup({ ...card, expires_at: "2001-01-01T00:00:00Z" });
    expect(await screen.findByText("Expired")).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("saves the requested backend's key from the card without answering it", async () => {
    const { decision, runtime, saved } = setup();
    const box = await findBox();
    expect(box.querySelector(".card-subtitle")).toBeNull();
    expect(
      await within(box).findByRole("link", { name: /Get key/ }),
    ).toHaveAttribute("href", "https://app.tavily.com/home");
    expect(within(box).getAllByRole("link")).toHaveLength(1);

    const field = within(box).getByLabelText("Tavily API key");
    fireEvent.change(field, { target: { value: " tvly-secret " } });
    fireEvent.click(within(box).getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(saved).toEqual([
        {
          backend: "tavily",
          body: { api_key: "tvly-secret", decision_id: "search-1" },
        },
      ]),
    );
    await waitFor(() => expect(field).not.toBeInTheDocument());
    expect(decision).not.toHaveBeenCalled();
    // The card reads only static backend text; it never asks for quota.
    const reads = runtime.server.requestsTo("GET", "/v0/web-search/backends");
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads)
      expect(new URL(read.url).searchParams.get("include_quota")).toBe("false");
  });

  it.each([
    ["a failed read", teamHubErrorResponse(503, "UNAVAILABLE")],
    [
      "a mismatched card",
      {
        id: "message-1",
        tenant_id: "tenant_one",
        room_id: "room-1",
        author: { tenant_id: "tenant_one" },
        card: {
          ...card,
          kind: "provider_key",
          search_key: undefined,
          provider_key: {},
          version: 2,
          status: "answered",
          answer: { decision: "configured" },
        },
      },
    ],
  ] as const)(
    "blocks a decline and retries only the Message after %s",
    async (_, response) => {
      const { runtime, decision, saved } = setup();
      const read = vi
        .fn()
        .mockReturnValueOnce(response)
        .mockReturnValue({
          id: "message-1",
          tenant_id: "tenant_one",
          room_id: "room-1",
          author: { tenant_id: "tenant_one" },
          card: {
            ...card,
            status: "answered",
            version: 2,
            answer: { decision: "configured", backend: "brave" },
          },
        });
      runtime.server.on("GET", "/v0/rooms/{roomId}/messages/{messageId}", read);
      const box = await findBox();
      fireEvent.change(within(box).getByLabelText("Tavily API key"), {
        target: { value: "example" },
      });
      fireEvent.click(within(box).getByRole("button", { name: "Save" }));
      const retry = await within(box).findByRole("button", { name: "Retry" });
      expect(within(box).queryByRole("button", { name: "Not now" })).toBeNull();
      fireEvent.click(retry);
      expect(
        await within(box).findByText(
          /Brave Search key added instead of Tavily/,
        ),
      ).toBeVisible();
      expect(within(box).queryByRole("button", { name: "Not now" })).toBeNull();
      expect(read).toHaveBeenCalledTimes(2);
      expect(saved).toHaveLength(1);
      expect(decision).not.toHaveBeenCalled();
    },
  );

  it("lets the owner choose a different provider for an unrecognized key without submitting it", async () => {
    const { saved } = setup({
      ...card,
      search_key: {
        backend: "tavily",
        origin: "requested",
        reason: "quota_tip",
      },
    });
    const box = await findBox();
    await within(box).findByRole("link", { name: /Get key/ });
    fireEvent.change(within(box).getByLabelText("Tavily API key"), {
      target: { value: "opaque-demo-key" },
    });
    fireEvent.click(
      within(box).getByRole("combobox", { name: "Search provider" }),
    );
    fireEvent.click(
      await screen.findByRole("option", { name: "Brave Search" }),
    );
    expect(saved).toHaveLength(0);
    expect(
      within(box).getByRole("combobox", { name: "Search provider" }),
    ).toHaveTextContent("Brave Search");
    expect(within(box).getByLabelText("Brave Search API key")).toHaveValue(
      "opaque-demo-key",
    );
    fireEvent.click(within(box).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(saved).toEqual([
        {
          backend: "brave",
          body: { api_key: "opaque-demo-key", decision_id: card.decision_id },
        },
      ]),
    );
  });

  it("never silently submits to another provider on key-format detection; requires explicit switch confirmation", async () => {
    const { saved } = setup({
      ...card,
      search_key: { backend: "tavily", origin: "suggested", reason: "missing" },
    });
    const box = await findBox();
    expect(
      await within(box).findByRole("combobox", { name: "Search provider" }),
    ).toHaveValue("tavily");
    expect(
      within(box).getByRole("heading", { level: 3, name: "Add a Tavily key" }),
    ).toBeVisible();

    // Pasting a UUID key must NOT silently redirect a Tavily card to Exa.
    const field = within(box).getByLabelText("Tavily API key");
    fireEvent.change(field, {
      target: { value: "123e4567-e89b-12d3-a456-426614174000" },
    });
    expect(within(box).getByText("Looks like a Exa key.")).toBeVisible();
    expect(
      within(box).getByRole("heading", { level: 3, name: "Add a Tavily key" }),
    ).toBeVisible();
    fireEvent.click(within(box).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(saved).toEqual([
        {
          backend: "tavily",
          body: {
            api_key: "123e4567-e89b-12d3-a456-426614174000",
            decision_id: "search-1",
          },
        },
      ]),
    );
  });

  it("blocks Save and Enter on explicit other-provider prefix mismatch until user switches, then submits once", async () => {
    const { saved } = setup();
    const box = await findBox();
    await within(box).findByRole("link", { name: /Get key/ });

    const field = within(box).getByLabelText("Tavily API key");
    fireEvent.change(field, { target: { value: "fc-detected-secret" } });
    expect(within(box).getByText("Looks like a Firecrawl key.")).toBeVisible();

    const saveButton = within(box).getByRole("button", { name: "Save" });
    expect(saveButton).toBeDisabled();
    fireEvent.click(saveButton);
    fireEvent.submit(field.closest("form")!);
    expect(saved).toHaveLength(0);

    // Clicking Switch only changes the target provider; it never submits.
    fireEvent.click(
      within(box).getByRole("button", { name: "Switch to Firecrawl" }),
    );
    expect(saved).toHaveLength(0);
    expect(
      within(box).getByRole("heading", {
        level: 3,
        name: "Add a Firecrawl key",
      }),
    ).toBeVisible();
    expect(within(box).getByLabelText("Firecrawl API key")).toHaveValue(
      "fc-detected-secret",
    );
    expect(within(box).getByRole("button", { name: "Save" })).toBeEnabled();

    fireEvent.click(within(box).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(saved).toEqual([
        {
          backend: "firecrawl",
          body: { api_key: "fc-detected-secret", decision_id: "search-1" },
        },
      ]),
    );
    expect(saved).toHaveLength(1);
  });

  it("deduplicates synchronous double-clicks on Save so only one PUT is sent", async () => {
    const { runtime } = setup();
    let resolvePut!: () => void;
    const putCalls: unknown[] = [];
    runtime.server.on(
      "PUT",
      "/v0/web-search/backends/{backend}/key",
      ({ body, params }) =>
        new Promise((resolve) => {
          putCalls.push({ backend: params.backend, body });
          resolvePut = () =>
            resolve(
              runtime.seed.webSearch.backends.find(
                (backend) => backend.id === params.backend,
              ),
            );
        }),
    );
    const box = await findBox();
    fireEvent.change(within(box).getByLabelText("Tavily API key"), {
      target: { value: "tvly-once-only" },
    });
    const saveButton = within(box).getByRole("button", { name: "Save" });
    fireEvent.click(saveButton);
    fireEvent.click(saveButton);
    await waitFor(() => expect(putCalls).toHaveLength(1));
    resolvePut();
    await waitFor(() => expect(putCalls).toHaveLength(1));
  });

  it("isolates draft and check state when the same decision_id bumps version to switch providers", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveStaleRead!: (value: unknown) => void;
    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/messages/{messageId}",
      () =>
        new Promise((resolve) => {
          resolveStaleRead = resolve;
        }),
    );
    const { rerenderCard } = setup(card, "alice", runtime);
    const box = await findBox();
    fireEvent.change(within(box).getByLabelText("Tavily API key"), {
      target: { value: "tvly-v1-key" },
    });
    fireEvent.click(within(box).getByRole("button", { name: "Save" }));
    expect(
      await within(box).findByText("Key saved. Checking the request…"),
    ).toBeVisible();

    // Version 2 arrives on the same decision_id switching backend to Brave.
    rerenderCard({
      ...card,
      search_key: { backend: "brave", origin: "requested", reason: "missing" },
      version: 2,
    });

    const v2Box = await findBox();
    expect(
      within(v2Box).getByRole("heading", {
        level: 3,
        name: "Add a Brave Search key",
      }),
    ).toBeVisible();
    const braveField = within(v2Box).getByLabelText("Brave Search API key");
    expect(braveField).toHaveValue("");

    // Late v1 read settles after v2 mounted and must not overwrite or hide v2 input.
    resolveStaleRead({
      author: { tenant_id: "tenant_one" },
      card: { ...card, status: "pending", version: 1 },
      id: "message-1",
      room_id: "room-1",
      tenant_id: "tenant_one",
    });
    await waitFor(() =>
      expect(
        within(v2Box).getByLabelText("Brave Search API key"),
      ).toBeVisible(),
    );
  });

  it("retries a failed catalog read for a retired provider without claiming key storage is disabled", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/web-search/backends",
      vi
        .fn()
        .mockReturnValueOnce(
          teamHubErrorResponse(503, "UNAVAILABLE", "Providers offline"),
        )
        .mockReturnValue(runtime.seed.webSearch),
    );
    setup(
      {
        ...card,
        search_key: { backend: "you", origin: "requested", reason: "missing" },
      },
      "alice",
      runtime,
    );
    const box = await findBox();
    expect(await within(box).findByText("Providers offline")).toBeVisible();
    expect(box).not.toHaveTextContent("This server cannot store");
    expect(within(box).getByRole("button", { name: "Not now" })).toBeEnabled();
    fireEvent.click(within(box).getByRole("button", { name: "Retry" }));
    expect(await within(box).findByLabelText(/API key$/)).toBeVisible();
    expect(within(box).queryByText("Providers offline")).toBeNull();
  });

  it("keeps a retired request visible without offering to save a key for it", async () => {
    setup({
      ...card,
      search_key: { backend: "you", origin: "requested", reason: "missing" },
    });
    const box = await findBox();
    expect(await within(box).findByLabelText(/API key$/)).toBeVisible();
    expect(box).toHaveTextContent("You.com");
    expect(within(box).queryByLabelText("You.com API key")).toBeNull();
  });

  it("shows a rejected key under the docked input", async () => {
    const { runtime } = setup();
    runtime.server.on("PUT", "/v0/web-search/backends/{backend}/key", () =>
      teamHubErrorResponse(400, "WEB_SEARCH_KEY_REJECTED"),
    );
    const box = await findBox();
    await within(box).findByRole("link", { name: /Get key/ });
    fireEvent.change(within(box).getByLabelText("Tavily API key"), {
      target: { value: "BSAbadkey123" },
    });
    fireEvent.click(
      within(box).getByRole("button", { name: "Switch to Brave Search" }),
    );
    fireEvent.click(within(box).getByRole("button", { name: "Save" }));

    expect(await within(box).findByRole("alert")).toHaveTextContent(
      "Brave Search rejected this key. Check it at api-dashboard.search.brave.com and paste it again.",
    );
    expect(within(box).getAllByRole("alert")).toHaveLength(1);
  });

  it.each([
    [
      "rejected",
      "Tavily refused the saved API key. Please add a new key so I can search the web.",
    ],
    [
      "free_limit",
      "The free Tavily trial is used up. Please add a Tavily API key so I can keep searching.",
    ],
    [
      "setup_tip",
      "Add a web search API key for faster, cleaner results; this won't block your task.",
    ],
    [
      "quota_tip",
      "Tavily ran out of quota. Add another provider's key below or top up to keep searching; this won't block your task.",
    ],
  ] as const)("explains a %s key request", async (reason, text) => {
    setup({
      ...card,
      search_key: { backend: "tavily", origin: "requested", reason },
    });
    expect(await findBox()).toHaveTextContent(text);
  });

  it("shows a non-waking receipt when a setup_tip or quota_tip card is configured", async () => {
    setup({
      ...card,
      answer: { backend: "exa", decision: "configured" },
      decided_at: "2026-11-20T10:00:00Z",
      decided_by: card.decision_owner,
      search_key: {
        backend: "tavily",
        origin: "suggested",
        reason: "setup_tip",
      },
      status: "answered",
    });
    const box = await findBox();
    expect(
      within(box).getByText("Exa key added. Later searches will use it."),
    ).toBeVisible();
  });

  it("hides the Get key link when key storage is disabled", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/web-search/backends", () => ({
      ...runtime.seed.webSearch,
      can_save_keys: false,
    }));
    setup(card, "alice", runtime);
    const box = await findBox();
    expect(
      await within(box).findByText(/cannot store web search keys/i),
    ).toBeVisible();
    expect(within(box).queryByRole("link", { name: /Get key/ })).toBeNull();
    expect(within(box).queryByRole("combobox")).toBeNull();
  });

  it("declines with a deny decision", async () => {
    const { decision } = setup();
    fireEvent.click(
      within(await findBox()).getByRole("button", { name: "Not now" }),
    );
    await waitFor(() =>
      expect(decision).toHaveBeenCalledWith({
        decision: "deny",
        expectedVersion: 1,
        messageId: "message-1",
        requestId: "search-1",
      }),
    );
  });

  it("shows other members the backend without a field or buttons", async () => {
    setup(card, "bob");
    const box = await findBox();
    expect(box).toHaveTextContent("Tavily");
    expect(within(box).queryByRole("button")).toBeNull();
    expect(within(box).queryByLabelText("Tavily API key")).toBeNull();
    expect(within(box).queryByRole("combobox")).toBeNull();
  });

  it.each([
    [
      { decision: "configured", backend: "brave" },
      "answered",
      "Brave Search key added instead of Tavily. Your Agent continues with Brave Search.",
    ],
    [
      { decision: "configured", backend: "tavily" },
      "answered",
      "Tavily key added. Your Agent is continuing.",
    ],
    [{ decision: "deny" }, "denied", "No key added"],
  ] as const)(
    "puts a backend-aware result in place of the fields: %#",
    async (answer, status, text) => {
      setup({
        ...card,
        answer,
        decided_at: "2026-11-20T10:00:00Z",
        decided_by: card.decision_owner,
        status,
      });
      const box = await findBox();
      expect(within(box).getByText(text)).toBeVisible();
      expect(within(box).queryByRole("button")).toBeNull();
      expect(box.querySelector("input")).toBeNull();
    },
  );
});

describe("Web search key receipt", () => {
  const settled = (answer: DecisionMessageCard["answer"]) => ({
    ...card,
    answer,
    decided_at: "2026-11-20T10:00:00Z",
    decided_by: card.decision_owner,
    status: "answered" as const,
  });

  it("names the backend whose key was saved on the collapsed 40px receipt", () => {
    const tavilyCard = settled({ backend: "tavily", decision: "configured" });
    const braveCard = settled({ backend: "brave", decision: "configured" });
    expect(isDecisionCardSettled(tavilyCard)).toBe(true);
    expect(isDecisionCardSettled(braveCard)).toBe(true);

    const { rerender } = render(
      <SettledCardReceipt
        card={tavilyCard}
        currentActorId="alice"
        messageId="message-1"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant_one"
      />,
    );
    expect(
      screen.getByRole("button", { name: /Configured Tavily/ }),
    ).toBeVisible();

    rerender(
      <SettledCardReceipt
        card={braveCard}
        currentActorId="bob"
        messageId="message-1"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant_one"
      />,
    );
    expect(
      screen.getByRole("button", { name: /Configured Brave Search/ }),
    ).toBeVisible();
  });

  it("keeps a waiting key request a card", () => {
    expect(isDecisionCardSettled(card)).toBe(false);
  });
});
