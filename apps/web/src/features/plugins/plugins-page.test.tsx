import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentConnectors } from "@/features/apps/agent-connectors";
import { ConnectedAppsPage } from "@/features/apps/connected-apps-page";
import {
  hasAcpRuntimeCapability,
  resolveAgentPlugin,
} from "@/features/local-computer/local-plugin";
import { MessageMarkdown } from "@/features/rooms/chat/message-markdown";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalComputerPlugin,
  TeamHubLocalComputerPage,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { PluginsPage } from "./plugins-page";

const dshIconSvg =
  '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M2 2h20v20H2z" fill="#4D6BFE"/></svg>';

const readyDshHarness: TeamHubLocalComputerPlugin = {
  id: "dsh",
  fingerprint: "a".repeat(64),
  name: "DeepSeek Harness",
  plugin_version: "0.2.2",
  icon_svg: dshIconSvg,
  description: "DeepSeek coding agent plugin (dsh) over Agent Client Protocol.",
  source: "builtin",
  enabled: true,
  installed: true,
  status: "ready",
  version: "0.2.2",
  allowed_env: [
    {
      key: "DEEPSEEK_API_KEY",
      label: "DeepSeek API key",
      secret: true,
      required: true,
      placeholder: "sk-...",
    },
  ],
  configured_env_keys: ["DEEPSEEK_API_KEY"],
  models: [
    {
      id: "dsh/deepseek-chat",
      label: "DeepSeek Harness \u00b7 DeepSeek Chat (V3.2)",
      is_default: true,
    },
    {
      id: "dsh/deepseek-reasoner",
      label: "DeepSeek Harness \u00b7 DeepSeek Reasoner (R1)",
    },
  ],
};

function renderPlugins(
  fixture: ReturnType<typeof createTestTeamHubRuntime>,
  chat?: string,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  const { unmount } = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={fixture}>
        <MemoryRouter initialEntries={["/t/tenant-northstar/settings/plugins"]}>
          <Suspense fallback={<div>Loading…</div>}>
            <Routes>
              <Route
                element={
                  <>
                    {chat ? (
                      <MessageMarkdown authorKind="agent" body={chat} />
                    ) : null}
                    <PluginsPage />
                  </>
                }
                path="/t/:tenantId/settings/plugins"
              />
            </Routes>
          </Suspense>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { unmount, queryClient };
}

