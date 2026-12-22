import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { SegmentedTabs } from "@/components/ui/segmented-tabs";
import { Hint } from "@/features/local-computer/computer-hint";
import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import {
  tenantAgentAvailabilityQueryKey,
  tenantAgentsQueryKey,
} from "@/features/rooms/room-queries";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import {
  modelSourceFailureCopy,
  modelSourceModeLabels,
  modelSourceRuntimeLabels,
} from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";
import {
  invalidateOfflineComputer,
  tenantLocalModelsQueryKey,
} from "./local-models-queries";
import { joinList } from "./local-models-rules";
import {
  type ModelSourceMode,
  type ModelSourceStatus,
  type ModelSourceSwitchRequest,
  type ModelSourceView,
  modelSourceQueryKey,
  switchModelSource,
} from "./model-source-queries";

// Subscription is not offered: switching to it moves every Agent on the
// Computer to one Runtime without checking that Runtime is signed in, and
// unloads local models.
const modes: readonly ModelSourceMode[] = ["local", "byok"];

/** What the page says the Computer's Agents run on now. */
export function activeSourceLabel(status: ModelSourceStatus, t: Translate) {
  const runtime = modelSourceRuntimeLabels[status.runtime];
  if (status.mode === "byok")
    return t(m.sourceByok, { model: status.byok.model_id ?? runtime });
  if (status.mode === "subscription")
    return t(m.sourceSubscription, { runtime });
  return t(m.modeLocal);
}

export interface ModelSourceSwitchOptions {
  capabilityOnly?: boolean;
  expectedConfigRevision?: string;
  supportsCapabilityOnly?: boolean;
}

export interface ModelSourceSwitcher {
  clearFeedback: () => void;
  failure: string | undefined;
  pending: ModelSourceSwitchRequest | undefined;
  request: (
    body: ModelSourceSwitchRequest,
    options?: ModelSourceSwitchOptions,
  ) => void;
  saveRevision: number;
}

/**
 * Switching may take minutes while the Computer installs a Runtime or starts
 * its gateway. When Agents are working, the owner chooses whether to end
 * their tasks; nothing changes until they do. Work that starts during the
 * switch is asked about once the Computer has switched.
 */
