import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { Suspense } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { teamHubData } from "@/features/teamhub/teamhub-api";

import {
  acceptDirectRooms,
  acceptTenantAgentCreation,
  createTestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalComputerPage,
  TeamHubLocalComputerPlugin,
  TeamHubTenantAgent,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";

import {
  tenantAgentAvailabilityQueryOptions,
  tenantAgentsQueryOptions,
} from "@/features/rooms/room-queries";
import { tenantLocalModelsQueryKey } from "@/features/local-models/local-models-queries";

import { ComputersPage } from "./computers-page";
import {
  localComputersQueryKey,
  localComputersQueryOptions,
} from "./local-computer-queries";
import { publishLocalComputerEnrollment } from "./local-computer-enrollment-events";

describe("ComputersPage", () => {
  it("links a Computer to its Local models page without reading its models", async () => {
    const runtime = await authenticatedFixture();
    runtime.seed.localComputers = runtime.seed.localComputers.filter(
      (computer) => computer.computer_id === "computer-offline-lab",
    );
    const queryClient = await renderPage(runtime);

    const detail = await screen.findByRole("region", {
      name: "Offline Lab Mac details",
    });
    expect(within(detail).getByRole("status")).toHaveTextContent("Offline");
    expect(
      within(detail).getByRole("link", { name: /Manage local models/ }),
    ).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/models?computer=computer-offline-lab",
    );
    fireEvent.click(
      within(detail).getByRole("button", { name: "Remove computer" }),
    );
    expect(
      await screen.findByRole("dialog", { name: "Remove Local Computer" }),
    ).toBeVisible();

    // Model downloads and loads live on the Local models page only: the
    // Computers page neither reads nor shows them.
    expect(
      runtime.server.requestsTo(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
      ),
    ).toHaveLength(0);
    expect(
      queryClient
        .getQueryCache()
        .findAll({ queryKey: tenantLocalModelsQueryKey("tenant-northstar") }),
    ).toHaveLength(0);
    expect(
      screen.queryByRole("region", { name: "Background model services" }),
    ).not.toBeInTheDocument();
  });

  it("shows each runtime plugin, reuses setup and follows inventory changes", async () => {
    const runtime = await authenticatedFixture();
    const client = await renderPage(runtime);
    const key = localComputersQueryKey("tenant-northstar");
    const inventory = structuredClone(
      client.getQueryData<TeamHubLocalComputerPage>(key)!,
    );
    const computer = inventory.items.find(
      (item) => item.display_name === "Jenny's Mac",
    )!;
    computer.daemon_version = "0.80.0";
    computer.runtimes = [{ type: "codex", status: "ready", models: [] }];
    const plugin: TeamHubLocalComputerPlugin = {
      id: "orchid",
      name: "Orchid",
      source: "local",
      installed: true,
      enabled: true,
      status: "ready",
      allowed_env: [],
      configured_env_keys: [],
      models: [],
      capabilities: ["runtime"],
    };
    computer.local_plugins = [
      {
        ...plugin,
        id: "empty",
        name: "Empty",
        installed: false,
        status: "not_installed",
      },
      { ...plugin },
      {
        ...plugin,
        id: "paused",
        name: "Paused",
        enabled: false,
        status: "not_installed",
      },
      {
        ...plugin,
        id: "iris",
        name: "Iris",
        status: "authentication_required",
      },
      {
        ...plugin,
        id: "notes",
        name: "Notes",
        capabilities: ["skill", "connector"],
      },
    ];
    act(() => {
      client.setQueryData(key, inventory);
    });
    const harness = within(
      await screen.findByRole("region", { name: "Harness" }),
    );
    expect(harness.queryByText("Notes")).toBeNull();
    for (const name of ["Codex", "Iris", "Orchid", "Paused"]) {
      for (const missing of ["Claude Code", "Empty"]) {
        expect(
          harness
            .getByText(name)
            .compareDocumentPosition(harness.getByText(missing)) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
      }
    }
    expect(harness.getByRole("button", { name: /Iris/ })).toHaveTextContent(
      "Configure",
    );
    fireEvent.click(harness.getByRole("button", { name: "Orchid" }));
    expect(
      await screen.findByRole("dialog", { name: "Configure Orchid" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    act(() => {
      client.setQueryData(key, {
        ...inventory,
        items: [{ ...computer, local_plugins: [] }],
      });
    });
    await vi.waitFor(() => expect(harness.queryByText("Orchid")).toBeNull());
    expect(harness.getByText("Codex")).toBeVisible();
  });

  it("shows only the current Computer, with no list, count, or link to another", async () => {
    const runtime = await authenticatedFixture();
    await renderPage(
      runtime,
      "/t/tenant-northstar/computers?computer=computer-legacy-mac",
    );

    // In a browser the current Computer is the online one; a link to
    // another Computer does not change that.
    expect(
      await screen.findByRole("region", { name: "Jenny's Mac details" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("list", { name: "Local computers directory" }),
    ).toBeNull();
    expect(screen.queryByText(/^\d+ computers?$/u)).toBeNull();
    expect(screen.queryByRole("button", { name: "All computers" })).toBeNull();
    expect(screen.queryByText("Legacy Mac")).toBeNull();
  });

  it("keeps showing the same Computer when another online Computer is seen more recently", async () => {
    const runtime = await authenticatedFixture();
    const queryClient = await renderPage(runtime);
    expect(
      await screen.findByRole("region", { name: "Jenny's Mac details" }),
    ).toBeVisible();

    const inventory = structuredClone(
      queryClient.getQueryData<TeamHubLocalComputerPage>(
        localComputersQueryKey("tenant-northstar"),
      )!,
    );
    const shown = inventory.items.find(
      (computer) => computer.display_name === "Jenny's Mac",
    )!;
    // Fractional seconds sort before "Z" as text but are later in time.
    shown.last_seen_at = "2026-07-31T10:00:00Z";
    inventory.items.push({
      ...shown,
      computer_id: "computer-second-online",
      display_name: "Second Mac",
      last_seen_at: "2026-07-31T10:00:00.5Z",
    });
    act(() => {
      queryClient.setQueryData(
        localComputersQueryKey("tenant-northstar"),
        inventory,
      );
    });

    expect(
      screen.getByRole("region", { name: "Jenny's Mac details" }),
    ).toBeVisible();
    expect(screen.queryByText("Second Mac")).toBeNull();
  });

  it("shows the Computer this desktop runs on even while it is offline", async () => {
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      computer: {
        getStatus: vi.fn(async () => ({ computerId: "computer-offline-lab" })),
        onStatus: vi.fn(() => () => undefined),
      },
    };
    try {
      const runtime = await authenticatedFixture();
      await renderPage(runtime);

      expect(
        await screen.findByRole("region", { name: "Offline Lab Mac details" }),
      ).toBeVisible();
      expect(screen.queryByText("Jenny's Mac")).toBeNull();
    } finally {
      delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    }
  });

  it("waits for the exact server when another user's Computer connects first", async () => {
    const runtime = await authenticatedFixture();
    const queryClient = await renderPage(runtime);
    fireEvent.click(
      await screen.findByRole("button", { name: "Connect a Local Computer" }),
    );
    act(() => {
      publishLocalComputerEnrollment({
        computerId: "expected-server",
        tenantId: "tenant-northstar",
      });
      queryClient.setQueryData(
        localComputersQueryKey("tenant-northstar"),
        replacementComputerInventory(),
      );
    });
    expect(screen.getByRole("button", { name: "Done" })).toBeDisabled();
    const inventory = replacementComputerInventory();
    inventory.items[0]!.computer_id = "expected-server";
    act(() => {
      queryClient.setQueryData(
        localComputersQueryKey("tenant-northstar"),
        inventory,
      );
    });
    expect(await screen.findByText("Computer connected")).toBeVisible();
  });

  it("shows a ready Computer with its AI apps but not its Agents", async () => {
    const runtime = await authenticatedFixture();
    await teamHubData(
      runtime.client.api.POST("/v0/tenants/{tenantId}/agents", {
        params: { path: { tenantId: "tenant-northstar" } },
        body: {
          instructions: "Review the repository locally.",
          name: "Local Reviewer",
          runtime: {
            model: "openai/gpt-5.4",
            placement: {
              computer_id: "computer-jenny-mac",
              runtime_type: "codex",
              type: "local",
              workspace_grant_id: "grant-linger-workspace",
            },
          },
        },
      }),
    );

    await renderPage(runtime);

    const detail = await screen.findByRole("region", {
      name: "Jenny's Mac details",
    });
    expect(within(detail).getByRole("status")).toHaveTextContent("Online");
    expect(
      within(detail).getByRole("region", { name: "Harness" }),
    ).toHaveTextContent("Codex");
    expect(within(detail).queryByRole("button", { name: "Access" })).toBeNull();
    expect(within(detail).queryByText("Local Reviewer")).toBeNull();
  });

  it("keeps setup instructions out of the empty Computers surface until requested", async () => {
    const fixture = await authenticatedFixture();
    const runtime: TeamHubRuntime = {
      ...fixture,
      client: {
        ...fixture.client,
        listTenantLocalComputers: vi.fn().mockResolvedValue({ items: [] }),
      },
    };

    await renderPage(runtime);

    expect(
      await screen.findByRole("heading", {
        name: "Run Agents on your computer",
      }),
    ).toBeVisible();
    expect(
      screen.queryByText("linger-computer-local-3000 login"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Connect a computer" }));

    expect(
      await screen.findByRole("dialog", { name: "Connect a computer" }),
    ).toBeVisible();
    expect(screen.getByText("linger-computer-local-3000 login")).toBeVisible();
    expect(
      screen.getByText(
        'curl -fsSL "http://localhost:3000/install/linger-computer.sh" | bash',
      ),
    ).toBeVisible();
  });

  it("completes setup when polling finds a newly connected Computer from another browser", async () => {
    const runtime = await authenticatedFixture();
    const queryClient = await renderPage(runtime);

    fireEvent.click(
      await screen.findByRole("button", { name: "Connect a Local Computer" }),
    );
    expect(
      screen.getByText("Checking for an online Local Computer..."),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Done" })).toBeDisabled();

    act(() => {
      queryClient.setQueryData(
        localComputersQueryKey("tenant-northstar"),
        replacementComputerInventory(),
      );
    });

    expect(await screen.findByText("Computer connected")).toBeVisible();
    expect(screen.getByText("Your computer is online.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Done" })).toBeEnabled();
  });

  it("retains an offline Computer as TeamHub last reported it", async () => {
    const fixture = await authenticatedFixture();
    const inventory = replacementComputerInventory();
    inventory.items[0] = {
      ...inventory.items[0]!,
      last_seen_at: "2026-07-31T10:00:00Z",
      status: "offline",
    };
    const runtime: TeamHubRuntime = {
      ...fixture,
      client: {
        ...fixture.client,
        listTenantLocalComputers: vi.fn().mockResolvedValue(inventory),
      },
    };
    fixture.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [localAgentFixture("computer-new-build-mac")],
      page: { has_more: false },
    }));

    await renderPage(runtime);

    const detail = await screen.findByRole("region", {
      name: "New Build Mac details",
    });
    expect(within(detail).getByRole("status")).toHaveTextContent("Offline");
    expect(within(detail).queryByRole("region", { name: "Agents" })).toBeNull();
    expect(
      screen.getByText("linger-computer-local-3000 daemon start"),
    ).toBeInTheDocument();
  });

  it("asks for a required update", async () => {
    const fixture = await authenticatedFixture();
    const inventory = replacementComputerInventory();
    inventory.items[0]!.upgrade_required = true;
    inventory.items[0]!.platform = "darwin";
    const runtime: TeamHubRuntime = {
      ...fixture,
      client: {
        ...fixture.client,
        listTenantLocalComputers: vi.fn().mockResolvedValue(inventory),
      },
    };

    await renderPage(runtime);

    const detail = await screen.findByRole("region", {
      name: "New Build Mac details",
    });
    expect(
      within(detail)
        .getAllByRole("status")
        .map((status) => status.textContent),
    ).toContain("Update required");
    fireEvent.click(
      within(detail).getAllByRole("button", { name: "Update" })[0]!,
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Update required",
    });
    expect(dialog).toHaveTextContent("Your Agents stay connected");
    expect(dialog).toHaveTextContent(
      'curl -fsSL "http://localhost:3000/install/linger-computer.sh" | bash',
    );
    fireEvent.click(
      within(dialog).getAllByRole("button", { name: "Close" })[0]!,
    );
  });

  it("removes an unassigned offline Local Computer after confirmation", async () => {
    const fixture = await authenticatedFixture();
    const removeTenantLocalComputer = vi.fn(() => undefined);
    const inventory = replacementComputerInventory();
    inventory.items[0] = {
      ...inventory.items[0]!,
      status: "offline",
    };
    const runtime: TeamHubRuntime = {
      ...fixture,
      client: {
        ...fixture.client,
        listTenantLocalComputers: vi.fn().mockResolvedValue(inventory),
      },
    };
    fixture.server
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/local-computers/{computerId}",
        removeTenantLocalComputer,
      );

    await renderPage(runtime);
    fireEvent.click(
      await screen.findByRole("button", { name: "Remove computer" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Remove Local Computer",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));

    await vi.waitFor(() =>
      expect(removeTenantLocalComputer).toHaveBeenCalledWith(
        expect.objectContaining({
          params: {
            computerId: "computer-new-build-mac",
            tenantId: "tenant-northstar",
          },
        }),
      ),
    );
  });

  it("deletes an assigned Agent instead of moving it before removing the Computer", async () => {
    const fixture = await authenticatedFixture();
    const deleteTenantAgent = vi.fn(() => undefined);
    const removeTenantLocalComputer = vi.fn(() => undefined);
    fixture.server
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/agents/{agentId}",
        deleteTenantAgent,
      )
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [localAgentFixture("computer-jenny-mac")],
        page: { has_more: false },
      }))
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/local-computers/{computerId}",
        removeTenantLocalComputer,
      );

    await renderPage(fixture);

    const remove = await screen.findByRole("button", {
      name: "Remove computer",
    });
    expect(remove).toBeEnabled();
    fireEvent.click(remove);
    const dialog = await screen.findByRole("dialog", {
      name: "Remove Local Computer",
    });
    expect(dialog).toHaveTextContent("Local Reviewer");
    fireEvent.click(
      within(dialog).getByRole("combobox", {
        name: "Target for Local Reviewer",
      }),
    );
    fireEvent.click(
      await screen.findByRole("option", { name: "Delete this Agent instead" }),
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Delete and remove" }),
    );

    await vi.waitFor(() =>
      expect(removeTenantLocalComputer).toHaveBeenCalledWith(
        expect.objectContaining({
          params: {
            computerId: "computer-jenny-mac",
            tenantId: "tenant-northstar",
          },
        }),
      ),
    );
    expect(deleteTenantAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        params: {
          agentId: "actor-local-reviewer",
          tenantId: "tenant-northstar",
        },
      }),
    );
  });

  describe("CLI download visibility in the desktop app", () => {
    afterEach(() => {
      delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    });

    it("hides CLI connect entries when showing the desktop app's own local server even while localAccount is not ready", async () => {
      const owned = vi.fn(async () => true);
      const available = vi.fn(async () => false);
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        localServer: { owned },
        localAccount: { available },
      };
      const fixture = await authenticatedFixture();
      fixture.seed.localComputers = [
        {
          ...fixture.seed.localComputers[0]!,
          status: "offline",
        },
      ];
      fixture.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [localAgentFixture("computer-jenny-mac")],
        page: { has_more: false },
      }));

      await renderPage(fixture);

      const detail = await screen.findByRole("region", {
        name: "Jenny's Mac details",
      });
      await vi.waitFor(() => expect(owned).toHaveBeenCalled());
      expect(available).not.toHaveBeenCalled();
      expect(
        screen.queryByRole("button", { name: "Connect a Local Computer" }),
      ).not.toBeInTheDocument();
      expect(
        within(detail).queryByRole("button", { name: "Reconnect" }),
      ).not.toBeInTheDocument();
      expect(
        within(detail).queryByText("Start the app"),
      ).not.toBeInTheDocument();

      fireEvent.click(
        within(detail).getByRole("button", { name: "Remove computer" }),
      );
      const removeDialog = await screen.findByRole("dialog", {
        name: "Remove Local Computer",
      });
      expect(removeDialog).toHaveTextContent("Local Reviewer");
      expect(
        within(removeDialog).queryByRole("button", {
          name: "Connect a computer",
        }),
      ).not.toBeInTheDocument();
    });

    it("hides CLI upgrade button and modal when upgrade_required is set on the desktop local server", async () => {
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        localServer: { owned: vi.fn(async () => true) },
      };
      const fixture = await authenticatedFixture();
      fixture.seed.localComputers = [
        {
          ...fixture.seed.localComputers[0]!,
          daemon_version: "0.1.0",
          recommended_version: "0.2.0",
          status: "online",
          upgrade_required: true,
        },
      ];

      await renderPage(fixture);

      const detail = await screen.findByRole("region", {
        name: "Jenny's Mac details",
      });
      expect(
        within(detail).queryByRole("button", { name: "Update" }),
      ).not.toBeInTheDocument();
      expect(
        within(detail).queryByRole("button", {
          name: /0\.2\.0 available|Update/,
        }),
      ).not.toBeInTheDocument();
    });

    it("falls back to localAccount.available in older desktop builds without localServer.owned", async () => {
      const available = vi.fn(async () => true);
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        localAccount: { available },
      };
      const fixture = await authenticatedFixture();

      await renderPage(fixture);

      await vi.waitFor(() => expect(available).toHaveBeenCalled());
      expect(
        screen.queryByRole("button", { name: "Connect a Local Computer" }),
      ).not.toBeInTheDocument();
    });

    it("hides CLI setup button on the empty Computers view for the desktop local server", async () => {
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        localAccount: { available: vi.fn(async () => true) },
      };
      const emptyFixture = await authenticatedFixture();
      emptyFixture.seed.localComputers = [];

      await renderPage(emptyFixture);

      expect(
        await screen.findByText("Run Agents on your computer"),
      ).toBeVisible();
      expect(
        screen.queryByRole("button", { name: "Connect a computer" }),
      ).not.toBeInTheDocument();
    });

    it("keeps CLI connect entries when the desktop app points at a remote server", async () => {
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        localAccount: { available: vi.fn(async () => false) },
      };
      const fixture = await authenticatedFixture();

      await renderPage(fixture);

      const connect = await screen.findByRole("button", {
        name: "Connect a Local Computer",
      });
      fireEvent.click(connect);
      expect(
        await screen.findByRole("dialog", { name: "Connect a computer" }),
      ).toBeVisible();
    });
  });

  it("keeps main non-shrinking inside the Settings scroll container", async () => {
    const fixture = await authenticatedFixture();

    await renderPage(fixture);

    const main = await screen.findByRole("main");
    expect(main).not.toHaveClass("min-h-0");
  });
});

