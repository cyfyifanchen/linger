import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWebSearchBackend } from "@/features/teamhub/teamhub-types";
import { webSearchBackendsQueryOptions } from "@/features/web-search/web-search-backends";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { ConnectedAppsPage } from "./connected-apps-page";

describe("Web search connectors", () => {
  afterEach(() => vi.restoreAllMocks());

  it("lists every backend after the app groups and filters to them", async () => {
    const runtime = createTestTeamHubRuntime();
    renderPage(runtime);

    const section = await screen.findByRole("region", { name: "Web search" });
    // Only API-key search providers appear; keyless scrapers are removed.
    expect(cardNames(section)).toEqual([
      "Tavily",
      "Brave Search",
      "Firecrawl",
      "Exa",
    ]);
    expect(card(section, "Tavily")).not.toHaveTextContent(
      "The real-time search engine for AI agents.",
    );
    expect(
      within(card(section, "Tavily")).getByRole("button", {
        name: "Connect Tavily",
      }),
    ).toBeVisible();

    fireEvent.click(
      within(
        screen.getByRole("group", { name: "Connector categories" }),
      ).getByRole("button", { name: "Web search" }),
    );
    expect(
      screen.queryByRole("region", { name: "Application connections" }),
    ).toBeNull();
    expect(screen.queryByRole("heading", { level: 2 })).toBeNull();
    const searchOnly = screen.getByRole("region", { name: "Web search" });
    expect(cardNames(searchOnly)).toHaveLength(4);
    fireEvent.click(
      within(card(searchOnly, "Exa")).getByRole("button", {
        name: "Connect Exa",
      }),
    );
    expect(await screen.findByRole("dialog", { name: "Exa" })).toBeVisible();
  });

  it("shows each provider's live quota on its card", async () => {
    const runtime = createTestTeamHubRuntime();
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
    setBackends(runtime, {
      brave: saved({
        quota: {
          from: "last_response",
          limit: 1000,
          observed_at: twoHoursAgo,
          remaining: 986,
          unit: "requests",
        },
      }),
      firecrawl: saved({
        quota: { from: "unavailable", reason: "provider_unavailable" },
      }),
      tavily: saved({
        quota: {
          from: "provider",
          limit: 1000,
          remaining: 812,
          unit: "credits",
        },
      }),
      exa: saved({
        key_state: "rejected",
        quota: { from: "unavailable", reason: "key_rejected" },
        status: "key_rejected",
      }),
    });
    renderPage(runtime);

    const section = await screen.findByRole("region", { name: "Web search" });
    expect(card(section, "Tavily")).toHaveTextContent(
      "Connected · 812 / 1,000 credits left",
    );
    expect(card(section, "Brave Search")).toHaveTextContent(
      "986 / 1,000 requests left, as of the last search 2 hours ago",
    );
    expect(card(section, "Firecrawl")).toHaveTextContent(
      "Usage unavailable right now",
    );
    expect(card(section, "Exa")).toHaveTextContent("Key rejected");
  });

  it("saves a key from the dialog without the Composio key flow", async () => {
    const runtime = createTestTeamHubRuntime();
    vi.spyOn(runtime.client, "listExternalApps").mockResolvedValue({
      ...(await runtime.client.listExternalApps()),
      provider_configured: false,
      provider_key: { can_save: true, source: "none" },
    });
    const composioKey = vi.spyOn(runtime.client, "saveExternalProviderKey");
    const bodies: unknown[] = [];
    runtime.server.on(
      "PUT",
      "/v0/web-search/backends/{backend}/key",
      ({ body }) => {
        bodies.push(body);
        setBackends(runtime, {
          tavily: saved({
            quota: {
              from: "provider",
              limit: 1000,
              remaining: 1000,
              unit: "credits",
            },
          }),
        });
        return backend(runtime, "tavily");
      },
    );
    renderPage(runtime);

    const section = await screen.findByRole("region", { name: "Web search" });
    fireEvent.click(within(section).getByRole("button", { name: "Tavily" }));
    const dialog = await screen.findByRole("dialog", { name: "Tavily" });
    expect(dialog).toHaveTextContent("DoesSearches the web and reads pages");
    expect(
      within(dialog).getByRole("link", { name: /app\.tavily\.com\/home/ }),
    ).toHaveAttribute("href", "https://app.tavily.com/home");
    expect(
      within(dialog).queryByRole("button", { name: "Make default" }),
    ).toBeNull();
    fireEvent.change(within(dialog).getByLabelText("Tavily API key"), {
      target: { value: " tvly-new " },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save key" }));

    expect(
      await within(dialog).findByRole("button", { name: "Replace key" }),
    ).toBeVisible();
    expect(bodies).toEqual([{ api_key: "tvly-new" }]);
    expect(
      within(dialog).getByRole("button", { name: "Remove key" }),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: "Make default" }),
    ).toBeVisible();
    expect(card(section, "Tavily")).toHaveTextContent(
      "Connected · 1,000 / 1,000 credits left",
    );
    expect(composioKey).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("dialog", { name: /Connect/ }),
    ).not.toBeInTheDocument();
  });

  it("makes a backend the default, clears it, and removes its key", async () => {
    const runtime = createTestTeamHubRuntime();
    setBackends(runtime, { tavily: saved() });
    const requests: string[] = [];
    runtime.server
      .on("PUT", "/v0/web-search/default", ({ body }) => {
        requests.push(`default ${JSON.stringify(body)}`);
        runtime.seed.webSearch = {
          ...runtime.seed.webSearch,
          chosen_default_search: "tavily",
          default_search: "tavily",
        };
        return { chosen_default_search: "tavily", default_search: "tavily" };
      })
      .on("DELETE", "/v0/web-search/default", () => {
        requests.push("clear default");
        const { chosen_default_search: _chosen, ...rest } =
          runtime.seed.webSearch;
        runtime.seed.webSearch = { ...rest, default_search: "tavily" };
        return { default_search: "tavily" };
      })
      .on("DELETE", "/v0/web-search/backends/{backend}/key", ({ params }) => {
        requests.push(`remove ${params.backend}`);
        setBackends(runtime, {
          tavily: {
            key_state: "none",
            quota: { from: "unavailable", reason: "no_key" },
            status: "key_required",
          },
        });
        return undefined;
      });
    renderPage(runtime);

    const section = await screen.findByRole("region", { name: "Web search" });
    fireEvent.click(within(section).getByRole("button", { name: "Tavily" }));
    const dialog = await screen.findByRole("dialog", { name: "Tavily" });

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Make default" }),
    );
    fireEvent.click(
      await within(dialog).findByRole("button", { name: "Clear default" }),
    );
    expect(
      await within(dialog).findByRole("button", { name: "Make default" }),
    ).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove key" }));
    expect(
      await within(dialog).findByRole("button", { name: "Save key" }),
    ).toBeVisible();
    expect(requests).toEqual([
      'default {"backend":"tavily"}',
      "clear default",
      "remove tavily",
    ]);
    expect(
      within(card(section, "Tavily")).getByRole("button", {
        name: "Connect Tavily",
      }),
    ).toBeVisible();
  });

  it("keeps only backends with a saved key under Connected only", async () => {
    const runtime = createTestTeamHubRuntime();
    setBackends(runtime, {
      firecrawl: saved({ key_state: "rejected", status: "key_rejected" }),
      tavily: saved(),
    });
    renderPage(runtime);

    await screen.findByRole("region", { name: "Web search" });
    fireEvent.click(screen.getByRole("switch", { name: "Connected only" }));
    expect(
      cardNames(
        screen.getByRole("region", { name: "Application connections" }),
      ),
    ).toEqual(["Gmail"]);
    expect(
      cardNames(screen.getByRole("region", { name: "Web search" })),
    ).toEqual(["Tavily", "Firecrawl"]);
  });

  it("hides Web search under Connected only when no search key is saved and shows empty state under Web search tab", async () => {
    const runtime = createTestTeamHubRuntime();
    renderPage(runtime);

    await screen.findByRole("region", { name: "Web search" });
    fireEvent.click(screen.getByRole("switch", { name: "Connected only" }));
    expect(screen.queryByRole("region", { name: "Web search" })).toBeNull();

    fireEvent.click(
      within(
        screen.getByRole("group", { name: "Connector categories" }),
      ).getByRole("button", { name: "Web search" }),
    );
    const section = screen.getByRole("region", { name: "Web search" });
    expect(
      within(section).getByText("No connected apps in this category."),
    ).toBeVisible();
    expect(within(section).queryByText("Local search")).toBeNull();
    expect(
      within(section).queryByText("Authorized signed-in sites"),
    ).toBeNull();
    fireEvent.click(
      within(section).getByRole("button", { name: "Clear filter" }),
    );
    expect(
      screen.getByRole("switch", { name: "Connected only" }),
    ).not.toBeChecked();
    expect(
      within(section).getByRole("button", { name: "Tavily" }),
    ).toBeVisible();
  });

  it("recognizes connections in other categories when only Web search is connected", async () => {
    const runtime = createTestTeamHubRuntime();
    vi.spyOn(runtime.client, "listExternalConnections").mockResolvedValue({
      connections: [],
    });
    setBackends(runtime, { tavily: saved() });
    renderPage(runtime);

    const search = await screen.findByRole("region", { name: "Web search" });
    fireEvent.click(screen.getByRole("switch", { name: "Connected only" }));
    expect(cardNames(search)).toEqual(["Tavily"]);
    expect(screen.getByText("1 connector shown")).toHaveAttribute(
      "role",
      "status",
    );

    const messaging = screen.getByRole("button", { name: "Messaging" });
    fireEvent.click(messaging);
    expect(
      screen.getByText("No connected apps in this category."),
    ).toBeVisible();
    expect(screen.getByText("0 connectors shown")).toHaveAttribute(
      "role",
      "status",
    );
    fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    expect(messaging).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("2 connectors shown")).toHaveAttribute(
      "role",
      "status",
    );
  });

  it("announces only visible connectors when Web search refetch fails with cached data", async () => {
    const runtime = createTestTeamHubRuntime();
    setBackends(runtime, { tavily: saved() });
    const { queryClient } = renderPage(runtime);
    const search = await screen.findByRole("region", { name: "Web search" });
    fireEvent.click(screen.getByRole("switch", { name: "Connected only" }));
    expect(cardNames(search)).toEqual(["Tavily"]);
    expect(screen.getByText("2 connectors shown")).toHaveAttribute(
      "role",
      "status",
    );

    runtime.server.on("GET", "/v0/web-search/backends", () =>
      teamHubErrorResponse(503, "WEB_SEARCH_UNAVAILABLE"),
    );
    const { queryKey } = webSearchBackendsQueryOptions(runtime.client);
    await act(() => queryClient.refetchQueries({ queryKey }));
    expect(queryClient.getQueryData(queryKey)).toBeDefined();
    expect(await within(search).findByRole("alert")).toBeVisible();
    expect(within(search).queryByRole("article")).toBeNull();
    expect(screen.getByRole("button", { name: "Gmail" })).toBeVisible();
    expect(screen.getByText("1 connector shown")).toHaveAttribute(
      "role",
      "status",
    );
  });

  it("waits for Web search before announcing the combined result count", async () => {
    const runtime = createTestTeamHubRuntime();
    setBackends(runtime, { tavily: saved() });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtime.server.on("GET", "/v0/web-search/backends", async () => {
      await pending;
      return runtime.seed.webSearch;
    });
    renderPage(runtime);

    expect(await screen.findByText("Loading web search...")).toBeVisible();
    fireEvent.click(screen.getByRole("switch", { name: "Connected only" }));
    expect(screen.getByRole("button", { name: "Gmail" })).toBeVisible();
    expect(screen.queryByText(/connectors? shown/)).toBeNull();

    release();
    expect(await screen.findByText("2 connectors shown")).toHaveAttribute(
      "role",
      "status",
    );
  });

  it("does not announce an empty result when Web search alone cannot load", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/web-search/backends", () =>
      teamHubErrorResponse(503, "WEB_SEARCH_UNAVAILABLE"),
    );
    renderPage(runtime, "/apps?category=web-search");

    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.queryByText(/connectors? shown/)).toBeNull();
  });

  it("explains a server that cannot store keys instead of showing a field", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.seed.webSearch = {
      ...runtime.seed.webSearch,
      can_save_keys: false,
    };
    renderPage(runtime);

    const section = await screen.findByRole("region", { name: "Web search" });
    fireEvent.click(within(section).getByRole("button", { name: "Tavily" }));
    const dialog = await screen.findByRole("dialog", { name: "Tavily" });
    expect(dialog).toHaveTextContent("TEAMHUB_SECRET_ENCRYPTION_KEY");
    expect(within(dialog).queryByLabelText("Tavily API key")).toBeNull();
  });

  it("activates Web search from ?category=web-search without rendering local search or authorized sites cards", async () => {
    const runtime = createTestTeamHubRuntime();
    renderPage(runtime, "/apps?category=web-search");

    const section = await screen.findByRole("region", { name: "Web search" });
    expect(screen.getByRole("button", { name: "Web search" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(within(section).queryByText("Local search")).toBeNull();
    expect(
      within(section).queryByText("Authorized signed-in sites"),
    ).toBeNull();
  });
});

function saved(
  change: Partial<TeamHubWebSearchBackend> = {},
): Partial<TeamHubWebSearchBackend> {
  return { key_state: "verified", status: "ready", ...change };
}

function setBackends(
  runtime: TestTeamHubRuntime,
  changes: Partial<Record<string, Partial<TeamHubWebSearchBackend>>>,
) {
  runtime.seed.webSearch = {
    ...runtime.seed.webSearch,
    backends: runtime.seed.webSearch.backends.map((entry) => ({
      ...entry,
      ...changes[entry.id],
    })),
  };
}

function backend(runtime: TestTeamHubRuntime, id: string) {
  return runtime.seed.webSearch.backends.find((entry) => entry.id === id);
}

function cardNames(region: HTMLElement) {
  return within(region)
    .getAllByRole("article")
    .map((entry) => within(entry).getAllByRole("button")[0]!.ariaLabel);
}

function card(region: HTMLElement, name: string) {
  return within(region).getByRole("button", { name }).closest("article")!;
}

function renderPage(runtime: TestTeamHubRuntime, initialEntry = "/apps") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    queryClient,
    ...render(
      <MemoryRouter initialEntries={[initialEntry]}>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <ConnectedAppsPage />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    ),
  };
}
