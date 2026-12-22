import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createRef } from "react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import {
  labView,
  localModel,
  modelView,
} from "@/features/local-models/local-models-test-support";
import type { LocalModel } from "@/features/local-models/local-models-queries";
import type { TeamHubTenantAgentUpdateInput } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { tenantAgentsQueryOptions } from "../room-queries";
import { DirectAgentModelSwitch } from "./direct-agent-model-switch";
import {
  MessageComposer,
  type MessageComposerHandle,
} from "./message-composer";
import { imageCapability, installedVisionModels } from "./vision-models";

const byok = "localmodels-byok/atlas";
const iris = "localmodels-lib-iris/iris";
const second = "localmodels-lib-lens/lens";
const png = new File(["image"], "icon.png", { type: "image/png" });
const draft = "Describe this icon";
const switchName = "Switch to Iris Vision";

function vision(fields: Partial<LocalModel> = {}) {
  return modelView(
    localModel({
      id: "iris",
      name: "Iris Vision",
      pi_model: iris,
      state: "loaded",
      vision: true,
      ...fields,
    }),
  );
}

function fixture() {
  const { seed, client, server } = createTestTeamHubRuntime();
  const tenantId = seed.tenant.id;
  const computer = seed.localComputers[0]!;
  computer.computer_id = "computer-lab";
  computer.runtimes = [
    {
      type: "pi",
      status: "ready",
      models: [
        { id: byok, label: "Atlas", supports_vision: false },
        { id: second, label: "Lens" },
        {
          id: iris,
          label: "Iris Vision",
          supports_vision: true,
          allowed_reasoning_effort: ["low", "high"],
          default_reasoning_effort: "low",
        },
      ],
    },
  ];
  const placement = {
    type: "local" as const,
    computer_id: computer.computer_id,
    workspace_grant_id: computer.workspace_grants[0]!.grant_id,
    runtime_type: "pi" as const,
  };
  const agent = seed.tenantAgents[0]!;
  agent.runtime = { model: byok, placement };
  const other = seed.tenantAgents[1]!;
  other.actor.display_name = "Nova";
  other.runtime = { model: iris, placement };
  const library = labView({
    models: [vision()],
    observed_at: new Date().toISOString(),
  });
  const refresh = vi.fn(() => ({
    computer_id: computer.computer_id,
    action: "refresh",
  }));
  server.on(
    "POST",
    "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
    refresh,
  );
  const inventory = vi.fn(async () => library);
  const patch = vi.fn(({ body }: { body: unknown }) => {
    const update = body as TeamHubTenantAgentUpdateInput;
    const saved = {
      ...agent,
      runtime: update.runtime!,
      configuration_revision: agent.configuration_revision + 1,
    };
    seed.tenantAgents[0] = saved;
    return saved;
  });
  server.on(
    "GET",
    "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
    inventory,
  );
  server.on("PATCH", "/v0/tenants/{tenantId}/agents/{agentId}", patch);
  server.on("POST", "/v0/rooms/{roomId}/presence", () => ({}));
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const stage = vi.fn(
    async (_input: {
      attachment: { clientId: string };
      idempotencyKey: string;
    }) => {},
  );
  const send = vi.fn();
  const composer = createRef<MessageComposerHandle>();

  function mount({
    shared = false,
    implicit = false,
    busy = false,
    creator = true,
    context = false,
    text = draft,
    restoreKey = undefined as string | undefined,
  } = {}) {
    const common = {
      client,
      currentActorId: creator ? agent.created_by.id : "viewer",
      tenantId,
      roomId: "room-all",
    };
    const message = seed.messagesByRoom.get(common.roomId)![0]!;
    function Composer() {
      const agents = useQuery(tenantAgentsQueryOptions(client, tenantId));
      if (!agents.data) return null;
      const registrations = new Map(
        agents.data.items.map((item) => [item.actor.id, item]),
      );
      const mentions = shared ? [agent.actor, other.actor] : [];
      return (
        <MessageComposer
          ref={composer}
          attachmentEnabled
          attachmentDraftKey={restoreKey}
          imageGuidance={{
            ...common,
            registrations,
            implicitAgentIds: shared && !implicit ? [] : [agent.actor.id],
            busyAgentIds: busy ? [agent.actor.id] : [],
          }}
          initialValue={text}
          initialMentions={mentions}
          mentionOptions={mentions}
          agentOptionsReady
          modelSwitch={
            shared ? undefined : (
              <DirectAgentModelSwitch
                {...common}
                registration={registrations.get(agent.actor.id)!}
              />
            )
          }
          selectedContextMessages={
            context
              ? [
                  {
                    ...message,
                    segments: [
                      {
                        type: "file",
                        document_id: "doc",
                        document_version_id: "version",
                        content: "preview",
                        media_type: "image/png",
                      },
                    ],
                  },
                ]
              : []
          }
          onSend={send}
          onStageAttachment={stage}
        />
      );
    }
    const view = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <Composer />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    return view;
  }
  return {
    computer,
    queryClient,
    refresh,
    seed,
    agent,
    other,
    library,
    inventory,
    mount,
    patch,
    stage,
    send,
    composer,
    catalog: computer.runtimes[0]!.models,
  };
}