async function authenticatedFixture() {
  const runtime = createTestTeamHubRuntime();
  acceptTenantAgentCreation(runtime);
  acceptDirectRooms(runtime);
  return runtime;
}

// Loading the suspending queries first skips React's Suspense reveal
// throttle, which otherwise costs every test a fixed delay.
async function renderPage(
  runtime: TeamHubRuntime,
  initialEntry = "/t/tenant-northstar/computers",
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await Promise.all([
    queryClient.ensureQueryData(
      localComputersQueryOptions(runtime.client, "tenant-northstar"),
    ),
    queryClient.ensureQueryData(
      tenantAgentsQueryOptions(runtime.client, "tenant-northstar"),
    ),
    queryClient.ensureQueryData(
      tenantAgentAvailabilityQueryOptions(runtime.client, "tenant-northstar"),
    ),
  ]);
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Suspense fallback={<p>Loading computers</p>}>
            <Routes>
              <Route
                element={<p>Agent DM opened</p>}
                path="/t/:tenantId/rooms/:roomId/chat"
              />
              <Route
                element={<ComputersPage />}
                path="/t/:tenantId/computers"
              />
            </Routes>
          </Suspense>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return queryClient;
}

function replacementComputerInventory(): TeamHubLocalComputerPage {
  return {
    items: [
      {
        active_operations: 0,
        display_name: "New Build Mac",
        computer_id: "computer-new-build-mac",
        runtimes: [
          {
            models: [{ id: "openai/gpt-5.4", label: "GPT-5.4" }],
            status: "ready",
            type: "codex",
          },
        ],
        status: "online",
        upgrade_required: false,
        workspace_grants: [],
      },
    ],
  };
}

