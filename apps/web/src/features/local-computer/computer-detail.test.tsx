import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render as renderUi,
  screen,
  within,
} from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";
import { ComputerDetail } from "./computer-detail";

function render(ui: ReactElement, runtime = createTestTeamHubRuntime()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderUi(ui, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>{children}</MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    ),
  });
}

afterEach(() => {
  cleanup();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("uses the target Computer platform for the required update", () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "windows",
    display_name: "Windows PC",
    status: "online",
    platform: "win32",
    upgrade_required: true,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [],
  };
  const props = {
    agents: [],
    tenantId: "tenant-1",
    onRemove: vi.fn(),
  };
  const { unmount } = render(<ComputerDetail {...props} computer={computer} />);
  fireEvent.click(screen.getAllByRole("button", { name: "Update" })[0]!);
  expect(
    screen.getByText(
      "irm 'http://localhost:3000/install/linger-computer.ps1' | iex",
    ),
  ).toBeVisible();
  unmount();

  render(
    <ComputerDetail
      {...props}
      computer={{ ...computer, computer_id: "legacy", platform: undefined }}
    />,
  );
  fireEvent.click(screen.getAllByRole("button", { name: "Update" })[0]!);
  expect(screen.getByRole("combobox")).toHaveValue("");
  expect(screen.queryByText(/linger-computer.ps1/)).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole("combobox"), {
    target: { value: "linux" },
  });
  expect(screen.getByText(/curl -fsSL/)).toBeVisible();
});

it("keeps the last reported presentation stable throughout reconnect churn", () => {
  vi.useFakeTimers();
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "legacy",
    display_name: "Legacy Computer",
    status: "online",
    upgrade_required: false,
    daemon_version: "0.1.0",
    recommended_version: "0.2.0",
    active_operations: 0,
    workspace_grants: [],
    runtimes: [{ type: "codex", status: "ready", models: [] }],
  };
  const props = {
    agents: [],
    tenantId: "tenant-1",
    onRemove: vi.fn(),
  };
  const { rerender } = render(
    <ComputerDetail {...props} computer={computer} />,
  );
  expect(screen.getByRole("status")).toHaveTextContent("Online");
  const offline = {
    ...computer,
    status: "offline" as const,
    daemon_version: undefined,
    recommended_version: undefined,
    runtimes: [
      { type: "codex" as const, status: "error" as const, models: [] },
    ],
  };
  for (let iteration = 0; iteration < 3; iteration++) {
    rerender(<ComputerDetail {...props} computer={offline} />);
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    rerender(<ComputerDetail {...props} computer={computer} />);
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(screen.getByRole("status")).toHaveTextContent("Reconnecting");
  }
  rerender(<ComputerDetail {...props} computer={offline} />);
  act(() => {
    vi.advanceTimersByTime(15_000);
  });
  expect(screen.getByRole("status")).toHaveTextContent("Offline");
  // An offline Computer keeps the AI apps it last reported.
  expect(screen.getByText("Last seen ready")).toBeVisible();
});

it("shows agy update instead of the install script when updating an outdated Antigravity CLI", async () => {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup",
    () => teamHubErrorResponse(409, "RUNTIME_SETUP_UNSUPPORTED"),
  );
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "mac-1",
    display_name: "Studio Mac",
    status: "online",
    platform: "darwin",
    upgrade_required: false,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [
      {
        type: "antigravity",
        status: "incompatible",
        version: "1.5.9",
        error_code: "RUNTIME_INCOMPATIBLE",
        message: "antigravity version 1.5.9 is below minimum 1.5.12",
        models: [],
      },
    ],
  };
  render(
    <ComputerDetail
      agents={[]}
      computer={computer}
      onRemove={vi.fn()}
      tenantId="tenant-1"
    />,
    runtime,
  );
  fireEvent.click(screen.getByRole("button", { name: "Update Antigravity" }));
  expect(
    screen.getByRole("dialog", { name: /Update Antigravity/ }),
  ).toBeVisible();
  expect((await screen.findAllByText("agy update")).length).toBeGreaterThan(0);
  expect(
    screen.queryByText(/antigravity\.google\/cli\/install\.sh/),
  ).not.toBeInTheDocument();
});

it("tells an older Computer to update Linger instead of offering Antigravity", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "desktop",
    display_name: "Desktop Mac",
    status: "online",
    upgrade_required: false,
    daemon_version: "0.52.0",
    active_operations: 0,
    workspace_grants: [],
    runtimes: [
      { type: "claude", status: "ready", models: [] },
      { type: "codex", status: "not_installed", models: [] },
      { type: "pi", status: "not_installed", models: [] },
    ],
  };
  render(
    <ComputerDetail
      agents={[]}
      computer={computer}
      onRemove={vi.fn()}
      tenantId="tenant-1"
    />,
  );
  const apps = screen.getByRole("region", { name: "Harness" });
  expect(apps).toHaveTextContent("Needs a newer Linger");
  // Codex can still be added; Antigravity cannot until Linger is updated, and
  // Pi ships with Linger, so it is listed but never offers Add.
  expect(apps).toHaveTextContent("Pi");
  expect(screen.getAllByRole("button", { name: "Add" })).toHaveLength(1);
});

