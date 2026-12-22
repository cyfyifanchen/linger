import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";

import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { localModelsQueryOptions } from "@/features/local-models/local-models-queries";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubActorRef,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { agentRuntimeMessages as m } from "../members/agent-runtime.messages";
import { runtimeModelLabel } from "../members/runtime-model-label";
import {
  tenantAgentAvailabilityQueryOptions,
  tenantAgentsQueryOptions,
} from "../room-queries";
import {
  canEditAgentRuntime,
  useRoomRuntimeUpdate,
} from "./use-room-runtime-update";
import { imageCapability, installedVisionModels } from "./vision-models";

const EditAgentRuntimeDialog = lazy(async () => ({
  default: (await import("../members/edit-agent-runtime-dialog"))
    .EditAgentRuntimeDialog,
}));

export interface ImageGuidanceContext {
  client: TeamHubClient;
  currentActorId?: string;
  tenantId: string;
  roomId: string;
  registrations: ReadonlyMap<string, TeamHubTenantAgent>;
  implicitAgentIds: readonly string[];
  busyAgentIds: readonly string[];
}

interface Props extends ImageGuidanceContext {
  mentions: readonly TeamHubActorRef[];
  onSend?: () => void;
  sendDisabled: boolean;
}

const actionClass =
  "min-h-7 max-w-full rounded-md px-2 text-left text-xs font-medium hover:bg-foreground/10 focus-visible:outline-2 disabled:opacity-50";

export default function ComposerImageGuidance(props: Props) {
  const {
    client,
    tenantId,
    registrations,
    mentions,
    implicitAgentIds,
    onSend,
    sendDisabled,
  } = props;
  const t = useT();
  const ids = new Set(implicitAgentIds);
  for (const actor of mentions) {
    if (actor.kind === "agent") ids.add(actor.id);
  }
  const recipients = Array.from(ids, (id) => registrations.get(id)).filter(
    (item): item is TeamHubTenantAgent =>
      item?.runtime.placement?.type === "local",
  );
  const computers = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: recipients.length > 0,
    refetchOnMount: "always",
    refetchInterval: 5000,
  });
  const affected = recipients.flatMap((registration) => {
    const { runtime } = registration;
    const computer = computers.isError
      ? undefined
      : computers.data?.items.find(
          (item) => item.computer_id === runtime.placement?.computer_id,
        );
    const capability = imageCapability(runtime, computer);
    if (!capability) return [];
    return [{ registration, computer, capability }];
  });
  const computerIds = [
    ...new Set(
      affected.flatMap(({ computer, registration, capability }) => {
        const editable = canEditAgentRuntime({
          currentActorId: props.currentActorId,
          registration,
        });
        return computer?.status === "online" &&
          !computer.upgrade_required &&
          (editable || !capability.textOnly)
          ? [computer.computer_id]
          : [];
      }),
    ),
  ];
  const inventories = useQueries({
    queries: computerIds.map((id) => ({
      ...localModelsQueryOptions(client, tenantId, id),
      refetchInterval: 5000,
    })),
  });
  if (computers.isPending) return null;
  const notices = affected.flatMap((entry) => {
    const { registration, computer } = entry;
    const models = computer
      ? inventories[computerIds.indexOf(computer.computer_id)]
      : undefined;
    const inventory = installedVisionModels(
      registration,
      computer,
      models?.isFetchedAfterMount && !models.isError ? models.data : undefined,
    );
    return inventory.currentIdle ? [] : [{ ...entry, inventory }];
  });
  if (!notices.length) return null;
  const rows = notices.map(({ registration, inventory, capability }, index) => {
    const { actor, runtime } = registration;
    const model = runtimeModelLabel(
      capability.model ?? { id: runtime.model, label: runtime.model },
      t,
    );
    return (
      <div role="group" aria-label={actor.display_name} key={actor.id}>
        <p>
          {t(capability.textOnly ? m.imageTextOnly : m.imageUnknown, {
            agent: actor.display_name,
            model,
          })}
        </p>
        <div className="mt-1 flex flex-wrap items-center gap-x-1 text-xs">
          <VisionSwitch
            {...props}
            registration={registration}
            inventory={inventory}
          />
          {onSend && index === notices.length - 1 ? (
            <button
              className={actionClass}
              type="button"
              data-voice-risk="never"
              onClick={onSend}
              disabled={sendDisabled}
            >
              {t(m.sendFile)}
            </button>
          ) : null}
        </div>
      </div>
    );
  });
  return (
    <div
      role="status"
      aria-live="polite"
      className="mx-1 mb-1 max-h-48 space-y-2 overflow-auto rounded-lg bg-muted px-3 py-2 text-[13px] leading-5 text-foreground [overflow-wrap:anywhere]"
    >
      {rows}
    </div>
  );
}

