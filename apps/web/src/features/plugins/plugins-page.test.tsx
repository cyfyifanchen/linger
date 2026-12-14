import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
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

describe("PluginsPage", () => {
  afterEach(() => {
    cleanup();
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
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

    const importDroppedZip = vi
      .fn()
      .mockResolvedValue({ ok: false, canceled: true });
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
      plugins: { importZip, importDroppedZip },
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
    const page = screen.getByRole("main");
    const file = new File(["zip"], "new.ZIP");
    const dataTransfer = { types: ["Files"], files: [file] };
    fireEvent.dragOver(page, { dataTransfer });
    expect(screen.getByText("Drop a ZIP to import")).toBeVisible();
    for (const files of [[new File(["not zip"], "bad.txt")], [file, file]]) {
      fireEvent.drop(page, { dataTransfer: { ...dataTransfer, files } });
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Drop one ZIP file at a time.",
      );
    }
    expect(importDroppedZip).not.toHaveBeenCalled();
    fireEvent.drop(page, { dataTransfer });
    await waitFor(() =>
      expect(importDroppedZip).toHaveBeenCalledWith("comp_1", file),
    );
    expect(importZip).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Import plugin" }),
      ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Import plugin" }));

    expect(await screen.findByText("DeepSeek Harness")).toBeVisible();
    const header = screen.getByRole("button", {
      name: /DeepSeek Harness Runtime/,
    });
    expect(
      screen.queryByText(readyDshHarness.description!),
    ).not.toBeInTheDocument();
    fireEvent.click(header);
    expect(screen.getByText(readyDshHarness.description!)).toBeVisible();
    expect(screen.queryByText("v0.2.2")).not.toBeInTheDocument();
    expect(screen.queryByText(/Shared by all Agents/)).not.toBeInTheDocument();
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
    expect(screen.getByText(readyDshHarness.description!)).toBeVisible();
    expect(screen.queryByText(/DeepSeek Chat/)).not.toBeInTheDocument();
    fireEvent.click(header);
    expect(
      screen.queryByText(readyDshHarness.description!),
    ).not.toBeInTheDocument();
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

    // Uninstall DeepSeek Harness
    fireEvent.click(
      screen.getByRole("button", { name: "Uninstall DeepSeek Harness" }),
    );
    expect(screen.getByRole("dialog")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("DeepSeek Harness")).toBeVisible();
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

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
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

    expect(await screen.findByText("Memory Kit")).toBeVisible();
    expect(screen.getByText("MCP · Skill")).toBeVisible();
    expect(screen.queryByText(/memory-curator/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Memory Kit MCP/ }));
    expect(screen.getByText(compositePlugin.description!)).toBeVisible();
    expect(
      screen.queryByText(/Memory Graph|memory-curator/),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Notes")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /^Notes/ }),
    ).not.toBeInTheDocument();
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