it("prioritizes active and installed harnesses above available ones and lists the Agents", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "mac-air",
    display_name: "whitedeMacBook-Air.local",
    status: "online",
    platform: "darwin",
    daemon_version: "0.65.0",
    upgrade_required: false,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [
      { type: "claude", status: "not_installed", models: [] },
      { type: "codex", status: "ready", version: "0.171.0", models: [] },
      { type: "pi", status: "ready", version: "1.6.0", models: [] },
      { type: "antigravity", status: "ready", models: [] },
    ],
  };
  const timestamp = "2026-07-31T09:00:00Z";
  const agent = {
    actor: {
      created_at: timestamp,
      display_name: "Code Reviewer",
      handle: "@code_reviewer",
      id: "actor-reviewer",
      kind: "agent" as const,
      tenant_id: "tenant-1",
    },
    agent_management_id: "agent-reviewer",
    agent_type: "general" as const,
    configuration_revision: 1,
    created_at: timestamp,
    created_by: {
      id: "actor-human",
      kind: "human" as const,
      tenant_id: "tenant-1",
      display_name: "White",
    },
    description: "",
    instructions: "Review PRs.",
    runtime: {
      model: "openai/gpt-5.4",
      placement: {
        computer_id: "mac-air",
        runtime_type: "claude" as const,
        type: "local" as const,
      },
    },
    skill_bindings: [],
    updated_at: timestamp,
    visibility_scope: "workspace" as const,
  };
  render(
    <ComputerDetail
      activeRuntime="codex"
      agents={[agent]}
      computer={computer}
      onRemove={vi.fn()}
      tenantId="tenant-1"
    />,
  );

  // OS and app version sit directly on the hero card without requiring hover.
  expect(screen.getByText("macOS")).toBeVisible();

  // Active and installed harnesses precede available ones on the horizontal rail.
  const harnessRegion = screen.getByRole("region", { name: "Harness" });
  const harnessText = harnessRegion.textContent ?? "";
  expect(harnessText.indexOf("Codex")).toBeLessThan(harnessText.indexOf("Pi"));
  expect(harnessText.indexOf("Pi")).toBeLessThan(
    harnessText.indexOf("Antigravity"),
  );
  expect(harnessText.indexOf("Antigravity")).toBeLessThan(
    harnessText.indexOf("Claude Code"),
  );
  expect(harnessRegion).not.toHaveTextContent(/In use|Ready/);

  // Agents are managed from their chats, not listed on the Computer.
  expect(screen.queryByRole("region", { name: "Agents" })).toBeNull();
});

it("opens Models for an online installed Pi that needs a model source", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "desktop",
    display_name: "Desktop Mac",
    status: "online",
    upgrade_required: false,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [{ type: "pi", status: "authentication_required", models: [] }],
  };
  const props = {
    agents: [],
    localModelsHref: "/t/tenant-1/settings/models?computer=desktop",
    onRemove: vi.fn(),
    tenantId: "tenant-1",
  };
  function Location() {
    const { pathname, search } = useLocation();
    return <output aria-label="Current route">{pathname + search}</output>;
  }
  const { rerender } = render(
    <>
      <ComputerDetail {...props} computer={computer} />
      <Location />
    </>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Set up Pi" }));
  expect(screen.getByLabelText("Current route")).toHaveTextContent(
    props.localModelsHref,
  );
  expect(screen.queryByText("Couldn't check")).not.toBeInTheDocument();

  rerender(
    <ComputerDetail
      {...props}
      computer={{
        ...computer,
        runtimes: [{ type: "pi", status: "error", models: [] }],
      }}
    />,
  );
  expect(
    screen.queryByRole("button", { name: "Set up Pi" }),
  ).not.toBeInTheDocument();
  expect(screen.getAllByText("Couldn't check")[0]).toBeVisible();
});

it("shows an outdated Computer that cannot connect as offline", () => {
  render(
    <ComputerDetail
      agents={[]}
      computer={{
        computer_id: "old",
        display_name: "Old Mac",
        status: "offline",
        upgrade_required: true,
        active_operations: 0,
        workspace_grants: [],
        runtimes: [],
      }}
      onRemove={vi.fn()}
      tenantId="tenant-1"
    />,
  );
  const statuses = screen
    .getAllByRole("status")
    .map((status) => status.textContent);
  expect(statuses.join(" ")).toContain("Offline");
  expect(statuses.join(" ")).not.toContain("Online");
});