function localAgentFixture(
  computerId: string,
  availability: TeamHubTenantAgentAvailabilitySnapshot["availability"] = {
    active_task_count: 0,
    label: "Online",
    status: "online",
  },
): TeamHubTenantAgent & {
  availability: TeamHubTenantAgentAvailabilitySnapshot["availability"];
} {
  const timestamp = "2026-07-31T09:00:00Z";
  return {
    actor: {
      created_at: timestamp,
      display_name: "Local Reviewer",
      handle: "@local_reviewer",
      id: "actor-local-reviewer",
      kind: "agent" as const,
      tenant_id: "tenant-northstar",
    },
    agent_management_id: "agent-local-reviewer",
    agent_type: "general",
    availability,
    configuration_revision: 1,
    created_at: timestamp,
    created_by: {
      id: "actor-jenny",
      kind: "human" as const,
      tenant_id: "tenant-northstar",
      display_name: "Jenny Bin",
    },
    description: "",
    instructions: "Review locally.",
    runtime: {
      model: "openai/gpt-5.4",
      placement: {
        computer_id: computerId,
        runtime_type: "codex" as const,
        type: "local" as const,
        workspace_grant_id: "grant-workspace",
      },
    },
    skill_bindings: [],
    updated_at: timestamp,
    visibility_scope: "workspace",
  };
}