async function attach(file = png) {
  fireEvent.change(await screen.findByLabelText("Choose message attachments"), {
    target: { files: [file] },
  });
}

describe("Room image guidance", () => {
  it("keeps the same upload and draft through cancel and an explicitly confirmed BYOK switch", async () => {
    const { agent, mount, send, stage, patch } = fixture();
    mount();
    await attach();
    expect(await screen.findByText(/· Text only/)).toBeVisible();
    const open = await screen.findByRole("button", { name: switchName });
    expect(
      screen.getByText(/Codex is using Atlas, a text-only model/),
    ).toBeVisible();
    fireEvent.click(open);
    await vi.dynamicImportSettled();
    await waitFor(() =>
      expect(screen.getByText(/across all Rooms and may reset/)).toBeVisible(),
    );
    expect(
      screen.getByRole("combobox", { name: "Agent model" }),
    ).toHaveTextContent("Iris Vision");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(patch).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Message Room")).toHaveValue(draft);
    fireEvent.click(open);
    fireEvent.click(
      await screen.findByRole("button", { name: "Save Runtime" }),
    );
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        expect.objectContaining({
          body: {
            expected_configuration_revision: 1,
            runtime: {
              model: iris,
              placement: agent.runtime.placement,
              reasoning_effort: "low",
            },
          },
        }),
      ),
    );
    await waitFor(() =>
      expect(screen.queryByText(/text-only model/)).toBeNull(),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByLabelText("Message Room")).toHaveValue(draft);
    expect(send).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByLabelText("Message Room"), { key: "Enter" });
    expect(stage).toHaveBeenCalledOnce();
    const { attachment, idempotencyKey } = stage.mock.calls[0]![0];
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        body: draft,
        attachmentInputs: [attachment],
        attachmentIdempotencyKey: idempotencyKey,
        files: [png],
      }),
    );
  });

  it("sends a pasted file alone and keeps Send and Enter available during lookup", async () => {
    const { inventory, mount, send } = fixture();
    inventory.mockImplementation(() => new Promise<never>(() => {}));
    mount({ text: "" });
    const editor = await screen.findByLabelText("Message Room");
    fireEvent.paste(editor, { clipboardData: { files: [png] } });
    const action = await screen.findByRole("button", { name: "Send as file" });
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    expect(action).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(action);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ body: "", files: [png] }),
    );
  });

  it("warns only mentioned text-only Agents and recomputes when mentions are removed", async () => {
    const { mount, inventory, agent, other, seed } = fixture();
    agent.supports_vision = false;
    other.supports_vision = true;
    seed.localComputers = [];
    mount({ shared: true, creator: false, text: "@Nova @Codex review" });
    await attach();
    expect(await screen.findByText(/Ask Codex’s creator/)).toBeVisible();
    expect(screen.getByText(/Codex is using .*text-only model/)).toBeVisible();
    expect(screen.queryByText(/Nova is using|unverified/)).toBeNull();
    expect(screen.getByRole("button", { name: "Send as file" })).toBeEnabled();
    expect(inventory).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Message Room"), {
      target: { value: "Sharing with the team" },
    });
    expect(screen.queryByText(/text-only model/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Send as file" })).toBeNull();
  });

  it.each(["@Nova review", "@Codex @Nova review", "sharing a file"])(
    "includes an implicit Another Me just once for %s",
    async (text) => {
      const { agent, mount } = fixture();
      agent.agent_type = "anotherme";
      mount({ shared: true, implicit: true, text });
      await attach();
      expect(await screen.findAllByText(/Codex is using Atlas/)).toHaveLength(
        1,
      );
    },
  );

  it("groups affected recipients with independent creator permissions", async () => {
    const { mount, other } = fixture();
    other.runtime.model = byok;
    other.supports_vision = false;
    mount({ shared: true, text: "@Codex @Nova review" });
    await attach();
    expect(
      await screen.findByRole("button", { name: switchName }),
    ).toBeVisible();
    expect(screen.getByText(/Ask Nova’s creator/)).toBeVisible();
    expect(screen.getAllByText(/text-only model/)).toHaveLength(2);
    expect(
      screen.getAllByRole("button", { name: "Send as file" }),
    ).toHaveLength(1);
  });

  it("recognizes structured image context and leaves unknown BYOK support unverified", async () => {
    const { catalog, mount } = fixture();
    delete catalog[0]!.supports_vision;
    mount({ context: true });
    expect(await screen.findByText(/Atlas, is unverified/)).toBeVisible();
    expect(screen.queryByText(/Text only/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Send as file" })).toBeNull();
  });

  it("keeps guidance through a dropped image upload retry and submits normally with Enter", async () => {
    const { composer, stage, mount, send } = fixture();
    stage.mockRejectedValueOnce(new Error("upload paused"));
    mount();
    const editor = await screen.findByLabelText("Message Room");
    act(() => {
      composer.current!.addFiles([png]);
    });
    const action = await screen.findByRole("button", { name: "Send as file" });
    expect(action).toBeDisabled();
    fireEvent.click(await screen.findByLabelText("Retry upload icon.png"));
    await waitFor(() => expect(action).toBeEnabled());
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ body: draft, files: [png] }),
    );
  });

  it("restores image guidance with a draft and clears it on removal", async () => {
    const { mount, stage } = fixture();
    const initial = mount({ restoreKey: "restored" });
    await attach(new File(["text"], "file.txt", { type: "text/plain" }));
    await screen.findByText("Atlas");
    expect(screen.queryByText(/text-only model/)).toBeNull();
    await attach();
    await screen.findByText(/text-only model/);
    initial.unmount();
    mount({ restoreKey: "restored" });
    expect(await screen.findByText(/text-only model/)).toBeVisible();
    fireEvent.click(screen.getByLabelText("Remove icon.png"));
    expect(screen.queryByText(/text-only model/)).toBeNull();
    expect(stage).toHaveBeenCalledTimes(2);
  });

  it.each(["general", "anotherme"] as const)(
    "discloses linked Agent changes for %s",
    async (type) => {
      const { mount, agent } = fixture();
      agent.agent_type = type;
      mount();
      await attach();
      fireEvent.click(await screen.findByRole("button", { name: switchName }));
      await screen.findByText(/across all Rooms and may reset/);
      const disclosure = screen.queryByText(/idle linked Agents/i);
      if (type === "anotherme") expect(disclosure).toBeVisible();
      else expect(disclosure).toBeNull();
    },
  );

  it.each(["localmodels/demo", "localmodels-llm/demo"])(
    "confirms and saves a qualified %s switch",
    async (selector) => {
      const { mount, catalog, library, patch } = fixture();
      catalog[2]!.id = selector;
      library.models = [
        vision({ pi_model: selector, state: "idle", pool: "gpu:1" }),
      ];
      mount();
      await attach();
      fireEvent.click(await screen.findByRole("button", { name: switchName }));
      fireEvent.click(
        await screen.findByRole("button", { name: "Save Runtime" }),
      );
      await waitFor(() =>
        expect(patch).toHaveBeenCalledWith(
          expect.objectContaining({
            body: expect.objectContaining({
              runtime: expect.objectContaining({ model: selector }),
            }),
          }),
        ),
      );
    },
  );

  it("refreshes an old snapshot without offering a stale switch or delaying Send", async () => {
    const { library, refresh, mount, send } = fixture();
    library.observed_at = "2020-01-01T00:00:00Z";
    mount();
    await attach();
    const action = await screen.findByRole("button", { name: "Send as file" });
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: switchName })).toBeNull();
    expect(screen.getByText(/out of date/)).toBeVisible();
    fireEvent.click(action);
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([-120_000, 120_000])(
    "accepts a new Computer observation despite %i ms of clock skew",
    async (skew) => {
      const { mount, library, refresh, patch, computer } = fixture();
      const baseline = Date.now() + skew;
      library.observed_at = new Date(baseline).toISOString();
      refresh.mockImplementation(() => {
        library.observed_at = new Date(baseline + 1000).toISOString();
        return { computer_id: computer.computer_id, action: "refresh" };
      });
      mount();
      await attach();
      fireEvent.click(await screen.findByRole("button", { name: switchName }));
      fireEvent.click(
        await screen.findByRole("button", { name: "Save Runtime" }),
      );
      await waitFor(() => expect(patch).toHaveBeenCalledOnce());
      expect(refresh).toHaveBeenCalledOnce();
    },
  );

  it("recovers when an initial +2h future-skewed clock is corrected back to normal time", async () => {
    const { mount, queryClient, library, refresh, patch, computer } = fixture();
    const now = Date.now();
    library.observed_at = new Date(now + 2 * 60 * 60 * 1000).toISOString();
    refresh.mockImplementation(() => {
      library.observed_at = new Date(Date.now()).toISOString();
      return { computer_id: computer.computer_id, action: "refresh" };
    });
    mount();
    await attach();
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    const switchButton = await screen.findByRole("button", {
      name: switchName,
    });
    library.observed_at = new Date(Date.now() + 2_000).toISOString();
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    fireEvent.click(switchButton);
    fireEvent.click(
      await screen.findByRole("button", { name: "Save Runtime" }),
    );
    await waitFor(() => expect(patch).toHaveBeenCalledOnce());
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("rejects a genuine rollback against a normal confirmed snapshot even after recovering from future skew", () => {
    const { agent, computer, library } = fixture();
    const now = Date.now();
    const future = now + 2 * 60 * 60 * 1000;
    library.observed_at = new Date(future).toISOString();
    const skewed = installedVisionModels(agent, computer, library);
    expect(skewed.reason).toBe("stale");

    // An ancient stale snapshot must still be rejected after future skew.
    library.observed_at = "2020-01-01T00:00:00Z";
    const ancient = installedVisionModels(agent, computer, library, {
      observedAt: future,
    });
    expect(ancient.reason).toBe("stale");
    expect(ancient.choices).toEqual([]);

    // Confirming while still future-skewed and then correcting back to normal
    // wall time must rebase and accept subsequent normal snapshots.
    library.observed_at = new Date(future + 1_000).toISOString();
    const confirmedFuture = installedVisionModels(agent, computer, library, {
      observedAt: future,
    });
    expect(confirmedFuture.observation?.confirmedAt).toBeDefined();

    library.observed_at = new Date(now).toISOString();
    const recovered = installedVisionModels(
      agent,
      computer,
      library,
      confirmedFuture.observation,
    );
    expect(recovered.choices.map((choice) => choice.id)).toEqual([iris]);
    expect(recovered.observation?.confirmedAt).toBeDefined();

    library.observed_at = new Date(now + 2_000).toISOString();
    const advanced = installedVisionModels(
      agent,
      computer,
      library,
      recovered.observation,
    );
    expect(advanced.choices.map((choice) => choice.id)).toEqual([iris]);

    library.observed_at = new Date(now + 1_000).toISOString();
    const rollback = installedVisionModels(
      agent,
      computer,
      library,
      advanced.observation,
    );
    expect(rollback.reason).toBe("stale");
    expect(rollback.choices).toEqual([]);
  });

  it.each([true, false])(
    "keeps an open dialog stable and rechecks on Save (snapshot advanced: %s)",
    async (advanced) => {
      const { mount, queryClient, library, refresh, patch, computer } =
        fixture();
      mount();
      await attach();
      fireEvent.click(await screen.findByRole("button", { name: switchName }));
      const save = await screen.findByRole("button", { name: "Save Runtime" });
      const now = Date.now() + 60_000;
      const wall = vi.spyOn(Date, "now").mockReturnValue(now);
      const timer = vi
        .spyOn(performance, "now")
        .mockReturnValue(performance.now() + 60_000);
      try {
        await act(async () => {
          await queryClient.invalidateQueries();
        });
        expect(save).toBeEnabled();
        expect(refresh).not.toHaveBeenCalled();
        if (advanced) {
          refresh.mockImplementation(() => {
            library.observed_at = new Date(now).toISOString();
            return { computer_id: computer.computer_id, action: "refresh" };
          });
        }
        fireEvent.click(save);
        if (advanced) await waitFor(() => expect(patch).toHaveBeenCalledOnce());
        else {
          expect(await screen.findByText(/out of date/)).toBeVisible();
          expect(patch).not.toHaveBeenCalled();
          library.observed_at = new Date(now).toISOString();
          await act(async () => {
            await queryClient.invalidateQueries();
          });
          await waitFor(() =>
            expect(screen.queryByText(/out of date/)).toBeNull(),
          );
          fireEvent.click(save);
          await waitFor(() => expect(patch).toHaveBeenCalledOnce());
        }
        expect(refresh).toHaveBeenCalledOnce();
      } finally {
        timer.mockRestore();
        wall.mockRestore();
      }
    },
  );

  it.each(["stale", "regressed"] as const)(
    "refuses a %s observation at Save and requests a new snapshot",
    async (kind) => {
      const { library, refresh, mount, patch } = fixture();
      mount();
      await attach();
      fireEvent.click(await screen.findByRole("button", { name: switchName }));
      const save = await screen.findByRole("button", { name: "Save Runtime" });
      library.observed_at =
        kind === "stale"
          ? "2020-01-01T00:00:00Z"
          : new Date(Date.parse(library.observed_at!) - 1000).toISOString();
      fireEvent.click(save);
      await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
      expect(screen.getByRole("dialog")).toHaveTextContent(/out of date/);
      expect(patch).not.toHaveBeenCalled();
    },
  );

  it("offers only eligible models and prefers the loaded one", async () => {
    const { mount, library, patch } = fixture();
    library.models.unshift(
      vision({
        id: "lens",
        name: "Lens",
        state: "idle",
        pool: "gpu:1",
        pi_model: second,
      }),
    );
    mount();
    await attach();
    fireEvent.click(
      await screen.findByRole("button", { name: "Choose image-capable model" }),
    );
    const picker = await screen.findByRole("combobox", { name: "Agent model" });
    expect(picker).toHaveTextContent("Iris Vision");
    fireEvent.click(picker);
    expect(await screen.findAllByRole("option")).toHaveLength(2);
    fireEvent.click(screen.getByRole("option", { name: /Lens/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save Runtime" }));
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        expect.objectContaining({
          body: expect.objectContaining({
            runtime: expect.objectContaining({ model: second }),
          }),
        }),
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText(/unverified|text-only model/)).toBeNull();
    expect(screen.queryByRole("button", { name: switchName })).toBeNull();
  });

  it.each(["busy", "offline", "memory"] as const)(
    "gives guidance without switching when %s",
    async (condition) => {
      const { mount, computer, library } = fixture();
      if (condition === "offline") computer.status = "offline";
      if (condition === "memory")
        library.models = [vision({ state: "idle", pool: "gpu:0" })];
      mount({ busy: condition === "busy" });
      await attach();
      expect(
        await screen.findByText(
          {
            busy: /Wait for Codex/,
            offline: /Computer is offline/,
            memory: /enough free memory/,
          }[condition],
        ),
      ).toBeVisible();
      expect(screen.queryByRole("button", { name: switchName })).toBeNull();
    },
  );

  it.each(["model", "revision", "grant", "busy", "effort"] as const)(
    "checks fresh %s before PATCH",
    async (change) => {
      const { mount, library, patch, agent, computer, catalog } = fixture();
      mount();
      await attach();
      fireEvent.click(await screen.findByRole("button", { name: switchName }));
      const save = await screen.findByRole("button", { name: "Save Runtime" });
      if (change === "model") library.models = [];
      if (change === "revision") agent.configuration_revision++;
      if (change === "grant") computer.workspace_grants = [];
      if (change === "busy") agent.availability.active_task_count = 1;
      if (change === "effort") catalog[2]!.allowed_reasoning_effort = ["high"];
      fireEvent.click(save);
      expect(
        await screen.findByText(/no longer available for this change/),
      ).toBeVisible();
      expect(patch).not.toHaveBeenCalled();
    },
  );
});

describe("installed vision models", () => {
  it.each([
    ["localmodels-lib-no-separator", false],
    ["localmodels-lib-iris/", false],
    ["localmodels-library/", false],
    ["localmodels/demo", true],
    ["localmodels-llm/demo", true],
    ["localmodels-library/demo", true],
    ["localmodels-lib-iris/iris", true],
    ["localmodels/localmodels-agent", false],
    ["localmodels/localmodels-byok", false],
    ["localmodels-byok/other", false],
    ["pi-default", false],
  ] as const)(
    "checks the qualified library selector %s against Pi admission",
    (id, accepted) => {
      const { agent, computer, catalog, library } = fixture();
      catalog[2]!.id = id;
      library.models = [vision({ state: "idle", pool: "gpu:1", pi_model: id })];
      const { choices } = installedVisionModels(agent, computer, library);
      expect(choices.map((choice) => choice.id)).toEqual(accepted ? [id] : []);
    },
  );

  it("retains confirmed idle support while the same image stays in the draft", () => {
    const { agent, computer, library } = fixture();
    agent.runtime.model = second;
    library.models = [
      vision({ state: "idle", pool: "gpu:1", pi_model: second }),
    ];
    const initial = installedVisionModels(agent, computer, library);
    expect(initial.currentIdle).toBe(true);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    try {
      expect(
        installedVisionModels(agent, computer, library, initial.observation)
          .currentIdle,
      ).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps idle vision unverified with a stale inventory", () => {
    const { agent, computer, library } = fixture();
    agent.runtime.model = second;
    library.models = [
      vision({ state: "idle", pool: "gpu:1", pi_model: second }),
    ];
    library.observed_at = "2020-01-01T00:00:00Z";
    expect(
      installedVisionModels(agent, computer, library).currentIdle,
    ).toBeFalsy();
  });

  it("normalizes legacy selectors and excludes ambiguous, contradictory, missing, and selected rows", () => {
    const { agent, computer, catalog, library } = fixture();
    const choices = () =>
      installedVisionModels(agent, computer, library).choices;
    library.models = [vision({ pi_model: "localmodels-library/" + iris })];
    expect(choices().map((choice) => choice.id)).toEqual([iris]);
    agent.runtime.model = iris;
    expect(imageCapability(agent.runtime, computer)).toBeUndefined();
    expect(choices()).toEqual([]);
    agent.runtime.model = "pi-default";
    expect(imageCapability(agent.runtime, computer)?.textOnly).toBe(false);
    expect(choices()).toEqual([]);
    catalog[0]!.is_default = true;
    expect(imageCapability(agent.runtime, computer)?.textOnly).toBe(true);
    catalog[2]!.supports_vision = false;
    expect(choices()).toEqual([]);
    catalog.pop();
    expect(choices()).toEqual([]);
  });
  it.each(["absent", "downloading", "failed", "loading"] as const)(
    "excludes %s even with stale catalog evidence",
    (state) => {
      const { agent, computer, library } = fixture();
      library.models = [vision({ state })];
      expect(installedVisionModels(agent, computer, library).choices).toEqual(
        [],
      );
    },
  );
  it("rejects a model with missing files, a pending probe, or insufficient hybrid memory", () => {
    const { agent, computer, library } = fixture();
    for (const fields of [
      { state: "idle" as const, pool: "gpu:1", fits_now: false },
      { concurrency_probing: true },
      {
        storage: {
          dir: "weights",
          primary_path: "model",
          disk_bytes: 0,
          dedicated_dir: true,
          files_present: false,
          files: [],
        },
      },
    ]) {
      library.models = [vision(fields)];
      expect(installedVisionModels(agent, computer, library).choices).toEqual(
        [],
      );
    }
    library.models = [
      {
        ...vision(),
        used_by: [{ agent_id: agent.agent_management_id, name: "Codex" }],
      },
    ];
    expect(installedVisionModels(agent, computer, library).choices).toEqual([]);
  });

  it("rejects incompatible, missing, and unavailable inventory", () => {
    const { agent, computer, library } = fixture();
    const choices = () =>
      installedVisionModels(agent, computer, library).choices;
    library.viewer_is_owner = false;
    expect(choices()).toEqual([]);
    library.viewer_is_owner = true;
    library.available = false;
    expect(choices()).toEqual([]);
    library.available = true;
    computer.upgrade_required = true;
    expect(choices()).toEqual([]);
    computer.upgrade_required = false;
    library.models = [vision({ pi_model: undefined }), vision({ fit: "none" })];
    expect(choices()).toEqual([]);
    delete library.observed_at;
    library.models = [vision()];
    expect(choices()).toEqual([]);
  });
});
