import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { localModelsQueryOptions } from "@/features/local-models/local-models-queries";
import { useT } from "@/i18n/use-translation";
import { agentRuntimeMessages } from "../members/agent-runtime.messages";
import {
  reasoningEffortLabel,
  useResolvedAgentModelDisplay,
} from "../members/use-agent-model-selection";
import {
  canEditAgentRuntime,
  useRoomRuntimeUpdate,
  type RoomRuntimeContext,
} from "./use-room-runtime-update";
import "./direct-agent-model-switch.css";

const loadEditAgentRuntimeDialog = () =>
  import("../members/edit-agent-runtime-dialog");

const EditAgentRuntimeDialog = lazy(async () => ({
  default: (await loadEditAgentRuntimeDialog()).EditAgentRuntimeDialog,
}));

interface Props extends RoomRuntimeContext {
  busy?: boolean;
}

export function DirectAgentModelSwitch(props: Props) {
  if (!canEditAgentRuntime(props)) return null;
  return <RuntimeSettingsEntry {...props} />;
}

function RuntimeSettingsEntry({
  client,
  registration,
  roomId,
  tenantId,
  busy,
}: Props) {
  const t = useT();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const effort = registration.runtime.reasoning_effort;
  const { engineBadge, label, tooltip, supportsVision } =
    useResolvedAgentModelDisplay(client, tenantId, registration.runtime);
  const effortLabel = effort ? reasoningEffortLabel(effort, t) : undefined;
  const textOnly =
    supportsVision === false ? t(agentRuntimeMessages.textOnly) : undefined;
  const visibleSummary = [label, engineBadge?.label, textOnly]
    .filter(Boolean)
    .join(" · ");
  const thinkingSuffix = effortLabel
    ? t(agentRuntimeMessages.thinkingTooltip, { effort: effortLabel })
    : undefined;
  const triggerTooltip =
    thinkingSuffix && (tooltip || visibleSummary)
      ? `${tooltip ?? visibleSummary} · ${thinkingSuffix}`
      : tooltip;
  const triggerAriaLabel =
    thinkingSuffix && visibleSummary
      ? `${visibleSummary} · ${thinkingSuffix}`
      : undefined;

  function preloadDialog() {
    void loadEditAgentRuntimeDialog().catch(() => {});
    void queryClient.prefetchQuery({
      ...localComputersQueryOptions(client, tenantId),
      staleTime: 30_000,
    });
    const placement = registration.runtime.placement;
    const modelId = registration.runtime.model;
    const isLocalLibraryPi =
      placement?.type === "local" &&
      placement.runtime_type === "pi" &&
      Boolean(placement.computer_id) &&
      (modelId.startsWith("localmodels-lib-") ||
        modelId.startsWith("localmodels-library/") ||
        modelId === "pi-default" ||
        modelId === "localmodels/localmodels-agent");
    if (isLocalLibraryPi && placement.computer_id) {
      void queryClient.prefetchQuery({
        ...localModelsQueryOptions(client, tenantId, placement.computer_id),
        staleTime: 30_000,
      });
    }
  }

  const update = useRoomRuntimeUpdate(
    { client, registration, roomId, tenantId },
    () => setOpen(false),
  );
  return (
    <div className="agent-model-switch">
      <button
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={triggerAriaLabel}
        className="agent-model-switch-trigger"
        onClick={() => {
          update.reset();
          setOpen(true);
        }}
        onFocus={preloadDialog}
        onPointerEnter={preloadDialog}
        title={triggerTooltip}
        type="button"
      >
        <span className="agent-model-switch-trigger-label">{label}</span>
        {/* A long model label shortens with an ellipsis while engine badge and chevron stay pinned. */}
        {engineBadge ? (
          <>
            {" "}
            <span
              className="agent-model-switch-trigger-engine"
              data-engine={engineBadge.engine}
              title={triggerTooltip ? undefined : engineBadge.title}
            >
              · {engineBadge.label}
            </span>
          </>
        ) : null}
        {textOnly ? (
          <span className="agent-model-switch-trigger-engine">
            · {textOnly}
          </span>
        ) : null}
        <Icon
          aria-hidden="true"
          className="agent-model-switch-trigger-chevron"
          icon={ArrowDown01Icon}
          size={13}
        />
      </button>
      {open ? (
        <Suspense fallback={null}>
          <EditAgentRuntimeDialog
            client={client}
            registration={registration}
            tenantId={tenantId}
            busy={busy}
            isPending={update.isPending}
            error={update.error?.message}
            onClose={() => {
              if (!update.isPending) setOpen(false);
            }}
            onSave={(input) => update.mutate(input)}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
