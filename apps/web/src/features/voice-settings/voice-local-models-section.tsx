import {
  Delete02Icon,
  Download01Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { localModelsMessages } from "@/features/local-models/local-models.messages";
import { SaveDiagnosticsButton } from "@/features/settings/save-diagnostics-button";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalSpeechActionRequest,
  TeamHubLocalSpeechModel,
  TeamHubLocalSpeechView,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";

import {
  requestedVoiceModelSnapshot,
  type RequestedVoiceModelSnapshot,
  useVoiceModelActionState,
  voiceModelRowKey,
} from "./use-voice-model-action-state";
import {
  ModelChoiceRow,
  ModelDownloadingDetail,
  ModelDownloadProgress,
  voiceModelCapabilityLabels,
  voiceModelSummary,
} from "./voice-model-choice";
import { VoiceSettingsLink } from "./voice-settings-layout";
import { voiceSettingsMessages as m } from "./voice-settings.messages";
import {
  activateLocalSpeechModel,
  actOnLocalComputerSpeech,
  DEFAULT_VOICE_SETTINGS,
  localSpeechActionMutationKey,
  localSpeechQueryKey,
  localSpeechQueryOptions,
  refreshLocalComputerSpeech,
  refreshVoiceMediaPolicy,
  visibleLocalSpeechModels,
  updateVoiceSettings,
  voiceSettingsQueryKey,
  voiceSettingsQueryOptions,
} from "./voice-settings-queries";
import {
  fallbackReasonCopy,
  formatDownloadLiveAnnouncement,
  formatSpeechDownloadPercent,
  formatSpeechSize,
  resolveSelectedSpeechModel,
  speechActionErrorCopy,
  speechUnavailableMessage,
  useSteadyModelDownload,
} from "./voice-speech-copy";

export interface VoiceLocalModelsSectionProps {
  computerId?: string;
  computerName?: string;
  computerOffline?: boolean;
  /** Local is the voice source in use; only then is a model marked in use. */
  localInUse: boolean;
  onSwitchToCloud?: () => void;
  tenantId: string;
}

interface LocalSpeechActionVariables {
  clearSelectedModelOnSuccess?: boolean;
  computerId: string;
  request: TeamHubLocalSpeechActionRequest;
}

interface LocalSpeechActionContext {
  requestedFrom: RequestedVoiceModelSnapshot;
  seq?: number;
}

interface UseLocalSpeechModelVariables {
  computerId: string;
  model: TeamHubLocalSpeechModel;
}

interface UseLocalSpeechModelContext {
  seq: number;
}

interface ScopedSpeechModelTarget {
  computerId: string;
  model: TeamHubLocalSpeechModel;
}

/**
 * Local speech-to-text model library mounted in Settings → Voice.
 * Reads and mutates the shared TanStack Query cache so download progress,
 * active model, and GPU/CPU runtime state stay synced with quick setup.
 */
export function VoiceLocalModelsSection({
  computerId,
  computerName,
  computerOffline = false,
  localInUse,
  onSwitchToCloud,
  tenantId,
}: VoiceLocalModelsSectionProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const [actionErrorByComputer, setActionErrorByComputer] = useState<
    Record<string, string>
  >({});
  const [deleteTarget, setDeleteTarget] =
    useState<ScopedSpeechModelTarget | null>(null);
  const [dialogComputerId, setDialogComputerId] = useState(computerId);
  if (dialogComputerId !== computerId) {
    setDialogComputerId(computerId);
    if (deleteTarget !== null) setDeleteTarget(null);
  }
  const [refreshingByComputer, setRefreshingByComputer] = useState<
    Record<string, number>
  >({});

  const actionError = computerId
    ? (actionErrorByComputer[computerId] ?? null)
    : null;
  const activeDeleteTarget =
    deleteTarget && deleteTarget.computerId === computerId
      ? deleteTarget
      : null;

  function setComputerActionError(targetComputerId: string, message: string) {
    if (!targetComputerId) return;
    setActionErrorByComputer((current) =>
      current[targetComputerId] === message
        ? current
        : { ...current, [targetComputerId]: message },
    );
  }

  function clearComputerActionError(targetComputerId: string) {
    if (!targetComputerId) return;
    setActionErrorByComputer((current) => {
      if (!(targetComputerId in current)) return current;
      const { [targetComputerId]: _cleared, ...rest } = current;
      return rest;
    });
  }

  const actionState = useVoiceModelActionState<
    TeamHubLocalSpeechActionRequest["action"] | "use",
    TeamHubLocalSpeechActionRequest["action"]
  >({
    computerId,
    getLatestView: (targetComputerId) =>
      queryClient.getQueryData<TeamHubLocalSpeechView>(
        localSpeechQueryKey(tenantId, targetComputerId),
      ),
    onUnconfirmedTimeout: (targetComputerId) => {
      setComputerActionError(
        targetComputerId,
        speechActionErrorCopy("LOCAL_SPEECH_ACTION_UNCONFIRMED", t),
      );
    },
  });

  const settingsQuery = useQuery(voiceSettingsQueryOptions(client, tenantId));
  const settings: TeamHubVoiceSettings =
    settingsQuery.data ?? DEFAULT_VOICE_SETTINGS;

  const speechQuery = useQuery({
    ...localSpeechQueryOptions(client, tenantId, computerId ?? ""),
    enabled: Boolean(computerId),
    refetchInterval: (query) => actionState.pollInterval(query.state.data),
  });

  const view = speechQuery.data;
  const selectedModel = resolveSelectedSpeechModel(
    view?.available ? view.models : [],
    settings.local_model_id,
    view?.config?.model_id,
  );
  const resolvedComputerName =
    computerName ?? view?.computer.display_name ?? "";
  const isOffline =
    computerOffline || (view ? view.computer.status === "offline" : false);
  const canAct = Boolean(computerId && view?.viewer_is_owner && !isOffline);

  const actionMutation = useMutation<
    unknown,
    Error,
    LocalSpeechActionVariables,
    LocalSpeechActionContext
  >({
    mutationFn: async ({ computerId: targetComputerId, request }) => {
      if (!targetComputerId) throw new Error("No computer selected");
      return actOnLocalComputerSpeech(
        client,
        tenantId,
        targetComputerId,
        request,
      );
    },
    mutationKey: localSpeechActionMutationKey(tenantId, computerId ?? ""),
    onError: (error, { computerId: targetComputerId, request }, context) => {
      if (
        request.model_id &&
        !actionState.isLatestSeq(
          targetComputerId,
          request.model_id,
          context?.seq,
        )
      ) {
        return;
      }
      const code = error instanceof TeamHubError ? error.code : undefined;
      if (
        code === "LOCAL_SPEECH_ACTION_UNCONFIRMED" &&
        request.model_id &&
        context &&
        (request.action === "download" || request.action === "load")
      ) {
        // A slow kit start misses the answer deadline but keeps running, so
        // the row waits for the Computer's snapshot like an accepted action.
        actionState.recordAccepted({
          action: request.action,
          computerId: targetComputerId,
          modelId: request.model_id,
          requestedFrom: context.requestedFrom,
          seq: context.seq,
          unconfirmed: true,
        });
        return;
      }
      setComputerActionError(targetComputerId, speechActionErrorCopy(code, t));
    },
    onMutate: ({ computerId: targetComputerId, request }) => {
      clearComputerActionError(targetComputerId);
      const seq = request.model_id
        ? actionState.beginAction(
            targetComputerId,
            request.model_id,
            request.action,
          )
        : undefined;
      const targetView = queryClient.getQueryData<TeamHubLocalSpeechView>(
        localSpeechQueryKey(tenantId, targetComputerId),
      );
      return {
        requestedFrom: requestedVoiceModelSnapshot(
          targetView ?? (targetComputerId === computerId ? view : undefined),
          request.model_id,
        ),
        seq,
      };
    },
    onSuccess: (
      _accepted,
      { clearSelectedModelOnSuccess, computerId: targetComputerId, request },
      context,
    ) => {
      if (request.model_id) {
        actionState.recordAccepted({
          action: request.action,
          computerId: targetComputerId,
          modelId: request.model_id,
          requestedFrom: context.requestedFrom,
          seq: context.seq,
        });
      }
      if (clearSelectedModelOnSuccess) {
        const latestSettings =
          queryClient.getQueryData<TeamHubVoiceSettings>(
            voiceSettingsQueryKey(tenantId),
          ) ?? settings;
        const matchesConfiguredComputer =
          !latestSettings.local_computer_id ||
          latestSettings.local_computer_id === targetComputerId;
        const stillTargetsRemovedModel =
          matchesConfiguredComputer &&
          (!latestSettings.local_model_id ||
            latestSettings.local_model_id === request.model_id);
        if (stillTargetsRemovedModel) {
          // The Human's Cloud or Local choice stays; only the removed model
          // stops being the saved one.
          void updateVoiceSettings(client, tenantId, { local_model_id: "" })
            .then((updated) => {
              queryClient.setQueryData(
                voiceSettingsQueryKey(tenantId),
                updated,
              );
              return refreshVoiceMediaPolicy(client, tenantId);
            })
            .catch(() => undefined);
        }
      }
    },
    onSettled: (
      _accepted,
      _error,
      { computerId: targetComputerId, request },
      context,
    ) => {
      if (request.model_id) {
        actionState.clearPending(
          targetComputerId,
          request.model_id,
          context?.seq,
        );
      }
      if (targetComputerId) {
        void queryClient.invalidateQueries({
          queryKey: localSpeechQueryKey(tenantId, targetComputerId),
        });
      }
      void refreshVoiceMediaPolicy(client, tenantId);
    },
  });

  const useModelMutation = useMutation<
    Awaited<ReturnType<typeof activateLocalSpeechModel>>,
    Error,
    UseLocalSpeechModelVariables,
    UseLocalSpeechModelContext
  >({
    mutationFn: async ({ computerId: targetComputerId, model }) => {
      if (!targetComputerId) throw new Error("No computer selected");
      return activateLocalSpeechModel(
        client,
        tenantId,
        targetComputerId,
        model.id,
        queryClient,
      );
    },
    onError: (error, { computerId: targetComputerId, model }, context) => {
      if (!actionState.isLatestSeq(targetComputerId, model.id, context?.seq)) {
        return;
      }
      const code = error instanceof TeamHubError ? error.code : undefined;
      setComputerActionError(
        targetComputerId,
        code ? speechActionErrorCopy(code, t) : t(m.errorSettingsSave),
      );
    },
    onMutate: ({ computerId: targetComputerId, model }) => {
      clearComputerActionError(targetComputerId);
      const seq = actionState.beginAction(targetComputerId, model.id, "use");
      return { seq };
    },
    onSettled: (
      _accepted,
      _error,
      { computerId: targetComputerId, model },
      context,
    ) => {
      actionState.clearPending(targetComputerId, model.id, context?.seq);
      void queryClient.invalidateQueries({
        queryKey: voiceSettingsQueryKey(tenantId),
      });
      if (targetComputerId) {
        void queryClient.invalidateQueries({
          queryKey: localSpeechQueryKey(tenantId, targetComputerId),
        });
      }
    },
  });

  const refreshMutation = useMutation<unknown, Error, string>({
    mutationFn: async (targetComputerId) => {
      if (!targetComputerId) throw new Error("No computer selected");
      return refreshLocalComputerSpeech(client, tenantId, targetComputerId);
    },
    onError: (error, targetComputerId) => {
      const code = error instanceof TeamHubError ? error.code : undefined;
      setComputerActionError(targetComputerId, speechActionErrorCopy(code, t));
    },
    onMutate: (targetComputerId) => {
      clearComputerActionError(targetComputerId);
      if (targetComputerId) {
        setRefreshingByComputer((current) => ({
          ...current,
          [targetComputerId]: (current[targetComputerId] ?? 0) + 1,
        }));
      }
    },
    onSettled: (_data, _error, targetComputerId) => {
      if (targetComputerId) {
        setRefreshingByComputer((current) => {
          const remaining = (current[targetComputerId] ?? 0) - 1;
          if (remaining > 0) {
            return { ...current, [targetComputerId]: remaining };
          }
          if (!(targetComputerId in current)) return current;
          const { [targetComputerId]: _done, ...rest } = current;
          return rest;
        });
        void queryClient.invalidateQueries({
          queryKey: localSpeechQueryKey(tenantId, targetComputerId),
        });
      }
    },
  });
  const isRefreshing = Boolean(
    computerId && (refreshingByComputer[computerId] ?? 0) > 0,
  );

  function startDownload(
    targetComputerId: string,
    model: TeamHubLocalSpeechModel,
  ) {
    actionMutation.mutate({
      computerId: targetComputerId,
      request: {
        action: "download",
        include_gpu_engine: settings.use_gpu && model.gpu_supported,
        model_id: model.id,
      },
    });
  }

  function handleDownload(model: TeamHubLocalSpeechModel) {
    if (!computerId) return;
    startDownload(computerId, model);
  }

  function handleCancel(model: TeamHubLocalSpeechModel) {
    if (!computerId) return;
    actionMutation.mutate({
      computerId,
      request: { action: "cancel", model_id: model.id },
    });
  }

  function handleUse(model: TeamHubLocalSpeechModel) {
    if (!computerId) return;
    useModelMutation.mutate({ computerId, model });
  }

  function handleRetryLoad(model: TeamHubLocalSpeechModel) {
    if (!computerId) return;
    actionMutation.mutate({
      computerId,
      request: { action: "load", model_id: model.id },
    });
  }

  function handleConfirmDelete() {
    if (!activeDeleteTarget) return;
    const { computerId: targetComputerId, model: target } = activeDeleteTarget;
    setDeleteTarget(null);
    const matchesConfiguredComputer =
      !settings.local_computer_id ||
      settings.local_computer_id === targetComputerId;
    const removingSelectedModel =
      matchesConfiguredComputer &&
      (settings.local_model_id === target.id ||
        selectedModel?.id === target.id);
    actionMutation.mutate({
      clearSelectedModelOnSuccess: removingSelectedModel,
      computerId: targetComputerId,
      request: { action: "remove", model_id: target.id },
    });
  }

  const runtime = view?.runtime;
  // INT8 CPU-only models run on CPU by design; only surface actual GPU fallback warnings.
  const showFallbackNotice = Boolean(
    view?.available &&
    runtime?.fallback_reason &&
    runtime.fallback_reason !== "cpu_optimal_for_int8" &&
    (settings.use_gpu || runtime.requested_device === "gpu"),
  );

  // The source tab's dot and the model's in-use mark follow the same source,
  // so a model chosen while Cloud is in use reads as a switch to Local.
  const selectedForLocal =
    localInUse &&
    (!settings.local_computer_id || settings.local_computer_id === computerId);

  // The runtime reports error when the selected model's engine could not
  // start or keeps crashing. The Computer copies the detail onto that model.
  const runtimeFailed = Boolean(view?.available && runtime?.state === "error");
  const failedModelId = runtimeFailed
    ? (runtime?.active_model ??
      view?.config?.model_id ??
      settings.local_model_id ??
      undefined)
    : undefined;
  const failedModel = view?.models.find((model) => model.id === failedModelId);
  const alternativeModel = runtimeFailed
    ? view?.models.find(
        (model) => model.id !== failedModelId && model.state === "idle",
      )
    : undefined;

  if (!computerId) {
    return (
      <div className="space-y-3">
        <UnavailableCard
          onSwitchToCloud={onSwitchToCloud}
          tenantId={tenantId}
          title={t(m.unavailableNoComputerTitle)}
        >
          <RichMessage
            message={m.unavailableNoComputerBody}
            tags={{
              link: (text: ReactNode) => (
                <VoiceSettingsLink tenantId={tenantId}>
                  {text}
                </VoiceSettingsLink>
              ),
            }}
          />
        </UnavailableCard>
      </div>
    );
  }

  if (speechQuery.isLoading && !view) {
    return (
      <div className="space-y-3">
        <div
          aria-busy="true"
          className="space-y-2.5 rounded-2xl bg-card p-4 shadow-outline"
          role="status"
        >
          <Skeleton className="h-5 w-44" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      </div>
    );
  }

  if (speechQuery.isError && !view) {
    const errorCode =
      speechQuery.error instanceof TeamHubError
        ? speechQuery.error.code
        : undefined;
    return (
      <div className="space-y-3">
        <UnavailableCard
          actions={
            <Button onClick={() => void speechQuery.refetch()} size="compact">
              {t(commonMessages.tryAgain)}
            </Button>
          }
          onSwitchToCloud={onSwitchToCloud}
          tenantId={tenantId}
          title={t(m.loadFailedTitle)}
        >
          {speechActionErrorCopy(errorCode, t)}
        </UnavailableCard>
      </div>
    );
  }

  if (isOffline && (!view || !view.available || view.models.length === 0)) {
    return (
      <div className="space-y-3">
        <UnavailableCard
          onSwitchToCloud={onSwitchToCloud}
          tenantId={tenantId}
          title={t(m.unavailableOfflineTitle, {
            name: resolvedComputerName || t(m.tabLocal),
          })}
        >
          <RichMessage
            message={m.unavailableOfflineBody}
            tags={{
              link: (text: ReactNode) => (
                <VoiceSettingsLink tenantId={tenantId}>
                  {text}
                </VoiceSettingsLink>
              ),
            }}
            values={{ name: resolvedComputerName || t(m.tabLocal) }}
          />
        </UnavailableCard>
      </div>
    );
  }

  if (view && !view.available) {
    const message = speechUnavailableMessage(view.reason?.code);
    return (
      <div className="space-y-3">
        <UnavailableCard
          actions={
            canAct ? (
              <Button
                loading={isRefreshing}
                onClick={() => refreshMutation.mutate(computerId)}
                size="compact"
              >
                {isRefreshing ? null : <Icon icon={RefreshIcon} size={14} />}
                {t(m.actionRefresh)}
              </Button>
            ) : null
          }
          onSwitchToCloud={onSwitchToCloud}
          tenantId={tenantId}
          title={t(m.speechModelHeading)}
        >
          <RichMessage
            message={message}
            tags={{
              link: (text: ReactNode) => (
                <VoiceSettingsLink
                  tenantId={tenantId}
                  setupComputerId={
                    view.reason?.code === "TOOL_NOT_INSTALLED"
                      ? computerId
                      : undefined
                  }
                >
                  {text}
                </VoiceSettingsLink>
              ),
            }}
          />
        </UnavailableCard>
      </div>
    );
  }

  const models = visibleLocalSpeechModels(view?.models ?? []);
  const capabilityLabels = voiceModelCapabilityLabels(models, t);
  const labelOf = (model: TeamHubLocalSpeechModel) =>
    capabilityLabels.get(model.id) ?? model.name;
  const showTopBar = Boolean(
    view?.available && (runtime?.state === "error" || isOffline),
  );

  return (
    <div className="space-y-3">
      {showTopBar ? (
        <div className="flex flex-wrap items-center gap-2">
          {runtime?.state === "error" ? (
            <StatusPill tone="danger">{t(m.runtimeError)}</StatusPill>
          ) : null}
          {isOffline ? (
            <StatusPill tone="warning">
              {t(m.unavailableOfflineTitle, { name: resolvedComputerName })}
            </StatusPill>
          ) : null}
        </div>
      ) : null}

      {isOffline && view?.models.length ? (
        <FormFeedback tone="warning">
          <RichMessage
            message={m.unavailableOfflineBody}
            tags={{
              link: (text: ReactNode) => (
                <VoiceSettingsLink tenantId={tenantId}>
                  {text}
                </VoiceSettingsLink>
              ),
            }}
            values={{ name: resolvedComputerName || t(m.tabLocal) }}
          />
        </FormFeedback>
      ) : null}

      {view && !view.viewer_is_owner ? (
        <FormFeedback tone="info">{t(m.unavailableReadOnly)}</FormFeedback>
      ) : null}

      {showFallbackNotice && runtime?.fallback_reason ? (
        <FormFeedback tone="warning">
          {fallbackReasonCopy(runtime.fallback_reason, t)}
        </FormFeedback>
      ) : null}

      {actionError ? (
        <FormFeedback tone="danger">{actionError}</FormFeedback>
      ) : null}

      {runtimeFailed ? (
        <RuntimeFailureCard
          alternative={canAct ? alternativeModel : undefined}
          canAct={canAct}
          labelOf={labelOf}
          model={failedModel}
          onRetry={failedModel ? () => handleRetryLoad(failedModel) : undefined}
          onSwitchToCloud={onSwitchToCloud}
          onUse={handleUse}
          retrying={
            failedModel !== undefined &&
            actionState.getRowPendingAction(failedModel.id, view) === "load"
          }
        />
      ) : null}

      <div
        aria-label={t(m.speechModelHeading)}
        className="divide-inset overflow-hidden rounded-2xl bg-card shadow-outline"
        role="radiogroup"
      >
        {models.map((model) => {
          const isSelected = selectedForLocal && selectedModel?.id === model.id;
          const pendingAction = actionState.getRowPendingAction(model.id, view);
          return (
            <SpeechModelRow
              canAct={canAct}
              isSelected={isSelected}
              key={voiceModelRowKey(computerId, model.id)}
              label={labelOf(model)}
              loadFailed={runtimeFailed && model.id === failedModelId}
              model={model}
              onCancel={() => handleCancel(model)}
              onDelete={() => setDeleteTarget({ computerId, model })}
              onDownload={() => handleDownload(model)}
              onUse={() => handleUse(model)}
              pendingAction={pendingAction}
              rowKey={voiceModelRowKey(computerId, model.id)}
            />
          );
        })}
      </div>

      {activeDeleteTarget ? (
        <ModalDialog
          closeOnBackdrop
          footer={
            <div className="flex justify-end gap-2">
              <Button
                onClick={() => setDeleteTarget(null)}
                size="compact"
                tone="secondary"
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                data-voice-risk="never"
                onClick={handleConfirmDelete}
                size="compact"
                tone="danger"
              >
                {t(m.deleteDialogConfirm)}
              </Button>
            </div>
          }
          onClose={() => setDeleteTarget(null)}
          size="sm"
          title={t(m.deleteDialogTitle)}
        >
          <p className="px-5 py-4 text-sm text-muted-foreground">
            {t(m.deleteDialogBody, {
              name: labelOf(activeDeleteTarget.model),
              size: formatSpeechSize(
                activeDeleteTarget.model.disk_size_bytes,
                t,
              ),
            })}
          </p>
        </ModalDialog>
      ) : null}
    </div>
  );
}

function SpeechModelRow({
  canAct,
  isSelected,
  label,
  loadFailed = false,
  model,
  onCancel,
  onDelete,
  onDownload,
  onUse,
  pendingAction,
  rowKey,
}: {
  canAct: boolean;
  isSelected: boolean;
  label: string;
  /** The runtime could not load this model; it is not in use. */
  loadFailed?: boolean;
  model: TeamHubLocalSpeechModel;
  onCancel: () => void;
  onDelete: () => void;
  onDownload: () => void;
  onUse: () => void;
  pendingAction?: TeamHubLocalSpeechActionRequest["action"] | "use";
  rowKey: string;
}) {
  const t = useT();
  const { download } = useSteadyModelDownload(
    rowKey,
    model.state,
    model.download,
  );

  const isDownloading =
    model.state === "downloading" || pendingAction === "download";
  const isLoading = model.state === "loading" && !loadFailed;
  const isLoaded = model.state === "loaded" && !loadFailed;
  const isIdle = model.state === "idle";
  const isFailed = model.state === "failed" && pendingAction !== "download";
  const isAbsent = model.state === "absent" && pendingAction !== "download";
  const isLoadFailed = loadFailed && !isDownloading && !isAbsent;
  const isInUse =
    !isLoadFailed && isSelected && (isIdle || isLoading || isLoaded);
  const isVerifying = download?.step === "verify";
  const progressPercent = formatSpeechDownloadPercent(download);

  const showingDownloadDetail =
    pendingAction !== "cancel" && pendingAction !== "remove" && isDownloading;
  const busyDetail =
    pendingAction === "cancel" ? (
      t(m.endingCancel)
    ) : pendingAction === "remove" ? (
      t(m.endingRemove)
    ) : isDownloading ? (
      <ModelDownloadingDetail
        percent={download ? progressPercent : undefined}
      />
    ) : isLoading ? (
      t(m.statusLoading)
    ) : undefined;
  const failedDetail = isLoadFailed
    ? t(m.statusLoadFailed)
    : isFailed
      ? t(m.statusFailed)
      : undefined;

  return (
    <ModelChoiceRow
      action={
        isAbsent ? (
          <Button
            aria-label={`${t(m.actionDownload)} ${label}`}
            disabled={!canAct || pendingAction !== undefined}
            onClick={onDownload}
            size="compact"
            tone="subtle"
          >
            <Icon icon={Download01Icon} size={13} />
            <span>{t(m.actionDownload)}</span>
          </Button>
        ) : isDownloading ? (
          <Button
            aria-label={`${t(m.actionCancel)} ${label}`}
            disabled={!canAct || pendingAction === "cancel"}
            loading={pendingAction === "cancel"}
            onClick={onCancel}
            size="compact"
            tone="secondary"
          >
            {t(m.actionCancel)}
          </Button>
        ) : isFailed ? (
          <Button
            aria-label={`${t(m.actionRetry)} ${label}`}
            disabled={!canAct || pendingAction !== undefined}
            onClick={onDownload}
            size="compact"
            tone="secondary"
          >
            {t(m.actionRetry)}
          </Button>
        ) : canAct && (isIdle || isLoaded || isLoadFailed) ? (
          <Button
            aria-label={`${t(m.deleteDialogConfirm)} ${label}`}
            className="hover:text-destructive"
            data-voice-risk="never"
            disabled={pendingAction !== undefined}
            loading={pendingAction === "remove"}
            onClick={onDelete}
            size="compactIcon"
            title={t(m.deleteDialogConfirm)}
            tone="ghost"
          >
            {pendingAction === "remove" ? null : (
              <Icon icon={Delete02Icon} size={14} />
            )}
          </Button>
        ) : undefined
      }
      alert={isFailed ? model.error?.message : undefined}
      attributes={{ "data-speech-model": model.id }}
      checked={isInUse}
      danger={isFailed || isLoadFailed}
      detail={busyDetail ?? failedDetail ?? voiceModelSummary(model, t)}
      detailDot={showingDownloadDetail ? "bg-app-info" : undefined}
      detailTone={busyDetail ? "busy" : failedDetail ? "danger" : "muted"}
      label={label}
      onSelect={onUse}
      progress={
        isDownloading ? (
          <ModelDownloadProgress
            announcement={formatDownloadLiveAnnouncement({
              displayName: label,
              download,
              isDownloading,
              progressPercent,
              statusDownloadingText: t(localModelsMessages.statusDownloading),
            })}
            label={t(m.downloadProgressLabel, { name: label })}
            percent={progressPercent}
            verifying={isVerifying}
          />
        ) : undefined
      }
      selectable={
        canAct &&
        pendingAction === undefined &&
        (isIdle || isLoaded) &&
        !isLoadFailed
      }
    />
  );
}

function RuntimeFailureCard({
  alternative,
  canAct,
  labelOf,
  model,
  onRetry,
  onSwitchToCloud,
  onUse,
  retrying,
}: {
  alternative?: TeamHubLocalSpeechModel;
  canAct: boolean;
  labelOf: (model: TeamHubLocalSpeechModel) => string;
  model?: TeamHubLocalSpeechModel;
  onRetry?: () => void;
  onSwitchToCloud?: () => void;
  onUse: (model: TeamHubLocalSpeechModel) => void;
  retrying: boolean;
}) {
  const t = useT();
  const detail = model?.error?.message;
  return (
    <div
      className="rounded-2xl border border-[var(--app-status-danger-border)] bg-card p-5 shadow-xs"
      data-speech-runtime-error=""
      role="alert"
    >
      <p className="text-sm font-medium text-app-danger">
        {model
          ? t(m.runtimeFailedTitle, {
              name: labelOf(model),
            })
          : t(m.runtimeFailedTitleUnnamed)}
      </p>
      <p className="mt-1 text-xs text-muted-foreground">
        {t(m.runtimeFailedBody)}
      </p>
      {detail ? (
        // The detail is the engine's own error output, often a traceback;
        // it is for support, so it stays folded.
        <details className="mt-2 text-xs text-muted-foreground">
          <summary className="cursor-pointer select-none font-medium text-foreground/80 hover:text-foreground">
            {t(m.runtimeFailedDetails)}
          </summary>
          <p className="mt-1.5 max-h-48 overflow-auto font-mono text-[11px] break-words whitespace-pre-wrap">
            {detail}
          </p>
        </details>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {onRetry ? (
          <Button
            disabled={!canAct || retrying}
            loading={retrying}
            onClick={onRetry}
            size="compact"
            tone="primary"
          >
            {retrying ? null : <Icon icon={RefreshIcon} size={14} />}
            {t(commonMessages.tryAgain)}
          </Button>
        ) : null}
        {alternative ? (
          <Button
            disabled={retrying}
            onClick={() => onUse(alternative)}
            size="compact"
            tone="secondary"
          >
            {t(m.actionUseInstead, {
              name: labelOf(alternative),
            })}
          </Button>
        ) : null}
        {onSwitchToCloud ? (
          <Button onClick={onSwitchToCloud} size="compact" tone="secondary">
            {t(m.actionSwitchToCloud)}
          </Button>
        ) : null}
        <SaveDiagnosticsButton />
      </div>
    </div>
  );
}

function UnavailableCard({
  actions,
  children,
  onSwitchToCloud,
  tenantId,
  title,
}: {
  actions?: ReactNode;
  children: ReactNode;
  onSwitchToCloud?: () => void;
  tenantId: string;
  title: string;
}) {
  const t = useT();
  return (
    <div
      className="rounded-2xl bg-card p-5 shadow-outline"
      data-tenant-id={tenantId}
    >
      <h3 className="text-sm font-medium text-foreground">{title}</h3>
      <p className="mt-1.5 text-sm text-muted-foreground">{children}</p>
      {actions || onSwitchToCloud ? (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          {onSwitchToCloud ? (
            <Button onClick={onSwitchToCloud} size="compact" tone="primary">
              {t(m.actionSwitchToCloud)}
            </Button>
          ) : null}
          {actions}
        </div>
      ) : null}
    </div>
  );
}