it("offers an optional Update button on a ready harness only when available_version is present", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "mac-2",
    display_name: "Studio Mac",
    status: "online",
    platform: "darwin",
    daemon_version: "0.79.0",
    upgrade_required: false,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [
      {
        type: "codex",
        status: "ready",
        version: "0.171.0",
        available_version: "0.180.0",
        models: [],
      },
      {
        type: "claude",
        status: "ready",
        version: "2.1.326",
        models: [],
      },
    ],
  };
  render(
    <ComputerDetail
      agents={[]}
      computer={computer}
      onRemove={vi.fn()}
      tenantId="tenant-1"
    />,
  );

  const harnessRegion = screen.getByRole("region", { name: "Harness" });
  const updateButtons = screen.getAllByRole("button", { name: "Update" });
  expect(updateButtons).toHaveLength(1);
  expect(harnessRegion).not.toHaveTextContent(/In use|Ready/);
  const updateTooltip = screen.getByRole("tooltip", {
    hidden: true,
    name: "Update Codex to 0.180.0",
  });
  const cardTooltip = screen.getByRole("tooltip", {
    hidden: true,
    name: /Codex 0\.171\.0/,
  });
  expect(updateTooltip).toBeInTheDocument();
  expect(cardTooltip).toBeInTheDocument();
  // Sibling hints keep the card tooltip and Update button tooltip completely non-nested.
  expect(cardTooltip.parentElement?.contains(updateTooltip)).toBe(false);
  expect(updateTooltip.parentElement?.contains(cardTooltip)).toBe(false);
});

it("offers Update before Sign in when a signed-out harness has an available update", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "mac-codex",
    display_name: "Studio Mac",
    status: "online",
    platform: "darwin",
    daemon_version: "0.79.0",
    upgrade_required: false,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [
      {
        type: "codex",
        status: "authentication_required",
        version: "codex-cli 0.171.0-alpha.13",
        available_version: "0.171.0",
        models: [],
      },
    ],
  };
  render(
    <ComputerDetail
      agents={[]}
      computer={computer}
      onRemove={vi.fn()}
      tenantId="tenant-1"
    />,
  );

  const harnessRegion = screen.getByRole("region", { name: "Harness" });
  expect(screen.getByRole("button", { name: "Update Codex" })).toBeVisible();
  expect(
    within(harnessRegion).getAllByRole("button", { name: "Update" }),
  ).toHaveLength(1);
  expect(harnessRegion).not.toHaveTextContent("Sign in");
  expect(
    within(harnessRegion).getByRole("tooltip", {
      hidden: true,
      name: "Update Codex to 0.171.0",
    }),
  ).toBeInTheDocument();
});

it("never treats unconfigured Pi as a signed-out subscription harness", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "mac-pi",
    display_name: "Studio Mac",
    status: "online",
    platform: "darwin",
    daemon_version: "0.79.0",
    upgrade_required: false,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [
      {
        type: "pi",
        status: "authentication_required",
        version: "1.6.0",
        models: [],
      },
    ],
  };
  render(
    <ComputerDetail
      agents={[]}
      computer={computer}
      localModelsHref="/t/tenant-1/settings/models"
      onRemove={vi.fn()}
      tenantId="tenant-1"
    />,
  );

  expect(
    screen.getByRole("button", { name: "Set up Claude Code" }),
  ).toBeVisible();
  const harnessRegion = screen.getByRole("region", { name: "Harness" });
  expect(harnessRegion).toHaveTextContent("Claude Code");
  expect(harnessRegion).toHaveTextContent("Codex");
  expect(harnessRegion).toHaveTextContent("Pi");
  expect(harnessRegion).toHaveTextContent("Antigravity");
  expect(harnessRegion).not.toHaveTextContent(/Signed out|Sign in/);
});

it("shows an installed Pi as last seen ready while its Computer is offline", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "mac-pi",
    display_name: "Studio Mac",
    status: "offline",
    platform: "darwin",
    daemon_version: "0.79.0",
    upgrade_required: false,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [
      {
        type: "pi",
        status: "authentication_required",
        version: "1.6.0",
        models: [],
      },
    ],
  };
  render(
    <ComputerDetail
      agents={[]}
      computer={computer}
      onRemove={vi.fn()}
      tenantId="tenant-1"
    />,
  );

  const harnessRegion = screen.getByRole("region", { name: "Harness" });
  expect(harnessRegion).toHaveTextContent("Last seen ready");
  expect(harnessRegion).not.toHaveTextContent("Last seen signed out");
});

it("offers a recommended Linger Computer update without calling it required", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "mac-cli",
    display_name: "Build Mac",
    status: "online",
    platform: "darwin",
    daemon_version: "0.1.0",
    recommended_version: "0.2.0",
    upgrade_required: false,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [{ type: "codex", status: "ready", models: [] }],
  };
  render(
    <ComputerDetail
      agents={[]}
      cliInstallAvailable
      computer={computer}
      onRemove={vi.fn()}
      tenantId="tenant-1"
    />,
  );

  expect(screen.queryByText("Update required")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Update to 0.2.0" }));
  expect(screen.getByRole("dialog", { name: "Update to 0.2.0" })).toBeVisible();
});