interface SwitchProps extends ImageGuidanceContext {
  registration: TeamHubTenantAgent;
  inventory: ReturnType<typeof installedVisionModels>;
}

function VisionSwitch(props: SwitchProps) {
  const {
    client,
    tenantId,
    registration,
    inventory: { choices, reason },
    busyAgentIds,
    currentActorId,
  } = props;
  const t = useT();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<{
    registration: TeamHubTenantAgent;
    model: string;
  }>();
  const { actor, runtime } = registration;
  const busy = busyAgentIds.includes(actor.id);
  const editable = canEditAgentRuntime(props);
  const inventory = localModelsQueryOptions(
    client,
    tenantId,
    runtime.placement?.computer_id ?? "",
  );
  const close = () => setEditing(undefined);
  const update = useRoomRuntimeUpdate(
    { ...props, registration: editing?.registration ?? registration },
    close,
    async (input) => {
      const [agents, availability, computers, view] = await Promise.all([
        queryClient.fetchQuery({
          ...tenantAgentsQueryOptions(client, tenantId),
          staleTime: 0,
        }),
        queryClient.fetchQuery({
          ...tenantAgentAvailabilityQueryOptions(client, tenantId),
          staleTime: 0,
        }),
        queryClient.fetchQuery({
          ...localComputersQueryOptions(client, tenantId),
          staleTime: 0,
        }),
        queryClient.fetchQuery({ ...inventory, staleTime: 0 }),
      ]);
      const agent = agents.items.find((item) => item.actor.id === actor.id);
      const status = availability.items.find(
        (item) => item.actor_id === actor.id,
      );
      const placement = input.runtime.placement;
      const latest = computers.items.find(
        (item) => item.computer_id === placement?.computer_id,
      );
      if (
        !agent ||
        !canEditAgentRuntime({ currentActorId, registration: agent }) ||
        agent.configuration_revision !==
          editing?.registration.configuration_revision ||
        status?.availability.status !== "online" ||
        status.availability.active_task_count !== 0 ||
        placement?.runtime_type !== "pi" ||
        placement.workspace_grant_id !==
          agent.runtime.placement?.workspace_grant_id
      )
        throw new Error(t(m.visionChanged));
      const target = installedVisionModels(agent, latest, view).choices.find(
        (choice) => choice.id === input.runtime.model,
      );
      const effort = input.runtime.reasoning_effort;
      if (
        !target ||
        (effort ? !target.allowed.includes(effort) : target.allowed.length > 0)
      )
        throw new Error(t(m.visionChanged));
    },
  );

  const revisionChanged =
    editing &&
    registration.configuration_revision !==
      editing.registration.configuration_revision;
  const first = choices[0];
  const agent = actor.display_name;
  if (!editable) return <span>{t(m.askCreator, { agent })}</span>;
  const hint = {
    offline: m.visionOffline,
    loading: m.visionLoading,
    memory: m.visionMemory,
    failed: m.visionFailed,
    unavailable: undefined,
  }[reason];
  return (
    <>
      {busy ? (
        <span>{t(m.waitToSwitch, { agent })}</span>
      ) : first ? (
        <button
          className={actionClass + " bg-background shadow-sm"}
          type="button"
          aria-haspopup="dialog"
          onClick={() => {
            update.reset();
            setEditing({ registration, model: first.id });
          }}
        >
          {choices.length === 1
            ? t(m.switchVision, { model: first.name })
            : t(m.chooseVision)}
        </button>
      ) : (
        <span>
          {hint ? t(hint) + " " : ""}
          {t(m.describeImage)}
        </span>
      )}
      {editing ? (
        <Suspense fallback={null}>
          <EditAgentRuntimeDialog
            field="model"
            vision={{
              initialModel: editing.model,
              modelIds: new Set(
                revisionChanged ? [] : choices.map((choice) => choice.id),
              ),
            }}
            client={client}
            registration={editing.registration}
            tenantId={tenantId}
            busy={busy}
            isPending={update.isPending}
            error={
              update.isError || revisionChanged ? t(m.visionChanged) : undefined
            }
            onClose={() => {
              if (!update.isPending) close();
            }}
            onSave={(input) => update.mutate(input)}
          />
        </Suspense>
      ) : null}
    </>
  );
}