export function useModelSourceSwitch({
  computerId,
  computerName,
  tenantId,
}: {
  computerId: string;
  computerName: string;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<{
    agents: string[];
    body: ModelSourceSwitchRequest;
    supportsCapabilityOnly?: boolean;
  } | null>(null);
  // The answer to the last switch, kept so its notice follows the language.
  const [switched, setSwitched] = useState<{
    capabilityOnly: boolean;
    view: ModelSourceView;
  } | null>(null);
  const [saveRevision, setSaveRevision] = useState(0);
  const mutation = useMutation({
    mutationFn: ({
      body,
      capabilityOnly,
      expectedConfigRevision,
      supportsCapabilityOnly,
    }: {
      body: ModelSourceSwitchRequest;
      capabilityOnly?: boolean;
      expectedConfigRevision?: string;
      supportsCapabilityOnly?: boolean;
    }) => {
      const requestBody: ModelSourceSwitchRequest =
        body.mode === "byok" && (capabilityOnly || supportsCapabilityOnly)
          ? {
              ...body,
              capability_only: Boolean(capabilityOnly && !body.force_terminate),
              ...(expectedConfigRevision
                ? { expected_config_revision: expectedConfigRevision }
                : {}),
            }
          : body;
      return switchModelSource(client, tenantId, computerId, requestBody);
    },
    onError: (
      error,
      { body, expectedConfigRevision, supportsCapabilityOnly },
    ) => {
      if (
        error instanceof TeamHubError &&
        error.code === "LOCAL_COMPUTER_OFFLINE"
      ) {
        void invalidateOfflineComputer(queryClient, tenantId, computerId);
      } else {
        // A switch can fail after the Computer changed (work started meanwhile,
        // or no answer in time), so show what it serves now.
        void queryClient.invalidateQueries({
          queryKey: modelSourceQueryKey(tenantId, computerId),
        });
      }
      if (
        error instanceof TeamHubError &&
        error.code === "AGENT_HAS_ACTIVE_RUNS"
      ) {
        const retryRevision =
          error.appliedConfigRevision ?? expectedConfigRevision;
        setBusy({
          agents: (error.details ?? []).map((detail) => detail.reason),
          body: retryRevision
            ? { ...body, expected_config_revision: retryRevision }
            : body,
          supportsCapabilityOnly,
        });
      }
    },
    onMutate: () => setSwitched(null),
    onSuccess: (view, variables) => {
      queryClient.setQueryData(modelSourceQueryKey(tenantId, computerId), view);
      setSwitched({
        capabilityOnly: Boolean(variables.capabilityOnly),
        view,
      });
      setSaveRevision((current) => current + 1);
      void Promise.all([
        queryClient.invalidateQueries({
          queryKey: tenantLocalModelsQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: localComputersQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantAgentsQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantAgentAvailabilityQueryKey(tenantId),
        }),
      ]);
    },
  });
  const failureError =
    mutation.error instanceof TeamHubError ? mutation.error : undefined;
  const switcher: ModelSourceSwitcher = {
    clearFeedback: () => {
      setSwitched(null);
      if (mutation.isError) mutation.reset();
    },
    failure:
      mutation.isError && failureError?.code !== "AGENT_HAS_ACTIVE_RUNS"
        ? modelSourceFailureCopy(failureError, t)
        : undefined,
    pending: mutation.isPending ? mutation.variables?.body : undefined,
    request: (body, options) =>
      mutation.mutate({
        body,
        capabilityOnly: options?.capabilityOnly,
        expectedConfigRevision: options?.expectedConfigRevision,
        supportsCapabilityOnly: options?.supportsCapabilityOnly,
      }),
    saveRevision,
  };
  const feedback = (
    <>
      {switched ? (
        <div className="mt-4">
          <FormFeedback tone="success">
            {switchedNotice(switched.view, t, switched.capabilityOnly)}
          </FormFeedback>
        </div>
      ) : null}
      {busy ? (
        <TerminateTasksDialog
          agents={busy.agents}
          computerName={computerName}
          onClose={() => setBusy(null)}
          onConfirm={() => {
            mutation.mutate({
              body: { ...busy.body, force_terminate: true },
              expectedConfigRevision: busy.body.expected_config_revision,
              supportsCapabilityOnly: busy.supportsCapabilityOnly,
            });
            setBusy(null);
          }}
          piScoped={isPiScopedSwitch(
            busy.body.mode,
            queryClient.getQueryData<ModelSourceView>(
              modelSourceQueryKey(tenantId, computerId),
            )?.status?.direct_pi,
          )}
        />
      ) : null}
    </>
  );
  return { feedback, switcher };
}

function isPiScopedSwitch(
  mode: ModelSourceMode,
  directPi: boolean | undefined,
) {
  return directPi === true && (mode === "byok" || mode === "local");
}

function switchedNotice(
  view: ModelSourceView,
  t: Translate,
  capabilityOnly = false,
) {
  if (!view.status) return t(m.switched);
  const updated = view.updated_agent_count ?? 0;
  const ended = view.terminated_run_count ?? 0;
  if (capabilityOnly && updated === 0 && ended === 0) {
    return t(m.byokVisionSaved);
  }
  const piScoped = isPiScopedSwitch(view.status.mode, view.status.direct_pi);
  const parts = [
    t(piScoped ? m.agentsNowUse : m.agentsNowUseAll, {
      source: activeSourceLabel(view.status, t),
    }),
  ];
  if (updated) parts.push(t(m.agentsMoved, { count: updated }));
  if (ended) parts.push(t(m.tasksEnded, { count: ended }));
  return parts.reduce((first, second) => t(m.sentences, { first, second }));
}

function TerminateTasksDialog({
  agents,
  computerName,
  onClose,
  onConfirm,
  piScoped,
}: {
  agents: string[];
  computerName: string;
  onClose: () => void;
  onConfirm: () => void;
  piScoped: boolean;
}) {
  const t = useT();
  return (
    <ModalDialog
      footer={
        <>
          <Button onClick={onClose}>{t(commonMessages.cancel)}</Button>
          <Button onClick={onConfirm} tone="danger">
            {t(m.terminateConfirm)}
          </Button>
        </>
      }
      onClose={onClose}
      size="md"
      title={t(m.terminateTitle)}
    >
      <p className="px-5 py-4 text-sm text-muted-foreground">
        {agents.length
          ? t(piScoped ? m.terminateDescription : m.terminateDescriptionAll, {
              computer: computerName,
              count: agents.length,
              names: joinList(agents, t),
            })
          : t(
              piScoped
                ? m.terminateDescriptionSome
                : m.terminateDescriptionSomeAll,
              { computer: computerName },
            )}
      </p>
    </ModalDialog>
  );
}

/** Tab union for Settings → Models. */
export type ModelsPageTab = ModelSourceMode;

/** The offered model sources as a segmented control. */
export function ModelSourceTabs({
  active,
  onChange,
  value,
}: {
  /** The source Agents on this Computer use now, marked on its tab. */
  active?: ModelSourceMode;
  onChange: (mode: ModelsPageTab) => void;
  value: ModelsPageTab;
}) {
  const t = useT();

  return (
    <SegmentedTabs
      items={modes.map((mode) => {
        return {
          id: mode,
          label: t(modelSourceModeLabels[mode]),
          wrap:
            mode === "byok"
              ? (tab) => (
                  <Hint
                    align="start"
                    placement="top"
                    text={t(m.byokExplanation)}
                  >
                    {tab}
                  </Hint>
                )
              : undefined,
        };
      })}
      label={t(m.modelSource)}
      marked={{ id: active, label: t(m.inUse) }}
      onChange={onChange}
      value={value}
    />
  );
}