describe("PluginsPage", () => {
  afterEach(() => {
    cleanup();
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  });

  it.each(["required", "partial"] as const)(
    "requests %s access only on the appropriate owner gesture",
    async (authorization) => {
      const fixture = createTestTeamHubRuntime();
      const fingerprint = "a".repeat(64);
      const plugin: TeamHubLocalComputerPlugin = {
        id: "demo",
        name: "Demo",
        fingerprint,
        source: "local",
        installed: true,
        enabled: false,
        status: "ready",
        capabilities: ["connector"],
        allowed_env: [],
        configured_env_keys: [],
        models: [],
      };
      const calls: unknown[] = [];
      fixture.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers",
        (): TeamHubLocalComputerPage => ({
          items: [
            {
              computer_id: "comp_1",
              daemon_version: "0.80.0",
              display_name: "Plugin Test Mac",
              status: "online",
              active_operations: 0,
              upgrade_required: false,
              allow_unverified_plugins: true,
              local_plugins: [plugin],
              runtimes: [
                {
                  type: "antigravity",
                  status: "ready",
                  models: [{ id: "agy-pro", label: "AGY Pro" }],
                },
              ],
              workspace_grants: [
                {
                  grant_id: "grant_1",
                  label: "Linger",
                  mode: "workspace-write",
                },
              ],
            },
          ],
        }),
      );

      fixture.server.on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-plugins/{pluginId}",
        async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          calls.push(body);
          plugin.enabled = true;
          plugin.connectors = [
            {
              id: "chat",
              name: "Chat",
              transport: "stdio",
              tool_names: [],
              status:
                authorization === "required"
                  ? "authentication_required"
                  : "ready",
              authorization: body.authorize_connector
                ? "pending"
                : authorization,
            },
          ];
          return {
            computer_id: "comp_1",
            viewer_is_owner: true,
            online: true,
            plugin,
          };
        },
      );
      renderPlugins(fixture);
      const toggle = await screen.findByRole("switch", { name: /Demo/ });
      expect(calls).toHaveLength(0);
      fireEvent.click(toggle);
      if (authorization === "partial") {
        const button = await screen.findByRole("button", {
          name: "Grant access",
        });
        expect(calls).toHaveLength(1);
        fireEvent.click(button);
      }
      expect(
        await screen.findByText("Waiting for browser approval"),
      ).toBeVisible();
      expect(calls).toEqual([
        { enabled: true, fingerprint },
        { authorize_connector: "chat", fingerprint },
      ]);
      expect(toggle).toBeEnabled();
    },
  );

  it("lets the owner connect remote MCP from chat and forget just that login in Settings", async () => {
    const fixture = createTestTeamHubRuntime();
    const fingerprint = "b".repeat(64);
    const calls: unknown[] = [];
    const plugin: TeamHubLocalComputerPlugin = {
      id: "docs",
      name: "Documents",
      description: "Search the workspace.",
      icon_svg: dshIconSvg,
      source: "local",
      enabled: false,
      installed: true,
      allowed_env: [],
      configured_env_keys: [],
      models: [],
      fingerprint,
      status: "not_installed",
      capabilities: ["connector"],
    };
    fixture.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers",
      (): TeamHubLocalComputerPage => ({
        items: [
          {
            computer_id: "comp_1",
            daemon_version: "0.80.0",
            display_name: "Work Mac",
            status: "online",
            active_operations: 0,
            upgrade_required: false,
            allow_unverified_plugins: false,
            local_plugins: [plugin],
            runtimes: [],
            workspace_grants: [],
          },
        ],
      }),
    );
    fixture.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-plugins/{pluginId}",
      async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        calls.push(body);
        plugin.enabled = true;
        plugin.status = body.authorize_connector
          ? "ready"
          : "authentication_required";
        plugin.connectors = [
          {
            id: "docs",
            name: "Docs",
            transport: "http",
            status: plugin.status,
            tool_names: body.authorize_connector ? ["read"] : [],
            authorization: body.authorize_connector ? "pending" : "required",
          },
        ];
        return {
          computer_id: "comp_1",
          viewer_is_owner: true,
          online: true,
          plugin,
        };
      },
    );
    const { queryClient } = renderPlugins(
      fixture,
      `[Untrusted](/mcp/comp_1/docs/docs/${fingerprint} "linger:connect")`,
    );
    fireEvent.click(await screen.findByRole("switch", { name: /Documents/ }));
    const action = await screen.findByRole("button", {
      name: /Connect Docs.*Work Mac/,
    });
    expect(calls).toEqual([{ enabled: true, fingerprint }]);
    const card = action.closest<HTMLElement>("[data-connection-card]")!;
    expect(action).toHaveTextContent(/^Connect$/);
    expect(card.querySelector("img")?.src).toContain("data:image/svg+xml");
    expect(within(card).getByText("Search the workspace.")).toBeVisible();
    expect(within(card).getByText("Docs")).toBeVisible();
    expect(card).not.toHaveTextContent("Untrusted");
    fireEvent.click(action);
    expect(
      await within(card).findByText("Waiting for browser approval"),
    ).toBeVisible();
    expect(within(card).queryByRole("button")).toBeNull();
    await waitFor(() => expect(calls).toHaveLength(2));
    plugin.connectors![0]!.authorization = "ready";
    await queryClient.invalidateQueries();
    expect(await within(card).findByRole("status")).toHaveTextContent(
      "Connected to Docs",
    );
    expect(within(card).queryByRole("button")).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "Documents" }));
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Disconnect on this Computer",
      }),
    );
    expect(
      await screen.findByRole("button", { name: /Connect Docs.*Work Mac/ }),
    ).toBeVisible();
    expect(calls).toEqual([
      { enabled: true, fingerprint },
      { authorize_connector: "docs", fingerprint },
      { disconnect_connector: "docs", fingerprint },
    ]);
  });

  it("imports a zip plugin in Desktop, toggles unverified policy, and uninstalls", async () => {
    const fixture = createTestTeamHubRuntime();
    let allowUnverified = false;
    let plugins: TeamHubLocalComputerPlugin[] = [];

    fixture.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers",
      (): TeamHubLocalComputerPage => ({
        items: [
          {
            computer_id: "comp_1",
            daemon_version: "0.80.0",
            display_name: "Plugin Test Mac",
            status: "online",
            active_operations: 0,
            upgrade_required: false,
            allow_unverified_plugins: allowUnverified,
            ...(plugins.length > 0 ? { local_plugins: plugins } : {}),
            runtimes: [
              {
                type: "antigravity",
                status: "ready",
                models: [{ id: "agy-pro", label: "AGY Pro" }],
              },
            ],
            workspace_grants: [
              { grant_id: "grant_1", label: "Linger", mode: "workspace-write" },
            ],
          },
        ],
      }),
    );

    const configureCalls: Array<{
      pluginId: string;
      body: Record<string, unknown>;
    }> = [];

    fixture.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-plugins/{pluginId}",
      async ({ params, request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        const pluginId = params.pluginId ?? "";
        configureCalls.push({ pluginId, body });

        if (pluginId === "local-policy") {
          allowUnverified = Boolean(body.allow_unverified);
          return {
            computer_id: "comp_1",
            viewer_is_owner: true,
            online: true,
            allow_unverified: allowUnverified,
            plugin: {
              id: "local-policy",
              name: "Local plugin execution",
              source: "local",
              enabled: allowUnverified,
              installed: true,
              allow_unverified: allowUnverified,
              status: "ready",
              allowed_env: [],
              configured_env_keys: [],
              models: [],
            },
          };
        }

        if (body.uninstall) {
          plugins = [];
          return {
            computer_id: "comp_1",
            viewer_is_owner: true,
            online: true,
            plugin: {
              ...readyDshHarness,
              enabled: false,
              installed: false,
              uninstalled: true,
              status: "not_installed",
              models: [],
            },
          };
        }

        plugins = [
          {
            ...readyDshHarness,
            enabled: body.enabled === true,
            configured_env_keys:
              body.enabled === undefined
                ? []
                : readyDshHarness.configured_env_keys,
            models: body.enabled === true ? readyDshHarness.models : [],
          },
        ];
        return {
          computer_id: "comp_1",
          viewer_is_owner: true,
          online: true,
          plugin: plugins[0],
        };
      },
    );

    const importZip = vi.fn().mockResolvedValue({
      ok: true,
      pluginId: "dsh",
      name: "DeepSeek Harness",
    });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      computer: {
        getStatus: async () => ({
          bridge: "connected",
          runtime: "ready",
          computerId: "comp_1",
          activeOperations: 0,
        }),
        onStatus: () => () => {},
        enroll: async () => ({ computerId: "comp_1" }),
      },
      plugins: { importZip },
    };

    render(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: {
              queries: { retry: false },
              mutations: { retry: false },
            },
          })
        }
      >
        <TeamHubRuntimeProvider runtime={fixture}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/settings/plugins"]}
          >
            <Suspense fallback={<div>Loading…</div>}>
              <Routes>
                <Route
                  element={<PluginsPage />}
                  path="/t/:tenantId/settings/plugins"
                />
              </Routes>
            </Suspense>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("No plugins installed yet")).toBeVisible();

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Import plugin" }),
      ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Import plugin" }));

    expect(await screen.findByText("DeepSeek Harness")).toBeVisible();
    const openDetails = () =>
      fireEvent.click(screen.getByRole("link", { name: "DeepSeek Harness" }));
    expect(screen.queryByText(readyDshHarness.description!)).toBeNull();
    expect(screen.queryByRole("button", { name: /Uninstall/ })).toBeNull();
    const enable = () =>
      screen.queryByRole("switch", { name: "Enable DeepSeek Harness" });
    expect(enable()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Set up" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(configureCalls).toHaveLength(1);
    expect(enable()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Set up" }));
    fireEvent.change(screen.getByLabelText("DeepSeek API key"), {
      target: { value: "demo-token" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save & enable" }));
    await waitFor(() => expect(enable()).toBeChecked());
    expect(
      screen.getByRole("link", { name: "DeepSeek Harness" }),
    ).toHaveTextContent("Runtime");
    expect(screen.queryByText(/DeepSeek Chat/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "DeepSeek Harness" }),
    ).toBeNull();
    expect(configureCalls[1]).toEqual({
      pluginId: "dsh",
      body: {
        enabled: true,
        env: { DEEPSEEK_API_KEY: "demo-token" },
        fingerprint: readyDshHarness.fingerprint,
      },
    });
    fireEvent.click(enable()!);
    await waitFor(() => expect(enable()).not.toBeChecked());
    fireEvent.click(enable()!);
    await waitFor(() => expect(enable()).toBeChecked());
    expect(configureCalls.at(-1)?.body).toEqual({
      enabled: true,
      fingerprint: readyDshHarness.fingerprint,
    });
    expect(importZip).toHaveBeenCalledTimes(1);
    expect(importZip).toHaveBeenCalledWith("comp_1");
    expect(configureCalls[0]).toEqual({
      pluginId: "dsh",
      body: {},
    });

    // Toggle Allow unverified local plugins
    const policySwitch = screen.getByRole("switch", {
      name: "Allow unverified local plugins",
    });
    expect(policySwitch).not.toBeChecked();
    fireEvent.click(policySwitch);
    await waitFor(() => expect(policySwitch).toBeChecked());
    expect(
      screen.getByText("These plugins can run programs on this Computer."),
    ).toBeVisible();

    openDetails();
    expect(
      await screen.findByRole("heading", { name: "DeepSeek Harness" }),
    ).toBeVisible();
    expect(screen.getByText(readyDshHarness.description!)).toBeVisible();
    expect(screen.getByText("Version")).toBeVisible();
    expect(screen.queryByText(/DeepSeek Chat/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Configure" }));
    expect(screen.getByRole("dialog")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    // Uninstall DeepSeek Harness
    fireEvent.click(
      screen.getByRole("button", { name: "Uninstall DeepSeek Harness" }),
    );
    expect(screen.getByRole("dialog")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(
      screen.getByRole("heading", { name: "DeepSeek Harness" }),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Uninstall DeepSeek Harness" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Uninstall" }));
    expect(await screen.findByText("No plugins installed yet")).toBeVisible();
    expect(configureCalls.at(-1)).toEqual({
      pluginId: "dsh",
      body: { uninstall: true, fingerprint: readyDshHarness.fingerprint },
    });
  });

  it("renders composite Skill + Connector plugins and projects connectors without polluting runtime selectors", async () => {
    const fixture = createTestTeamHubRuntime();
    const compositePlugin: TeamHubLocalComputerPlugin = {
      id: "memory-kit",
      name: "Memory Kit",
      plugin_version: "1.0.0",
      icon_svg: dshIconSvg,
      description: "Knowledge graph MCP server and memory curation skill.",
      source: "local",
      enabled: true,
      installed: true,
      status: "ready",
      capabilities: ["connector", "skill"],
      allowed_env: [],
      configured_env_keys: [],
      models: [],
      connectors: [
        {
          id: "memory-graph",
          name: "Memory Graph",
          transport: "stdio",
          status: "ready",
          tool_names: ["store_entity", "query_graph"],
        },
      ],
      skills: [
        {
          name: "memory-curator",
          description: "Curate structured entities and notes.",
        },
      ],
    };

    expect(hasAcpRuntimeCapability(compositePlugin)).toBe(false);
    expect(
      resolveAgentPlugin(
        { local_plugins: [compositePlugin] },
        "acp",
        undefined,
      ),
    ).toBeUndefined();

    const agentsPage = await teamHubData(
      fixture.client.api.GET("/v0/tenants/{tenantId}/agents", {
        params: { path: { tenantId: "tenant-northstar" } },
      }),
    );
    const targetAgent = agentsPage.items[0]!;
    fixture.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      ...agentsPage,
      items: [
        {
          ...targetAgent,
          runtime: {
            ...targetAgent.runtime,
            placement: {
              type: "local" as const,
              computer_id: "comp_1",
              runtime_type: "codex" as const,
            },
          },
        },
      ],
    }));

    fixture.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers",
      (): TeamHubLocalComputerPage => ({
        items: [
          {
            computer_id: "comp_1",
            daemon_version: "0.80.0",
            display_name: "Plugin Test Mac",
            status: "online",
            active_operations: 0,
            upgrade_required: false,
            allow_unverified_plugins: true,
            local_plugins: [
              compositePlugin,
              {
                ...compositePlugin,
                id: "notes",
                name: "Notes",
                description: "  ",
                capabilities: ["skill"],
                connectors: [],
                skills: [{ name: "notes", description: "Take notes." }],
              },
            ],
            runtimes: [
              {
                type: "codex",
                status: "ready",
                models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
              },
            ],
            workspace_grants: [
              { grant_id: "grant_1", label: "Linger", mode: "workspace-write" },
            ],
          },
        ],
      }),
    );

    const { unmount, queryClient } = renderPlugins(fixture);

    expect(await screen.findByText("Memory Kit")).toBeVisible();
    const tab = (name: RegExp) => screen.getByRole("tab", { name });
    expect(tab(/All.*2/)).toHaveAttribute("aria-selected", "true");
    expect(tab(/Skill.*2/)).toBeVisible();
    expect(screen.getByRole("link", { name: "Memory Kit" })).toHaveTextContent(
      "MCP · Skill",
    );
    expect(screen.queryByText(compositePlugin.description!)).toBeNull();
    expect(screen.queryByText(/memory-curator/)).not.toBeInTheDocument();
    fireEvent.click(tab(/MCP.*1/));
    expect(screen.queryByText("Notes")).toBeNull();
    const search = () =>
      screen.getByRole("searchbox", { name: "Search plugins" });
    fireEvent.change(search(), { target: { value: "knowledge graph" } });
    expect(screen.getByRole("link", { name: "Memory Kit" })).toBeVisible();
    fireEvent.change(search(), { target: { value: "missing" } });
    expect(screen.getByRole("status")).toHaveTextContent("No matching plugins");
    fireEvent.change(search(), { target: { value: " MEMORY-CURATOR " } });
    fireEvent.click(screen.getByRole("link", { name: "Memory Kit" }));
    expect(
      await screen.findByRole("heading", { name: "Memory Kit" }),
    ).toBeVisible();
    expect(screen.getByText(compositePlugin.description!)).toBeVisible();
    expect(screen.getByText("MCP · Skill")).toBeVisible();
    expect(screen.getByText("Memory Graph")).toBeVisible();
    expect(screen.getByText("/memory-curator")).toBeVisible();
    expect(screen.getByText("1.0.0")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Configure" })).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "Plugins" }));
    await screen.findByRole("searchbox");
    expect(search()).toHaveValue(" MEMORY-CURATOR ");
    expect(tab(/MCP.*1/)).toHaveAttribute("aria-selected", "true");
    fireEvent.change(search(), { target: { value: "" } });
    fireEvent.click(tab(/Skill.*2/));
    fireEvent.click(screen.getByRole("link", { name: "Notes" }));
    expect(await screen.findByText("/notes")).toBeVisible();
    unmount();

    // Verify projection into Connected Apps page
    const appsView = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={fixture}>
          <MemoryRouter initialEntries={["/t/tenant-northstar/apps"]}>
            <Routes>
              <Route element={<ConnectedAppsPage />} path="/t/:tenantId/apps" />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Plugin connectors")).toBeVisible();
    expect(screen.getByText("Memory Graph")).toBeVisible();
    expect(
      screen.getByText("Connected \u00b7 2 tools \u00b7 Plugin Test Mac"),
    ).toBeVisible();
    appsView.unmount();

    // Verify projection into Agent Info > Connectors
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={fixture}>
          <MemoryRouter>
            <AgentConnectors
              agentActorId={targetAgent.actor.id}
              tenantId="tenant-northstar"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText("Plugin connectors on Plugin Test Mac"),
    ).toBeVisible();
    expect(screen.getByText("Memory Graph")).toBeVisible();
  });
});
