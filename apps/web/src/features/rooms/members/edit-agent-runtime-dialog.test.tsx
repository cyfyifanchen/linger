import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import type {
  TeamHubLocalComputerPage,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";

import { agentRuntimeMessages } from "./agent-runtime.messages";
import {
  type AgentRuntimeField,
  EditAgentRuntimeDialog,
  type AgentRuntimeUpdateInput,
} from "./edit-agent-runtime-dialog";

type LocalComputer = TeamHubLocalComputerPage["items"][number];

describe("EditAgentRuntimeDialog", () => {
  it("shows the saved model as it is while the computers load", () => {
    renderDialog({ onSave: vi.fn(), computersPending: true });
    expect(setting("Model")).toHaveTextContent("codex-default");
    expect(setting("Model")).not.toHaveTextContent(/Unavailable/);
  });

  it("preserves a removed model and requires an explicit selection", async () => {
    const registration = localCodexAgent();
    registration.runtime.model = "removed-model";
    const onSave = vi.fn();
    renderDialog({ registration, onSave });
    await screen.findByText(
      "The current model is unavailable. Choose another model.",
    );
    expect(setting("Model")).toHaveTextContent("removed-model · Unavailable");
    const list = await openSetting("Model");
    const removed = within(list).getByRole("option", {
      name: "removed-model · Unavailable",
    });
    expect(removed).toHaveAttribute("aria-selected", "true");
    expect(removed).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save Runtime" })).toBeDisabled();
    expect(onSave).not.toHaveBeenCalled();
  });
  it("keeps the saved Thinking depth beside an unavailable model", async () => {
    const registration = localCodexAgent();
    registration.runtime.model = "removed-model";
    registration.runtime.reasoning_effort = "medium";
    renderDialog({ registration, onSave: vi.fn(), field: "model" });
    await screen.findByText(
      "The current model is unavailable. Choose another model.",
    );
    const thinking = setting("Thinking");
    expect(thinking).toHaveTextContent("Medium · Unavailable");
    expect(thinking).toBeDisabled();
    fireEvent.click(thinking);
    expect(thinking).toHaveAttribute("aria-expanded", "false");
  });
  it("shows a known empty catalog without restoring defaults", async () => {
    const computer = localComputer("computer-old", "Old Mac", "online");
    computer.runtimes = computer.runtimes.map((runtime) => ({
      ...runtime,
      models: [],
    }));
    renderDialog({ onSave: vi.fn(), computersOverride: { items: [computer] } });
    await screen.findByText("No models are available for this runtime.");
    expect(screen.getByRole("button", { name: "Save Runtime" })).toBeDisabled();
  });
  it.each([
    ["model", false],
    ["reasoning", true],
  ] as const)(
    "locks the placement when opened from %s",
    async (field, modelLocked) => {
      renderDialog({ onSave: vi.fn(), field });
      await waitFor(() =>
        expect(setting("Model")).toHaveTextContent("Codex default"),
      );
      expect(setting("Computer")).toBeDisabled();
      expect(setting("Runtime")).toBeDisabled();
      expect(setting("Model")).toHaveProperty("disabled", modelLocked);
    },
  );
  it("edits the model and reasoning without changing the bound Computer or workspace", async () => {
    const onSave = vi.fn<(input: AgentRuntimeUpdateInput) => void>();
    renderDialog({ onSave });
    await waitFor(() =>
      expect(setting("Model")).toHaveTextContent("Codex default"),
    );
    const computer = setting("Computer");
    expect(computer).toHaveTextContent("Old Mac");
    // The composer opens the full Runtime settings, so the Computer stays
    // selectable there; leaving it alone keeps the bound placement.
    expect(computer).toBeEnabled();
    await chooseModel("Codex fast");
    await choose("Thinking", "High");
    fireEvent.click(screen.getByRole("button", { name: "Save Runtime" }));
    expect(onSave).toHaveBeenCalledWith({
      runtime: {
        model: "codex-fast",
        reasoning_effort: "high",
        placement: localCodexAgent().runtime.placement,
      },
    });
  });

  it("opens a setting's choices in a list that closes once one is chosen", async () => {
    renderDialog({ onSave: vi.fn() });
    const model = await screen.findByRole("combobox", { name: "Agent model" });
    await waitFor(() => expect(model).toHaveTextContent("Codex default"));
    // No setting starts open.
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(model).toHaveAttribute("aria-expanded", "false");

    const list = await openSetting("Model");
    expect(model).toHaveAttribute("aria-expanded", "true");
    expect(
      within(list)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Codex default", "Codex fastcodex-fast"]);
    fireEvent.click(within(list).getByRole("option", { name: /Codex fast/u }));
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(model).toHaveAttribute("aria-expanded", "false");
    expect(model).toHaveTextContent("Codex fast");
  });

  it("never falls back to a different computer if the configured binding is missing", async () => {
    const onSave = vi.fn<(input: AgentRuntimeUpdateInput) => void>();
    const registration = localCodexAgent();
    if (registration.runtime.placement?.type === "local") {
      registration.runtime.placement.computer_id = "computer-removed";
    }
    renderDialog({ onSave, registration });
    await screen.findByText("Runtime options are unavailable.");
    expect(screen.getByRole("button", { name: "Save Runtime" })).toBeDisabled();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("rebinds to a writable workspace on the same computer when the saved workspace grant is missing", async () => {
    const onSave = vi.fn<(input: AgentRuntimeUpdateInput) => void>();
    const registration = localCodexAgent();
    registration.agent_type = "anotherme";
    registration.runtime = {
      model: "gpt-5.6-terra",
      reasoning_effort: "medium",
      placement: {
        computer_id: "computer-old",
        runtime_type: "codex",
        type: "local",
        workspace_grant_id: "grant-removed",
      },
    };
    const computer = localComputer("computer-old", "My PC", "online", {
      workspace_grants: [
        { grant_id: "grant-read", label: "Read only", mode: "read-only" },
        {
          grant_id: "grant-current",
          label: "Linger",
          mode: "workspace-write",
        },
      ],
    });
    computer.runtimes = [
      ...computer.runtimes,
      {
        models: [
          {
            id: "qwen3.8-flash-next-nvfp4-nvfp4-qad",
            label: "qwen3.8-flash-next-nvfp4-nvfp4-qad",
            allowed_reasoning_effort: ["low", "medium"],
            default_reasoning_effort: "medium",
          },
        ],
        status: "ready",
        type: "pi",
      },
    ];

    renderDialog({
      computersOverride: { items: [computer] },
      onSave,
      registration,
    });
    await screen.findByText(
      "The current model is unavailable. Choose another model.",
    );
    expect(
      screen.queryByText("Runtime options are unavailable."),
    ).not.toBeInTheDocument();
    expect(setting("Model")).toHaveTextContent("gpt-5.6-terra · Unavailable");
    expect(screen.getByRole("button", { name: "Save Runtime" })).toBeDisabled();

    await choose("Runtime", "Pi", "Ready");
    await waitFor(() =>
      expect(setting("Model")).toHaveTextContent(
        "Qwen 3.8 Flash Next NVFP4 NVFP4 Qad",
      ),
    );
    expect(
      screen.queryByText("Runtime options are unavailable."),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "The saved workspace is unavailable. Saving will use Linger.",
      ),
    ).toBeVisible();
    const save = screen.getByRole("button", { name: "Save Runtime" });
    expect(save).toBeEnabled();

    fireEvent.click(save);
    expect(onSave).toHaveBeenCalledWith({
      runtime: {
        model: "qwen3.8-flash-next-nvfp4-nvfp4-qad",
        reasoning_effort: "medium",
        placement: {
          computer_id: "computer-old",
          runtime_type: "pi",
          type: "local",
          workspace_grant_id: "grant-current",
        },
      },
    });
  });

  it("keeps the configured writable workspace grant when multiple writable grants exist", async () => {
    const onSave = vi.fn<(input: AgentRuntimeUpdateInput) => void>();
    const registration = localCodexAgent();
    if (registration.runtime.placement?.type === "local") {
      registration.runtime.placement.workspace_grant_id = "grant-second";
    }
    const computer = localComputer("computer-old", "Old Mac", "online", {
      workspace_grants: [
        {
          grant_id: "grant-first",
          label: "First",
          mode: "workspace-write",
        },
        {
          grant_id: "grant-second",
          label: "Second",
          mode: "workspace-write",
        },
      ],
    });
    renderDialog({
      computersOverride: { items: [computer] },
      onSave,
      registration,
    });
    await waitFor(() =>
      expect(setting("Model")).toHaveTextContent("Codex default"),
    );
    expect(
      screen.queryByText(/The saved workspace is unavailable\./),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save Runtime" }));
    expect(onSave).toHaveBeenCalledWith({
      runtime: {
        model: "codex-default",
        placement: {
          computer_id: "computer-old",
          runtime_type: "codex",
          type: "local",
          workspace_grant_id: "grant-second",
        },
      },
    });
  });

  it("rebinds when the saved workspace grant is downgraded to read-only and blocks saving when no writable grant exists", async () => {
    const onSaveWritable = vi.fn<(input: AgentRuntimeUpdateInput) => void>();
    const downgradedRegistration = localCodexAgent();
    if (downgradedRegistration.runtime.placement?.type === "local") {
      downgradedRegistration.runtime.placement.workspace_grant_id =
        "grant-read";
    }
    const mixedComputer = localComputer("computer-old", "Old Mac", "online", {
      workspace_grants: [
        { grant_id: "grant-read", label: "Read only", mode: "read-only" },
        {
          grant_id: "grant-writable",
          label: "Writable",
          mode: "workspace-write",
        },
      ],
    });
    const { unmount } = renderDialog({
      computersOverride: { items: [mixedComputer] },
      onSave: onSaveWritable,
      registration: downgradedRegistration,
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Save Runtime" }),
      ).toBeEnabled(),
    );
    expect(
      screen.getByText(
        "The saved workspace is unavailable. Saving will use Writable.",
      ),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Save Runtime" }));
    expect(onSaveWritable).toHaveBeenCalledWith({
      runtime: {
        model: "codex-default",
        placement: {
          computer_id: "computer-old",
          runtime_type: "codex",
          type: "local",
          workspace_grant_id: "grant-writable",
        },
      },
    });
    unmount();

    const onSaveReadOnly = vi.fn<(input: AgentRuntimeUpdateInput) => void>();
    const readOnlyComputer = localComputer(
      "computer-old",
      "Old Mac",
      "online",
      {
        workspace_grants: [
          { grant_id: "grant-read", label: "Read only", mode: "read-only" },
        ],
      },
    );
    const readOnlyView = renderDialog({
      computersOverride: { items: [readOnlyComputer] },
      onSave: onSaveReadOnly,
      registration: downgradedRegistration,
    });
    expect(
      await screen.findByText(
        "This computer has no writable workspace. Choose another computer.",
      ),
    ).toBeVisible();
    expect(
      screen.queryByText("Runtime options are unavailable."),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save Runtime" })).toBeDisabled();
    expect(onSaveReadOnly).not.toHaveBeenCalled();
    readOnlyView.unmount();

    const onCloseLocked = vi.fn();
    renderDialog({
      computersOverride: { items: [readOnlyComputer] },
      field: "model",
      onClose: onCloseLocked,
      onSave: onSaveReadOnly,
      registration: downgradedRegistration,
    });
    const computersLink = await screen.findByRole("link", {
      name: "Settings › Computers",
    });
    expect(computersLink).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/computers",
    );
    expect(computersLink.closest("p")).toHaveTextContent(
      "This computer has no writable workspace. Add a writable folder in Settings › Computers.",
    );
    expect(
      screen.queryByText(/Choose another computer\./),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save Runtime" })).toBeDisabled();
    fireEvent.click(computersLink);
    expect(onCloseLocked).toHaveBeenCalledTimes(1);
  });

  it("keeps the chosen runtime and model when re-selecting the already selected computer", async () => {
    const onSave = vi.fn<(input: AgentRuntimeUpdateInput) => void>();
    const computer = localComputer("computer-old", "Old Mac", "online");
    computer.runtimes = [
      ...computer.runtimes,
      {
        models: [{ id: "pi-local", label: "Pi local" }],
        status: "ready",
        type: "pi",
      },
    ];
    renderDialog({ computersOverride: { items: [computer] }, onSave });
    await choose("Runtime", "Pi", "Ready");
    await waitFor(() => expect(setting("Model")).toHaveTextContent("Pi local"));
    await choose("Computer", "Old Mac", "Online");
    expect(setting("Runtime")).toHaveTextContent("Pi");
    expect(setting("Model")).toHaveTextContent("Pi local");
    fireEvent.click(screen.getByRole("button", { name: "Save Runtime" }));
    expect(onSave).toHaveBeenCalledWith({
      runtime: {
        model: "pi-local",
        placement: {
          computer_id: "computer-old",
          runtime_type: "pi",
          type: "local",
          workspace_grant_id: "grant-workspace",
        },
      },
    });
  });

  it("keeps the form usable when a background computer refetch fails with cached data", async () => {
    const onSave = vi.fn<(input: AgentRuntimeUpdateInput) => void>();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const listTenantLocalComputers = vi
      .fn()
      .mockResolvedValueOnce({
        items: [localComputer("computer-old", "Old Mac", "online")],
      })
      .mockRejectedValueOnce(new Error("transient network error"));
    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <EditAgentRuntimeDialog
            client={{ listTenantLocalComputers }}
            isPending={false}
            onClose={vi.fn()}
            onSave={onSave}
            registration={localCodexAgent()}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    const save = await screen.findByRole("button", { name: "Save Runtime" });
    await waitFor(() => expect(save).toBeEnabled());
    await act(async () => {
      await queryClient.refetchQueries({
        queryKey: localComputersQueryKey("tenant-northstar"),
      });
    });
    expect(listTenantLocalComputers).toHaveBeenCalledTimes(2);
    expect(
      screen.queryByText("Runtime options are unavailable."),
    ).not.toBeInTheDocument();
    expect(save).toBeEnabled();
  });

  it("renders dynamic model-advertised reasoning efforts like minimal and future tokens", async () => {
    const onSave = vi.fn<(input: AgentRuntimeUpdateInput) => void>();
    const computer = localComputer("computer-old", "Old Mac", "online");
    computer.runtimes[1] = {
      type: "codex",
      status: "ready",
      models: [
        {
          id: "codex-default",
          label: "Codex default",
          allowed_reasoning_effort: ["minimal", "low", "custom_tier"],
          default_reasoning_effort: "minimal",
        },
      ],
    };
    renderDialog({ onSave, computersOverride: { items: [computer] } });
    await waitFor(() =>
      expect(setting("Thinking")).toHaveTextContent("Minimal"),
    );
    await choose("Thinking", "Custom tier");
    fireEvent.click(screen.getByRole("button", { name: "Save Runtime" }));
    expect(onSave).toHaveBeenCalledWith({
      runtime: {
        model: "codex-default",
        reasoning_effort: "custom_tier",
        placement: localCodexAgent().runtime.placement,
      },
    });
  });

  it.each(["claude", "pi"] as const)(
    "switches local runtime to %s while retaining the Computer and transport",
    async (type) => {
      const onSave = vi.fn();
      const computer = localComputer("computer-old", "Old Mac", "online");
      computer.runtimes = [
        ...computer.runtimes.filter((item) => item.type !== type),
        {
          type,
          status: "ready",
          models: [{ id: "custom-model", label: "Custom model" }],
        },
      ];
      renderDialog({ onSave, computersOverride: { items: [computer] } });
      await waitFor(() =>
        expect(setting("Runtime")).toHaveTextContent("Codex"),
      );
      await choose("Runtime", type === "pi" ? "Pi" : "Claude Code", "Ready");
      await waitFor(() =>
        expect(setting("Model")).toHaveTextContent("Custom model"),
      );
      fireEvent.click(screen.getByRole("button", { name: "Save Runtime" }));
      expect(onSave).toHaveBeenCalledWith({
        runtime: {
          model: "custom-model",
          placement: {
            ...localCodexAgent().runtime.placement,
            runtime_type: type,
          },
        },
      });
    },
  );

  it("names a missing subscription runtime and gives its install command", async () => {
    const computer = localComputer("computer-old", "Old Mac", "online", {
      platform: "darwin",
    });
    computer.runtimes = [
      ...computer.runtimes.filter((runtime) => runtime.type !== "claude"),
      {
        error_code: "RUNTIME_NOT_INSTALLED",
        message: "Runtime executable not found",
        models: [],
        status: "not_installed",
        type: "claude",
      },
    ];
    renderDialog({ computersOverride: { items: [computer] }, onSave: vi.fn() });
    await choose("Runtime", "Claude Code", "Not installed");
    expect(
      screen.getByText("curl -fsSL https://claude.ai/install.sh | bash"),
    ).toBeVisible();
    expect(
      screen.queryByText("Runtime executable not found"),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save Runtime" })).toBeDisabled();
  });

  it("tells the owner to update an incompatible Antigravity CLI with agy update", async () => {
    const computer = localComputer("computer-old", "Old Mac", "online", {
      platform: "darwin",
    });
    computer.runtimes = [
      ...computer.runtimes,
      {
        error_code: "RUNTIME_INCOMPATIBLE",
        message: "antigravity version 1.5.9 is below minimum 1.5.12",
        models: [],
        status: "incompatible",
        type: "antigravity",
        version: "1.5.9",
      },
    ];
    renderDialog({ computersOverride: { items: [computer] }, onSave: vi.fn() });
    await choose("Runtime", "Antigravity", "Update needed");
    expect(screen.getByText("Antigravity update required")).toBeVisible();
    expect(
      screen.getByText("antigravity version 1.5.9 is below minimum 1.5.12"),
    ).toBeVisible();
    expect(screen.getByText("agy update")).toBeVisible();
    expect(
      screen.queryByText("The npm commands need Node.js."),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save Runtime" })).toBeDisabled();
  });

  it("reports a Linger Computer upgrade instead of an AI app update when upgrade_required is set", async () => {
    const computer = localComputer("computer-old", "Old Mac", "online", {
      platform: "darwin",
      upgrade_required: true,
    });
    renderDialog({ computersOverride: { items: [computer] }, onSave: vi.fn() });
    const link = await screen.findByRole("link", {
      name: "Settings › Computers",
    });
    expect(link.closest("div")).toHaveTextContent(
      "Old Mac needs a Linger update.",
    );
    expect(screen.getByRole("button", { name: "Save Runtime" })).toBeDisabled();
  });

  it("keeps the selected ACP plugin through sign-in and only submits its model", async () => {
    const onSave = vi.fn();
    const queryClient = new QueryClient();
    const first = [{ id: "first/ready", label: "First · Ready" }];
    const second = [
      { id: "second/basic", label: "Basic" },
      { id: "second/pro", label: "Pro", is_default: true },
    ];
    function inventory(ready: boolean): TeamHubLocalComputerPage {
      const pc = localComputer("computer-old", "Old Mac", "online");
      const runtime = {
        enabled: true,
        installed: true,
        source: "local" as const,
        allowed_env: [],
        configured_env_keys: [],
      };
      return {
        items: [
          {
            ...pc,
            runtimes: [
              ...pc.runtimes,
              {
                type: "acp",
                status: "ready",
                models: ready ? [...first, ...second] : first,
              },
            ],
            local_plugins: [
              {
                ...runtime,
                id: "first",
                name: "First",
                status: "ready",
                models: first,
              },
              {
                ...runtime,
                id: "second",
                name: "Second",
                status: ready ? "ready" : "authentication_required",
                models: ready ? second : [],
              },
            ],
          },
        ],
      };
    }
    renderDialog({ computersOverride: inventory(false), onSave, queryClient });
    await choose("Runtime", "Second", "Sign-in required");
    expect(setting("Runtime")).toHaveTextContent("Second");
    expect(setting("Model")).toBeDisabled();
    const save = screen.getByRole("button", { name: "Save Runtime" });
    expect(save).toBeDisabled();
    await act(async () => {
      queryClient.setQueryData(
        localComputersQueryKey("tenant-northstar"),
        inventory(true),
      );
    });
    await waitFor(() => expect(setting("Model")).toHaveTextContent("Pro"));
    fireEvent.click(save);
    expect(onSave).toHaveBeenCalledWith({
      runtime: expect.objectContaining({ model: "second/pro" }),
    });
  });

  it("ignores stale model entries on a non-ready runtime until it turns ready", async () => {
    const onSave = vi.fn<(input: AgentRuntimeUpdateInput) => void>();
    const computer = localComputer("computer-old", "Old Mac", "online");
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    renderDialog({
      computersOverride: { items: [computer] },
      onSave,
      queryClient,
    });
    await choose("Runtime", "Claude Code", "Sign-in required");
    const emptyModelTrigger = setting("Model");
    expect(emptyModelTrigger).toHaveTextContent("No models available");
    expect(emptyModelTrigger).toBeDisabled();
    fireEvent.click(emptyModelTrigger);
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save Runtime" })).toBeDisabled();

    await act(async () => {
      queryClient.setQueryData(localComputersQueryKey("tenant-northstar"), {
        items: [
          {
            ...computer,
            runtimes: computer.runtimes.map((item) =>
              item.type === "claude"
                ? {
                    models: [
                      {
                        id: "claude-sonnet-4-6",
                        label: "Claude Sonnet 4.6",
                      },
                    ],
                    status: "ready" as const,
                    type: item.type,
                  }
                : item,
            ),
          },
        ],
      });
    });
    await waitFor(() =>
      expect(setting("Model")).toHaveTextContent("Claude Sonnet 4.6"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save Runtime" }));
    expect(onSave).toHaveBeenCalledWith({
      runtime: {
        model: "claude-sonnet-4-6",
        placement: {
          computer_id: "computer-old",
          runtime_type: "claude",
          type: "local",
          workspace_grant_id: "grant-workspace",
        },
      },
    });
  });

  it("picks a model once the chosen runtime turns ready while open", async () => {
    const onSave = vi.fn<(input: AgentRuntimeUpdateInput) => void>();
    const computer = localComputer("computer-old", "Old Mac", "online");
    // A signed-out runtime reports no models until it is ready.
    const claudeModels = computer.runtimes[0]!.models;
    computer.runtimes[0] = { ...computer.runtimes[0]!, models: [] };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    renderDialog({
      computersOverride: { items: [computer] },
      onSave,
      queryClient,
    });
    await choose("Runtime", "Claude Code", "Sign-in required");
    expect(screen.getByRole("button", { name: "Save Runtime" })).toBeDisabled();

    await act(async () => {
      queryClient.setQueryData(localComputersQueryKey("tenant-northstar"), {
        items: [
          {
            ...computer,
            runtimes: computer.runtimes.map((item) =>
              item.type === "claude"
                ? {
                    models: claudeModels,
                    status: "ready" as const,
                    type: item.type,
                  }
                : item,
            ),
          },
        ],
      });
    });
    await waitFor(() =>
      expect(setting("Model")).toHaveTextContent("Claude default"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save Runtime" }));
    expect(onSave).toHaveBeenCalledWith({
      runtime: {
        model: "claude-default",
        placement: {
          computer_id: "computer-old",
          runtime_type: "claude",
          type: "local",
          workspace_grant_id: "grant-workspace",
        },
      },
    });
  });

  it("blocks an unauthenticated target and allows choosing a ready runtime again", async () => {
    const onSave = vi.fn();
    renderDialog({ onSave });
    await waitFor(() => expect(setting("Runtime")).toHaveTextContent("Codex"));
    await choose("Runtime", "Claude Code", "Sign-in required");
    expect(screen.getByText("Claude Code sign-in required")).toBeVisible();
    expect(screen.getByText("claude auth login")).toBeVisible();
    expect(screen.getByRole("button", { name: "Save Runtime" })).toBeDisabled();
    await choose("Runtime", "Codex", "Ready");
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Save Runtime" }),
      ).toBeEnabled(),
    );
    expect(onSave).not.toHaveBeenCalled();
  });

  it("saves on an offline Computer from its last reported Runtimes", async () => {
    renderDialog({
      onSave: vi.fn(),
      computersOverride: {
        items: [localComputer("computer-old", "Old Mac", "offline")],
      },
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Save Runtime" }),
      ).toBeEnabled(),
    );
  });

  it("moves to another computer keeping the ready runtime, model, and reasoning", async () => {
    const onSave = vi.fn<(input: AgentRuntimeUpdateInput) => void>();
    const registration = localCodexAgent();
    registration.runtime.model = "codex-fast";
    registration.runtime.reasoning_effort = "high";
    const target = localComputer("computer-new", "New Mac", "online", {
      workspace_grants: [
        { grant_id: "grant-read", label: "Read only", mode: "read-only" },
        {
          grant_id: "grant-new-workspace",
          label: "New workspace",
          mode: "workspace-write",
        },
      ],
    });
    renderDialog({
      computersOverride: {
        items: [localComputer("computer-old", "Old Mac", "online"), target],
      },
      field: "computer",
      onSave,
      registration,
    });
    await waitFor(() =>
      expect(setting("Computer")).toHaveTextContent("Old Mac"),
    );
    expect(screen.queryByText(agentRuntimeMessages.moveHint.source)).toBeNull();
    await choose("Computer", "New Mac", "Online");
    expect(setting("Runtime")).toHaveTextContent("Codex");
    expect(setting("Model")).toHaveTextContent("Codex fast");
    expect(setting("Thinking")).toHaveTextContent("High");
    expect(
      screen.getByText(agentRuntimeMessages.moveHint.source),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Move Agent" }));
    expect(onSave).toHaveBeenCalledWith({
      runtime: {
        model: "codex-fast",
        reasoning_effort: "high",
        placement: {
          computer_id: "computer-new",
          runtime_type: "codex",
          type: "local",
          workspace_grant_id: "grant-new-workspace",
        },
      },
    });
  });

  it("falls back to the target's first model and its default reasoning", async () => {
    const onSave = vi.fn<(input: AgentRuntimeUpdateInput) => void>();
    const registration = localCodexAgent();
    registration.runtime.model = "codex-fast";
    registration.runtime.reasoning_effort = "high";
    const target = localComputer("computer-new", "New Mac", "online");
    target.runtimes = [
      {
        models: [
          {
            id: "codex-next",
            label: "Codex next",
            allowed_reasoning_effort: ["low", "medium"],
            default_reasoning_effort: "medium",
          },
        ],
        status: "ready",
        type: "codex",
      },
    ];
    renderDialog({
      computersOverride: {
        items: [localComputer("computer-old", "Old Mac", "online"), target],
      },
      field: "computer",
      onSave,
      registration,
    });
    await waitFor(() =>
      expect(setting("Computer")).toHaveTextContent("Old Mac"),
    );
    await choose("Computer", "New Mac", "Online");
    expect(setting("Model")).toHaveTextContent("Codex next");
    expect(setting("Thinking")).toHaveTextContent("Medium");
    fireEvent.click(screen.getByRole("button", { name: "Move Agent" }));
    expect(onSave).toHaveBeenCalledWith({
      runtime: expect.objectContaining({
        model: "codex-next",
        reasoning_effort: "medium",
      }),
    });
  });

  it("leaves the runtime empty when the current runtime isn't ready on the target", async () => {
    const onSave = vi.fn<(input: AgentRuntimeUpdateInput) => void>();
    const target = localComputer("computer-new", "New Mac", "online");
    target.runtimes = [
      {
        error_code: "RUNTIME_AUTHENTICATION_REQUIRED",
        message: "Codex authentication is required",
        models: [{ id: "codex-default", label: "Codex default" }],
        status: "authentication_required",
        type: "codex",
      },
      {
        models: [{ id: "claude-default", label: "Claude default" }],
        status: "ready",
        type: "claude",
      },
    ];
    renderDialog({
      computersOverride: {
        items: [localComputer("computer-old", "Old Mac", "online"), target],
      },
      field: "computer",
      onSave,
    });
    await waitFor(() =>
      expect(setting("Computer")).toHaveTextContent("Old Mac"),
    );
    await choose("Computer", "New Mac", "Online");
    expect(setting("Runtime")).toHaveTextContent("Choose a runtime");
    expect(
      screen.getByText("Codex isn't ready on New Mac. Choose another Runtime."),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Move Agent" })).toBeDisabled();
    await choose("Runtime", "Claude Code", "Ready");
    expect(setting("Model")).toHaveTextContent("Claude default");
    fireEvent.click(screen.getByRole("button", { name: "Move Agent" }));
    expect(onSave).toHaveBeenCalledWith({
      runtime: {
        model: "claude-default",
        placement: {
          computer_id: "computer-new",
          runtime_type: "claude",
          type: "local",
          workspace_grant_id: "grant-workspace",
        },
      },
    });
  });

  it("offers offline computers and disables upgrade-required ones as move targets", async () => {
    renderDialog({
      computersOverride: {
        items: [
          localComputer("computer-old", "Old Mac", "online"),
          localComputer("computer-offline", "Offline Mac", "offline"),
          localComputer("computer-legacy", "Legacy Mac", "online", {
            upgrade_required: true,
          }),
        ],
      },
      field: "computer",
      onSave: vi.fn(),
    });
    await waitFor(() =>
      expect(setting("Computer")).toHaveTextContent("Old Mac"),
    );
    const list = await openSetting("Computer");
    const offline = within(list).getByRole("option", {
      name: optionName("Offline Mac", "Offline"),
    });
    expect(offline).toBeEnabled();
    const legacy = within(list).getByRole("option", {
      name: optionName("Legacy Mac", "Online · Upgrade required"),
    });
    expect(legacy).toBeDisabled();
    const current = within(list).getByRole("option", {
      name: optionName("Old Mac", "Online"),
    });
    expect(current).toBeEnabled();
    expect(current).toHaveAttribute("aria-selected", "true");
  });

  it("cannot move to a computer without a writable workspace", async () => {
    const onSave = vi.fn();
    renderDialog({
      computersOverride: {
        items: [
          localComputer("computer-old", "Old Mac", "online"),
          localComputer("computer-new", "New Mac", "online", {
            workspace_grants: [
              { grant_id: "grant-read", label: "Read only", mode: "read-only" },
            ],
          }),
        ],
      },
      field: "computer",
      onSave,
    });
    await waitFor(() =>
      expect(setting("Computer")).toHaveTextContent("Old Mac"),
    );
    await choose("Computer", "New Mac", "Online");
    expect(
      screen.getByText(
        "This computer has no writable workspace. Choose another computer.",
      ),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Move Agent" })).toBeDisabled();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("links Pi runtime settings to Local models when ready with models", async () => {
    const onClose = vi.fn();
    const computer = localComputer("computer-old", "Old Mac", "online");
    computer.runtimes = [
      ...computer.runtimes,
      {
        models: [
          {
            id: "localmodels-library/qwen3-coder-30b",
            label: "Qwen3 Coder 30B",
          },
        ],
        status: "ready",
        type: "pi",
      },
    ];
    renderDialog({
      computersOverride: { items: [computer] },
      onClose,
      onSave: vi.fn(),
    });
    await choose("Runtime", "Pi", "Ready");

    const link = await screen.findByRole("link", { name: "Settings › Models" });
    expect(link).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/models?computer=computer-old",
    );
    expect(link.closest("p")).toHaveTextContent(
      "Get more models in Settings › Models.",
    );
    fireEvent.click(link);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each(["ready-empty", "not-installed"] as const)(
    "guides Pi setup in Local models when %s",
    async (mode) => {
      const onClose = vi.fn();
      const computer = localComputer("computer-old", "Old Mac", "online");
      computer.runtimes = [
        ...computer.runtimes,
        mode === "ready-empty"
          ? {
              models: [],
              status: "ready",
              type: "pi",
            }
          : {
              message: "Install Pi on this computer.",
              models: [],
              status: "not_installed",
              type: "pi",
            },
      ];
      renderDialog({
        computersOverride: { items: [computer] },
        onClose,
        onSave: vi.fn(),
      });
      await choose(
        "Runtime",
        "Pi",
        mode === "ready-empty" ? "Ready" : "Not installed",
      );

      if (mode === "ready-empty") {
        expect(
          await screen.findByText("No models are available for this runtime."),
        ).toBeVisible();
      }
      const link = await screen.findByRole("link", {
        name: "Settings › Models",
      });
      expect(link).toHaveAttribute(
        "href",
        "/t/tenant-northstar/settings/models?computer=computer-old",
      );
      expect(link.closest("p")).toHaveTextContent(
        mode === "ready-empty"
          ? "Download and load a local model in Settings › Models to run Agents with Pi on this computer."
          : "No local model on Old Mac yet. Download one or set a model source in Settings › Models.",
      );
      fireEvent.click(link);
      expect(onClose).toHaveBeenCalledTimes(1);
    },
  );

  it("resolves an unloaded local model name in the unavailable Model option", async () => {
    const computer = localComputer("computer-old", "Old Mac", "online");
    computer.runtimes = [
      ...computer.runtimes,
      { models: [], status: "ready", type: "pi" },
    ];
    const registration = localCodexAgent();
    registration.runtime = {
      model: "localmodels-library/qwen3-coder-30b",
      placement: {
        computer_id: "computer-old",
        runtime_type: "pi",
        type: "local",
        workspace_grant_id: "grant-workspace",
      },
    };
    const api = {
      GET: vi.fn().mockResolvedValue({
        data: {
          available: true,
          computer: {
            computer_id: "computer-old",
            display_name: "Old Mac",
            status: "online",
          },
          models: [
            {
              model: {
                id: "qwen3-coder-30b:Q4_K_M",
                name: "Qwen3 Coder 30B",
                pi_model: "localmodels-library/qwen3-coder-30b",
                state: "idle",
              },
              used_by: [],
            },
          ],
          pools: [],
          viewer_is_owner: true,
        },
        response: new Response(null, { status: 200 }),
      }),
    };
    renderDialog({
      api,
      computersOverride: { items: [computer] },
      onSave: vi.fn(),
      registration,
    });

    await waitFor(() =>
      expect(setting("Model")).toHaveTextContent(
        "Qwen3 Coder 30B · Unavailable",
      ),
    );
  });

  it("resolves a legacy localmodels-library Agent model against a direct-Pi local model snapshot", async () => {
    const computer = localComputer("computer-old", "Old Mac", "online");
    computer.runtimes = [
      ...computer.runtimes,
      { models: [], status: "ready", type: "pi" },
    ];
    const registration = localCodexAgent();
    registration.runtime = {
      model:
        "localmodels-library/localmodels-lib-qwen3-coder-30b/Qwen3-Coder-30B",
      placement: {
        computer_id: "computer-old",
        runtime_type: "pi",
        type: "local",
        workspace_grant_id: "grant-workspace",
      },
    };
    const api = {
      GET: vi.fn().mockResolvedValue({
        data: {
          available: true,
          computer: {
            computer_id: "computer-old",
            display_name: "Old Mac",
            status: "online",
          },
          models: [
            {
              model: {
                id: "qwen3-coder-30b:Q4_K_M",
                name: "Qwen3 Coder 30B",
                pi_model: "localmodels-lib-qwen3-coder-30b/Qwen3-Coder-30B",
                state: "idle",
              },
              used_by: [],
            },
          ],
          pools: [],
          viewer_is_owner: true,
        },
        response: new Response(null, { status: 200 }),
      }),
    };
    renderDialog({
      api,
      computersOverride: { items: [computer] },
      onSave: vi.fn(),
      registration,
    });

    await waitFor(() =>
      expect(setting("Model")).toHaveTextContent(
        "Qwen3 Coder 30B · Unavailable",
      ),
    );
  });

  it("explains an incompatible Codex runtime with version, diagnostic detail, and update command", async () => {
    const computer = localComputer("computer-old", "Studio Mac", "online", {
      platform: "darwin",
      runtimes: [
        {
          error_code: "RUNTIME_INCOMPATIBLE",
          message: "codex version 0.150.1 is below minimum 0.166.0",
          models: [],
          status: "incompatible",
          type: "codex",
          version: "codex-cli 0.150.1",
        },
      ],
    });
    renderDialog({
      computersOverride: { items: [computer] },
      onSave: vi.fn(),
    });

    expect(await screen.findByText("Codex update required")).toBeVisible();
    expect(
      screen.getByText("codex version 0.150.1 is below minimum 0.166.0"),
    ).toBeVisible();
    expect(screen.getByText("npm install -g @openai/codex")).toBeVisible();
    expect(
      screen.getByText(
        "If you installed Codex from Homebrew or its macOS app, update it there instead.",
      ),
    ).toBeVisible();
    expect(
      screen.queryByText("Studio Mac needs an update to run Codex."),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save Runtime" })).toBeDisabled();
  });

  it("distinguishes a Computer daemon upgrade requirement from a Runtime update", async () => {
    const computer = localComputer("computer-old", "Studio Mac", "online", {
      upgrade_required: true,
    });
    renderDialog({
      computersOverride: { items: [computer] },
      onSave: vi.fn(),
    });

    const link = await screen.findByRole("link", {
      name: "Settings › Computers",
    });
    expect(link).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/computers",
    );
    expect(link.closest("div")).toHaveTextContent(
      "Studio Mac needs a Linger update.",
    );
    expect(
      screen.queryByText(
        "Install and sign in to this runtime on the computer, then wait for it to become ready.",
      ),
    ).not.toBeInTheDocument();
  });

  it("guides Pi to Settings › Models when local models are available and none is downloaded", async () => {
    const onClose = vi.fn();
    const computer = localComputer("computer-old", "Studio Mac", "online", {
      platform: "darwin",
    });
    computer.runtimes = [
      ...computer.runtimes,
      {
        error_code: "RUNTIME_AUTHENTICATION_REQUIRED",
        message:
          "Configure a Pi API key or open pi and enter /login as the Computer user",
        models: [],
        status: "authentication_required",
        type: "pi",
        version: "1.5.2",
      },
    ];
    const api = mockLocalModelsApi({
      available: true,
      models: [
        {
          model: {
            availability: { downloadable: true },
            id: "qwen3-coder-30b:Q4_K_M",
            name: "Qwen3 Coder 30B",
            pi_model: "localmodels-library/qwen3-coder-30b",
            state: "absent",
          },
          used_by: [],
        },
      ],
    });
    renderDialog({
      api,
      computersOverride: { items: [computer] },
      onClose,
      onSave: vi.fn(),
    });

    await choose("Runtime", "Pi", "Model needed");

    expect(await screen.findByText("Pi needs a model")).toBeVisible();
    const links = screen.getAllByRole("link", { name: "Settings › Models" });
    expect(links).toHaveLength(1);
    expect(links[0]!.closest("p")).toHaveTextContent(
      "No local model on Studio Mac yet.",
    );
    expect(links[0]).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/models?computer=computer-old",
    );
    expect(
      screen.queryByText("Using the standalone Pi CLI instead?"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(
        "Download and load a local model in Settings › Models to run Agents with Pi on this computer.",
      ),
    ).not.toBeInTheDocument();
    fireEvent.click(links[0]!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows download progress instead of Pi sign-in while a local model is downloading", async () => {
    const computer = localComputer("computer-old", "Studio Mac", "online", {
      platform: "darwin",
    });
    computer.runtimes = [
      ...computer.runtimes,
      {
        error_code: "RUNTIME_AUTHENTICATION_REQUIRED",
        message: "sign in",
        models: [],
        status: "authentication_required",
        type: "pi",
      },
    ];
    const api = mockLocalModelsApi({
      available: true,
      models: [
        {
          model: {
            download: {
              bytes_per_second: 50_000_000,
              done_bytes: 420,
              step: "download",
              total_bytes: 1_000,
            },
            id: "qwen3-coder-30b:Q4_K_M",
            name: "Qwen3 Coder 30B",
            pi_model: "localmodels-library/qwen3-coder-30b",
            state: "downloading",
          },
          used_by: [],
        },
      ],
    });
    renderDialog({
      api,
      computersOverride: { items: [computer] },
      onSave: vi.fn(),
    });

    await choose("Runtime", "Pi", "Downloading model");

    expect(await screen.findByText("Downloading local model")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Settings › Models" }).closest("p"),
    ).toHaveTextContent("Qwen3 Coder 30B is downloading on Studio Mac (42%).");
    expect(screen.queryByText("Pi sign-in required")).not.toBeInTheDocument();
  });

  it("shows stopped download guidance when a local model download failed", async () => {
    const computer = localComputer("computer-old", "Studio Mac", "online");
    computer.runtimes = [
      ...computer.runtimes,
      {
        error_code: "RUNTIME_AUTHENTICATION_REQUIRED",
        message: "sign in",
        models: [],
        status: "authentication_required",
        type: "pi",
      },
    ];
    const api = mockLocalModelsApi({
      available: true,
      models: [
        {
          model: {
            error: { code: "NETWORK_UNAVAILABLE" },
            id: "qwen3-coder-30b:Q4_K_M",
            name: "Qwen3 Coder 30B",
            pi_model: "localmodels-library/qwen3-coder-30b",
            state: "failed",
          },
          used_by: [],
        },
      ],
    });
    renderDialog({
      api,
      computersOverride: { items: [computer] },
      onSave: vi.fn(),
    });

    await choose("Runtime", "Pi", "Model needed");

    expect(
      await screen.findByText("Local model download stopped"),
    ).toBeVisible();
  });

  it("directs Pi to Settings › Models even when local models are unavailable", async () => {
    const computer = localComputer("computer-old", "Linux Server", "online", {
      platform: "linux",
    });
    computer.runtimes = [
      ...computer.runtimes,
      {
        error_code: "RUNTIME_AUTHENTICATION_REQUIRED",
        message: "sign in",
        models: [],
        status: "authentication_required",
        type: "pi",
      },
    ];
    const api = mockLocalModelsApi({
      available: false,
      models: [],
      reason: { code: "TOOL_NOT_INSTALLED" },
    });
    renderDialog({
      api,
      computersOverride: { items: [computer] },
      onSave: vi.fn(),
    });

    await choose("Runtime", "Pi", "Model needed");

    expect(await screen.findByText("Pi needs a model")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Settings › Models" }),
    ).toBeVisible();
    expect(
      screen.queryByText("Or enter /login in Pi."),
    ).not.toBeInTheDocument();
  });

  it("shows checking and check-failed states clearly instead of install fallback", async () => {
    const computer = localComputer("computer-old", "Studio Mac", "online", {
      runtimes: [
        {
          models: [],
          status: "unknown",
          type: "codex",
        },
        {
          error_code: "RUNTIME_DIAGNOSTIC_FAILED",
          message: "Claude authentication status probe failed",
          models: [],
          status: "error",
          type: "claude",
        },
      ],
    });
    renderDialog({
      computersOverride: { items: [computer] },
      onSave: vi.fn(),
    });

    expect(await screen.findByText("Checking Codex")).toBeVisible();
    expect(
      screen.queryByText(
        "Install and sign in to this runtime on the computer, then wait for it to become ready.",
      ),
    ).not.toBeInTheDocument();

    await choose("Runtime", "Claude Code", "Could not check");

    expect(await screen.findByText("Couldn't check Claude Code")).toBeVisible();
    expect(
      screen.getByText("Claude authentication status probe failed"),
    ).toBeVisible();
  });

  it("lists downloaded Pi local models without a running state", async () => {
    const api = mockLocalModelsApi({
      models: [
        {
          model: {
            availability: { downloadable: true },
            context_tokens: 65536,
            description: "",
            download_bytes: 3_500_000_000,
            fit: "unified",
            id: "spark-x2.6-4b-q4km:Q4_K_M",
            memory_bytes: 7_200_000_000,
            name: "Spark-X2.6 4B (Q4_K_M)",
            pi_model:
              "localmodels-lib-spark-x2-6-4b-q4km-q4-k-m/Spark-X2.6-4B-Q4_K_M",
            pool: "unified",
            quant: "Q4_K_M",
            recommended: false,
            state: "idle",
            vision: false,
          },
          used_by: [],
        },
        {
          model: {
            availability: { downloadable: true },
            context_tokens: 131072,
            description: "",
            download_bytes: 18_000_000_000,
            fit: "unified",
            id: "qwen3-coder-30b:Q4_K_M",
            memory_bytes: 18_000_000_000,
            name: "Qwen3 Coder 30B",
            pi_model: "localmodels-lib-qwen3-coder-30b/Qwen3-Coder-30B",
            pool: "unified",
            quant: "Q4_K_M",
            recommended: true,
            state: "loaded",
            vision: false,
          },
          used_by: [],
        },
      ],
    });
    const computersOverride: TeamHubLocalComputerPage = {
      items: [
        localComputer("computer-old", "Old Mac", "online", {
          runtimes: [
            {
              models: [
                {
                  id: "localmodels-byok/deepseek/deepseek-v4.1-flash-1017",
                  label: "deepseek/deepseek-v4.1-flash-1017",
                },
                {
                  id: "localmodels-lib-spark-x2-6-4b-q4km-q4-k-m/Spark-X2.6-4B-Q4_K_M",
                  label: "Spark-X2.6 4B (Q4_K_M)",
                },
                {
                  id: "localmodels-lib-qwen3-coder-30b/Qwen3-Coder-30B",
                  label: "Qwen3 Coder 30B",
                },
              ],
              status: "ready",
              type: "pi",
            },
          ],
        }),
      ],
    };
    const piAgent: TeamHubTenantAgent = {
      ...localCodexAgent(),
      runtime: {
        ...localCodexAgent().runtime,
        model: "localmodels-byok/deepseek/deepseek-v4.1-flash-1017",
        placement: {
          ...localCodexAgent().runtime.placement!,
          runtime_type: "pi",
        },
      },
    };

    renderDialog({
      api,
      computersOverride,
      onSave: vi.fn(),
      registration: piAgent,
    });

    const list = await openSetting("Model");
    expect(
      await within(list).findByRole("option", {
        name: /Spark-X2\.6 4B \(Q4_K_M\)/u,
      }),
    ).toBeVisible();
    expect(
      within(list).getByRole("option", {
        name: /Qwen3 Coder 30B/u,
      }),
    ).toBeVisible();
    expect(
      within(list).getByRole("option", {
        name: /DeepSeek V4\.1 Flash 1017.*deepseek-v4\.1-flash-1017/u,
      }),
    ).toBeVisible();

    fireEvent.click(
      within(list).getByRole("option", {
        name: /Spark-X2\.6 4B \(Q4_K_M\)/u,
      }),
    );
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(setting("Model")).toHaveTextContent(/Spark-X2\.6 4B \(Q4_K_M\)/u);
  });

  it("keeps legacy local and BYOK Pi sentinels editable on the current Computer and preserves source on move", async () => {
    const onSave = vi.fn<(input: AgentRuntimeUpdateInput) => void>();
    const byokModel = {
      id: "localmodels-byok/gpt-5.4",
      label: "GPT-5.4",
      is_default: true,
    };
    const localModel = {
      id: "localmodels-lib-qwen3-4b/Qwen3-4B",
      label: "Qwen3 4B",
      is_default: false,
    };
    const piComputer = (id: string, name: string) =>
      localComputer(id, name, "online", {
        runtimes: [
          {
            models: [byokModel, localModel],
            status: "ready",
            type: "pi",
          },
        ],
      });
    const legacyLocalPiAgent: TeamHubTenantAgent = {
      ...localCodexAgent(),
      runtime: {
        model: "localmodels/localmodels-agent",
        placement: {
          computer_id: "computer-old",
          runtime_type: "pi",
          type: "local",
          workspace_grant_id: "grant-workspace",
        },
      },
    };
    renderDialog({
      api: mockLocalModelsApi({}),
      computersOverride: {
        items: [
          piComputer("computer-old", "Old Mac"),
          piComputer("computer-new", "New Mac"),
        ],
      },
      field: "computer",
      onSave,
      registration: legacyLocalPiAgent,
    });
    await waitFor(() => expect(setting("Model")).toHaveTextContent("Qwen3 4B"));
    expect(screen.getByRole("button", { name: "Save Runtime" })).toBeEnabled();

    await choose("Computer", "New Mac", "Online");
    expect(setting("Model")).toHaveTextContent("Qwen3 4B");
    fireEvent.click(screen.getByRole("button", { name: "Move Agent" }));
    expect(onSave).toHaveBeenCalledWith({
      runtime: expect.objectContaining({
        model: localModel.id,
        placement: expect.objectContaining({
          computer_id: "computer-new",
          runtime_type: "pi",
        }),
      }),
    });
  });

  it("renders PolyStrata/llama.cpp engine pills, without quantization or running state, for dual-engine local Pi installs", async () => {
    const polyPiId =
      "localmodels-lib-inkling-2-mini-gsq-iq3s-poly/Inkling-2-Mini";
    const llamaPiId = "localmodels-lib-inkling-2-mini/Inkling-2-Mini";
    const api = mockLocalModelsApi({
      models: [
        {
          model: {
            availability: { downloadable: true },
            context_tokens: 131_072,
            description: "",
            display_name: "Inkling 2 Mini",
            download_bytes: 10_600_000_000,
            engine: "polystrata",
            engine_display_name: "PolyStrata",
            fit: "gpu",
            id: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
            memory_bytes: 8_900_000_000,
            name: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
            pi_model: polyPiId,
            pool: "gpu:0",
            quant: "GSQ-RCO-IQ3_S",
            quant_fidelity: "high_fidelity_compact",
            recommended: false,
            state: "loaded",
            vision: true,
          },
          used_by: [],
        },
        {
          model: {
            availability: { downloadable: true },
            context_tokens: 131_072,
            description: "",
            display_name: "Inkling 2 Mini",
            download_bytes: 16_400_000_000,
            engine: "llama.cpp",
            engine_display_name: "llama.cpp",
            fit: "gpu",
            id: "inkling-2-mini:UD-Q4_K_M",
            memory_bytes: 14_000_000_000,
            name: "Inkling 2 Mini (UD-Q4_K_M)",
            pi_model: llamaPiId,
            pool: "gpu:0",
            quant: "UD-Q4_K_M",
            quant_fidelity: "near_lossless",
            recommended: false,
            state: "idle",
            vision: true,
          },
          used_by: [],
        },
      ],
    });
    const computersOverride: TeamHubLocalComputerPage = {
      items: [
        localComputer("computer-old", "GPU Rig", "online", {
          runtimes: [
            {
              models: [
                {
                  id: polyPiId,
                  label: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
                },
                {
                  id: llamaPiId,
                  label: "Inkling 2 Mini (UD-Q4_K_M)",
                },
              ],
              status: "ready",
              type: "pi",
            },
          ],
        }),
      ],
    };
    const piAgent: TeamHubTenantAgent = {
      ...localCodexAgent(),
      runtime: {
        ...localCodexAgent().runtime,
        model: polyPiId,
        placement: {
          ...localCodexAgent().runtime.placement!,
          runtime_type: "pi",
        },
      },
    };

    renderDialog({
      api,
      computersOverride,
      onSave: vi.fn(),
      registration: piAgent,
    });

    const list = await openSetting("Model");
    const polyOption = await within(list).findByRole("option", {
      name: /Inkling 2 Mini\s*PolyStrata/u,
    });
    // Local models show no quantization and no running state in the picker.
    expect(polyOption.querySelector("[data-model-quant]")).toBeNull();
    expect(
      polyOption.querySelector('[data-model-engine="polystrata"]'),
    ).toHaveTextContent("PolyStrata");
    expect(polyOption.querySelector("[data-model-state]")).toBeNull();

    const llamaOption = within(list).getByRole("option", {
      name: /Inkling 2 Mini\s*llama\.cpp/u,
    });
    expect(
      llamaOption.querySelector('[data-model-engine="llama.cpp"]'),
    ).toHaveTextContent("llama.cpp");
    expect(llamaOption.querySelector("[data-model-state]")).toBeNull();
  });

  it("renders structured model names with Default and quant pills, monospace subtitles, and hides Thinking when unsupported", async () => {
    const onSave = vi.fn<(input: AgentRuntimeUpdateInput) => void>();
    const computer = localComputer("computer-old", "MacBook Pro", "online", {
      runtimes: [
        {
          models: [
            {
              allowed_reasoning_effort: ["low", "medium", "high"],
              default_reasoning_effort: "high",
              id: "default",
              is_default: true,
              label: "Default (recommended) · claude-opus-5-5",
            },
            {
              allowed_reasoning_effort: ["low", "medium", "high"],
              id: "anthropic/claude-sonnet-4-6-20260219",
              label: "anthropic/claude-sonnet-4-6-20260219",
            },
            {
              id: "localmodels-lib-qwen3-32b-instruct-2507-q4_k_m",
              label: "localmodels-lib-qwen3-32b-instruct-2507-q4_k_m",
            },
          ],
          status: "ready",
          type: "claude",
        },
      ],
    });
    const registration: TeamHubTenantAgent = {
      ...localCodexAgent(),
      runtime: {
        model: "default",
        placement: {
          computer_id: "computer-old",
          runtime_type: "claude",
          type: "local",
          workspace_grant_id: "grant-workspace",
        },
        reasoning_effort: "high",
      },
    };
    renderDialog({
      computersOverride: { items: [computer] },
      onSave,
      registration,
    });

    await waitFor(() =>
      expect(setting("Model")).toHaveTextContent("Claude Opus 5.5"),
    );
    expect(setting("Model")).toHaveTextContent("Default");
    expect(setting("Model")).not.toHaveTextContent("Default (recommended)");
    expect(setting("Thinking")).toHaveTextContent("High");

    const list = await openSetting("Model");
    expect(
      within(list).getByRole("option", {
        name: /Claude Opus 5\.5.*Default.*claude-opus-5-5/u,
      }),
    ).toBeVisible();
    expect(
      within(list).getByRole("option", {
        name: /Claude Sonnet 4\.6.*anthropic\/claude-sonnet-4-6-20260219/u,
      }),
    ).toBeVisible();
    const qwenOption = within(list).getByRole("option", {
      name: /Qwen 3 32B.*Q4.*Local · Q4_K_M/u,
    });
    expect(qwenOption).toBeVisible();

    // Selecting a model without allowed_reasoning_effort automatically hides Thinking.
    fireEvent.click(qwenOption);
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(
      screen.queryByRole("combobox", { name: "Agent thinking depth" }),
    ).toBeNull();
  });
});

const settingNames = {
  Computer: "Agent computer",
  Model: "Agent model",
  Runtime: "Agent runtime",
  Thinking: "Agent thinking depth",
} as const;

type Setting = keyof typeof settingNames;

/** A setting's Select trigger. */
function setting(label: Setting) {
  return screen.getByRole("combobox", { name: settingNames[label] });
}

async function chooseModel(name: string) {
  const list = await openSetting("Model");
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  fireEvent.click(
    await within(list).findByRole("option", {
      name: new RegExp(escape(name), "u"),
    }),
  );
  await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
}

/** Opens a setting's Select once the dialog has loaded and returns its
 * floating list. */
async function openSetting(label: Setting) {
  await waitFor(() => expect(setting(label)).toBeEnabled());
  fireEvent.click(setting(label));
  return screen.findByRole("listbox");
}

/** A choice's name: its label, followed by its status when it has one. */
function optionName(name: string, status?: string) {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `^${escape(name)}${status ? `\\s*${escape(status)}` : ""}$`,
  );
}

/** Picks a choice and checks its list closes. A Computer or Runtime status
 * is checked before choosing; a Pi status settles once the Computer's local
 * models load. */
async function choose(label: Setting, name: string, status?: string) {
  const list = await openSetting(label);
  fireEvent.click(
    await within(list).findByRole("option", { name: optionName(name, status) }),
  );
  await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
}

function mockLocalModelsApi(overrides: Record<string, unknown>) {
  return {
    GET: vi.fn().mockResolvedValue({
      data: {
        available: true,
        computer: {
          computer_id: "computer-old",
          display_name: "Studio Mac",
          status: "online",
        },
        models: [],
        pools: [],
        viewer_is_owner: true,
        ...overrides,
      },
      response: new Response(null, { status: 200 }),
    }),
  };
}

function renderDialog({
  api,
  field = "runtime",
  onClose = vi.fn(),
  onSave,
  registration = localCodexAgent(),
  computersOverride,
  computersPending = false,
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
}: {
  api?: { GET: ReturnType<typeof vi.fn> };
  queryClient?: QueryClient;
  field?: AgentRuntimeField;
  onClose?: () => void;
  onSave: (input: AgentRuntimeUpdateInput) => void;
  registration?: TeamHubTenantAgent;
  computersOverride?: TeamHubLocalComputerPage;
  /** Leaves the computers request unanswered, as while it is in flight. */
  computersPending?: boolean;
}) {
  const computers: TeamHubLocalComputerPage = computersOverride ?? {
    items: [
      localComputer("computer-old", "Old Mac", "online"),
      localComputer("computer-new", "New Mac", "online"),
    ],
  };
  const client = {
    ...(api ? { api: api as never } : {}),
    listTenantLocalComputers: computersPending
      ? vi.fn(() => new Promise<TeamHubLocalComputerPage>(() => {}))
      : vi.fn().mockResolvedValue(computers),
  };

  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <EditAgentRuntimeDialog
          field={field}
          client={client}
          isPending={false}
          onClose={onClose}
          onSave={onSave}
          registration={registration}
          tenantId="tenant-northstar"
        />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

function localComputer(
  computerId: string,
  displayName: string,
  status: "online" | "offline",
  overrides: Partial<LocalComputer> = {},
): LocalComputer {
  return {
    active_operations: 0,
    computer_id: computerId,
    display_name: displayName,
    runtimes: [
      {
        error_code: "RUNTIME_AUTHENTICATION_REQUIRED",
        message: "Claude authentication is required",
        models: [{ id: "claude-default", label: "Claude default" }],
        status: "authentication_required",
        type: "claude",
      },
      {
        models: [
          { id: "codex-default", label: "Codex default" },
          {
            id: "codex-fast",
            label: "Codex fast",
            allowed_reasoning_effort: ["low", "high"],
          },
        ],
        status: "ready" as const,
        type: "codex" as const,
      },
    ],
    status,
    upgrade_required: false,
    workspace_grants: [
      {
        grant_id: "grant-workspace",
        label: "Workspace",
        mode: "workspace-write",
      },
    ],
    ...overrides,
  };
}

function localCodexAgent(): TeamHubTenantAgent {
  const timestamp = "2026-09-01T15:40:00Z";
  return {
    actor: {
      created_at: timestamp,
      display_name: "Local Codex",
      handle: "@local_codex",
      id: "actor-local-codex",
      kind: "agent",
      tenant_id: "tenant-northstar",
    },
    agent_management_id: "agent-local-codex",
    agent_type: "general",
    configuration_revision: 1,
    created_at: timestamp,
    created_by: {
      display_name: "Jenny Bin",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-northstar",
    },
    description: "",
    instructions: "Work locally.",
    runtime: {
      model: "codex-default",
      placement: {
        computer_id: "computer-old",
        runtime_type: "codex",
        type: "local",
        workspace_grant_id: "grant-workspace",
      },
    },
    skill_bindings: [],
    updated_at: timestamp,
    visibility_scope: "sponsor",
  };
}
