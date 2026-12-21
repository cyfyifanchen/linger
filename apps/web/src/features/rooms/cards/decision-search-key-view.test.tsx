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
import { getTranslation } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { cardNoticeLines, settledCardNotice } from "./card-notice";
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
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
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
  return { decision, runtime, saved };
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
    expect(box).toHaveTextContent(
      "Add a key for Tavily or another search provider.",
    );
    expect(within(box).getByText("Requested")).toBeVisible();
    expect(
      await within(box).findByText(
        "The real-time search engine for AI agents.",
      ),
    ).toBeVisible();
    expect(
      within(box).getByRole("link", { name: /app\.tavily\.com\/home/ }),
    ).toHaveAttribute("href", "https://app.tavily.com/home");

    const field = within(box).getByLabelText("Tavily API key");
    fireEvent.change(field, { target: { value: " tvly-secret " } });
    fireEvent.click(within(box).getByRole("button", { name: "Save key" }));

    await waitFor(() =>
      expect(saved).toEqual([
        {
          backend: "tavily",
          body: { api_key: "tvly-secret", decision_id: "search-1" },
        },
      ]),
    );
    await waitFor(() => expect(field).toHaveValue(""));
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
      fireEvent.click(within(box).getByRole("button", { name: "Save key" }));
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

  it("switches between key providers without carrying a secret into a different backend", async () => {
    const { saved } = setup({
      ...card,
      search_key: { backend: "tavily", origin: "suggested", reason: "missing" },
    });
    const box = await findBox();
    expect(within(box).getByText("Suggested")).toBeVisible();
    fireEvent.change(within(box).getByLabelText("Tavily API key"), {
      target: { value: "not-for-brave" },
    });
    await within(box).findByText("The real-time search engine for AI agents.");
    const choose = async (name: string) => {
      fireEvent.click(within(box).getByRole("combobox", { name: "Provider" }));
      const option = await screen.findByRole("option", { name });
      expect(screen.getAllByRole("option")).toHaveLength(4);
      expect(screen.queryByRole("option", { name: "You.com" })).toBeNull();
      expect(screen.queryByRole("option", { name: "DuckDuckGo" })).toBeNull();
      fireEvent.click(option);
    };
    await choose("Brave Search");
    const field = within(box).getByLabelText("Brave Search API key");
    expect(field).toHaveValue("");
    expect(within(box).queryByLabelText("Tavily API key")).toBeNull();
    fireEvent.change(field, { target: { value: "brave-key" } });
    fireEvent.click(within(box).getByRole("button", { name: "Save key" }));
    await waitFor(() =>
      expect(saved).toEqual([
        {
          backend: "brave",
          body: { api_key: "brave-key", decision_id: "search-1" },
        },
      ]),
    );
  });

  it("auto-detects provider from pasted key prefix without clearing the pasted key", async () => {
    const { saved } = setup();
    const box = await findBox();
    await within(box).findByText("The real-time search engine for AI agents.");

    const field = within(box).getByLabelText("Tavily API key");
    fireEvent.change(field, { target: { value: "fc-detected-secret" } });
    await waitFor(() =>
      expect(
        within(box).getByRole("combobox", { name: "Provider" }),
      ).toHaveTextContent("Firecrawl"),
    );
    expect(within(box).getByLabelText("Firecrawl API key")).toHaveValue(
      "fc-detected-secret",
    );
    fireEvent.click(within(box).getByRole("button", { name: "Save key" }));
    await waitFor(() =>
      expect(saved).toEqual([
        {
          backend: "firecrawl",
          body: { api_key: "fc-detected-secret", decision_id: "search-1" },
        },
      ]),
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
    expect(
      await within(box).findByRole("combobox", { name: "Provider" }),
    ).toBeVisible();
    expect(within(box).queryByText("Providers offline")).toBeNull();
  });

  it("keeps a retired request visible without offering to save a key for it", async () => {
    setup({
      ...card,
      search_key: { backend: "you", origin: "requested", reason: "missing" },
    });
    const box = await findBox();
    const picker = await within(box).findByRole("combobox", {
      name: "Provider",
    });
    expect(box).toHaveTextContent("You.com");
    expect(within(box).queryByLabelText("You.com API key")).toBeNull();
    fireEvent.click(picker);
    expect(await screen.findAllByRole("option")).toHaveLength(4);
    expect(screen.queryByRole("option", { name: "You.com" })).toBeNull();
  });

  it("shows a rejected key under the row it was saved from", async () => {
    const { runtime } = setup();
    runtime.server.on("PUT", "/v0/web-search/backends/{backend}/key", () =>
      teamHubErrorResponse(400, "WEB_SEARCH_KEY_REJECTED"),
    );
    const box = await findBox();
    await within(box).findByText("The real-time search engine for AI agents.");
    fireEvent.click(within(box).getByRole("combobox", { name: "Provider" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "Brave Search" }),
    );
    fireEvent.change(within(box).getByLabelText("Brave Search API key"), {
      target: { value: "bad" },
    });
    fireEvent.click(within(box).getByRole("button", { name: "Save key" }));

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

describe("Web search key notice", () => {
  const settled = (answer: DecisionMessageCard["answer"]) => ({
    ...card,
    answer,
    decided_at: "2026-11-20T10:00:00Z",
    decided_by: card.decision_owner,
    status: "answered" as const,
  });

  /** The system line a settled card becomes, as the reader sees it. */
  function noticeText(next: DecisionMessageCard, viewerId: string) {
    const notice = settledCardNotice(next, viewerId);
    return (
      notice &&
      cardNoticeLines(notice, getTranslation())
        .map((line) => line.parts.map((part) => part.text).join(""))
        .join("\n")
    );
  }

  it("names the backend whose key was saved", () => {
    expect(
      noticeText(
        settled({ backend: "tavily", decision: "configured" }),
        "alice",
      ),
    ).toBe("You added a Tavily key");
    expect(
      noticeText(settled({ backend: "brave", decision: "configured" }), "bob"),
    ).toBe("Alice added a Brave Search key instead of Tavily");
  });

  it("keeps a waiting key request a card", () => {
    expect(settledCardNotice(card, "alice")).toBeNull();
  });
});
