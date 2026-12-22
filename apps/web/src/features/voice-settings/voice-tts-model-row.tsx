import { Delete02Icon, Download01Icon } from "@hugeicons/core-free-icons";
import { type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { localModelsMessages } from "@/features/local-models/local-models.messages";
import type {
  TeamHubLocalTtsModel,
  TeamHubLocalTtsView,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";

import { voiceModelRowKey } from "./use-voice-model-action-state";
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
  formatDownloadLiveAnnouncement,
  formatSpeechDownloadPercent,
  formatSpeechSize,
  useSteadyModelDownload,
} from "./voice-speech-copy";
import { ttsUnavailableMessage } from "./voice-tts-copy";

export interface VoiceTtsModelRowProps {
  canAct: boolean;
  canRefresh: boolean;
  computerId?: string;
  computerName?: string;
  computerOffline: boolean;
  getPendingAction?: (modelId: string) => string | undefined;
  isError: boolean;
  isLoading: boolean;
  localEngineActive: boolean;
  localSpeech: boolean;
  models: readonly TeamHubLocalTtsModel[];
  onCancel: (model: TeamHubLocalTtsModel) => void;
  onDownload: (model: TeamHubLocalTtsModel) => void;
  onRefresh: () => void;
  onRemoveRequest: (model: TeamHubLocalTtsModel) => void;
  onRetryQuery: () => void;
  onSelectModel: (modelId: string) => void;
  refreshing: boolean;
  savingSettings: boolean;
  selectedModel?: TeamHubLocalTtsModel;
  tenantId: string;
  view?: TeamHubLocalTtsView;
}

/**
 * The Text-to-speech choice: one radio row per local model, named by its
 * capability.
 */
export function VoiceTtsModelRow({
  canAct,
  canRefresh,
  computerId,
  computerName,
  computerOffline,
  getPendingAction,
  isError,
  isLoading,
  localEngineActive,
  localSpeech,
  models,
  onCancel,
  onDownload,
  onRefresh,
  onRemoveRequest,
  onRetryQuery,
  onSelectModel,
  refreshing,
  savingSettings,
  selectedModel,
  tenantId,
  view,
}: VoiceTtsModelRowProps) {
  const t = useT();
  const resolvedName =
    computerName || view?.computer.display_name || t(m.tabLocal);

  let localContent: ReactNode;
  if (!localSpeech) {
    localContent = (
      <TtsUnavailableRow title={t(m.ttsUnavailableDeploymentTitle)}>
        {t(m.ttsUnavailableDeploymentBody)}
      </TtsUnavailableRow>
    );
  } else if (!computerId) {
    localContent = (
      <TtsUnavailableRow title={t(m.ttsUnavailableNoComputerTitle)}>
        <RichMessage
          message={m.ttsUnavailableNoComputerBody}
          tags={{
            link: (text: ReactNode) => (
              <VoiceSettingsLink tenantId={tenantId}>{text}</VoiceSettingsLink>
            ),
          }}
        />
      </TtsUnavailableRow>
    );
  } else if (isLoading && !view) {
    localContent = (
      <div aria-busy="true" className="divide-inset" role="status">
        <div className="flex items-center gap-3 px-4 py-3">
          <Skeleton className="size-4 rounded-full" />
          <div className="flex-1 space-y-1.5">
            <Skeleton className="h-4 w-36" />
            <Skeleton className="h-3 w-28" />
          </div>
          <Skeleton className="h-7 w-16 rounded-full" />
        </div>
        <div className="flex items-center gap-3 px-4 py-3">
          <Skeleton className="size-4 rounded-full" />
          <div className="flex-1 space-y-1.5">
            <Skeleton className="h-4 w-44" />
            <Skeleton className="h-3 w-24" />
          </div>
          <Skeleton className="h-7 w-20 rounded-full" />
        </div>
      </div>
    );
  } else if (isError && !view) {
    localContent = (
      <TtsUnavailableRow
        extraAction={
          <Button onClick={onRetryQuery} size="compact" tone="secondary">
            {t(commonMessages.tryAgain)}
          </Button>
        }
        title={t(m.ttsUnavailableToolFailed)}
      >
        {t(m.ttsErrorServiceUnavailable)}
      </TtsUnavailableRow>
    );
  } else if (
    computerOffline &&
    (!view || !view.available || models.length === 0)
  ) {
    localContent = (
      <TtsUnavailableRow
        title={t(m.ttsUnavailableOfflineTitle, { name: resolvedName })}
      >
        <RichMessage
          message={m.ttsUnavailableOfflineBody}
          tags={{
            link: (text: ReactNode) => (
              <VoiceSettingsLink tenantId={tenantId}>{text}</VoiceSettingsLink>
            ),
          }}
          values={{ name: resolvedName }}
        />
      </TtsUnavailableRow>
    );
  } else if (view && !view.available) {
    const code = view.reason?.code;
    const title =
      code === "TTS_UNSUPPORTED"
        ? t(m.ttsUnavailableUnsupportedTitle)
        : t(m.ttsModelLabel);
    localContent = (
      <TtsUnavailableRow
        extraAction={
          canRefresh ? (
            <Button
              loading={refreshing}
              onClick={onRefresh}
              size="compact"
              tone="secondary"
            >
              {t(m.actionRefresh)}
            </Button>
          ) : undefined
        }
        title={title}
      >
        <RichMessage
          message={ttsUnavailableMessage(code)}
          tags={{
            link: (text: ReactNode) => (
              <VoiceSettingsLink
                tenantId={tenantId}
                setupComputerId={
                  code === "TOOL_NOT_INSTALLED" ? computerId : undefined
                }
              >
                {text}
              </VoiceSettingsLink>
            ),
          }}
        />
      </TtsUnavailableRow>
    );
  } else {
    const runtime = view?.runtime;
    const labels = voiceModelCapabilityLabels(models, t);
    localContent = models.map((model) => {
      const isRuntimeFailed =
        runtime?.state === "error" &&
        (!runtime.active_model || runtime.active_model === model.id);
      const rowKey = voiceModelRowKey(computerId ?? "", model.id);
      return (
        <TtsModelListItem
          canAct={canAct && !computerOffline}
          isOwner={view?.viewer_is_owner !== false}
          isSelected={localEngineActive && selectedModel?.id === model.id}
          key={rowKey}
          label={labels.get(model.id) ?? model.name}
          model={model}
          onCancel={() => onCancel(model)}
          onDownload={() => onDownload(model)}
          onRemoveRequest={() => onRemoveRequest(model)}
          onUse={() => onSelectModel(model.id)}
          pendingAction={getPendingAction?.(model.id)}
          rowKey={rowKey}
          runtimeFailed={isRuntimeFailed}
          savingSettings={savingSettings}
        />
      );
    });
  }

  return (
    <div className="space-y-2" data-tts-model-row>
      {view?.available && !view.viewer_is_owner ? (
        <p className="px-1 text-xs text-muted-foreground">
          {t(m.ttsUnavailableReadOnly)}
        </p>
      ) : null}
      <div
        aria-label={t(m.ttsModelLabel)}
        className="divide-inset overflow-hidden rounded-2xl bg-card shadow-sm"
        role="radiogroup"
      >
        {localContent}
      </div>
    </div>
  );
}

function TtsModelListItem({
  canAct,
  isOwner,
  isSelected,
  label,
  model,
  onCancel,
  onDownload,
  onRemoveRequest,
  onUse,
  pendingAction,
  rowKey,
  runtimeFailed = false,
  savingSettings,
}: {
  canAct: boolean;
  isOwner: boolean;
  isSelected: boolean;
  label: string;
  model: TeamHubLocalTtsModel;
  onCancel: () => void;
  onDownload: () => void;
  onRemoveRequest: () => void;
  onUse: () => void;
  pendingAction?: string;
  rowKey: string;
  runtimeFailed?: boolean;
  savingSettings: boolean;
}) {
  const t = useT();
  const { download } = useSteadyModelDownload(
    rowKey,
    model.state,
    model.download,
  );

  const isDownloading =
    model.state === "downloading" || pendingAction === "download";
  const isFailed = model.state === "failed" && pendingAction !== "download";
  const isAbsent = model.state === "absent" && pendingAction !== "download";
  const isLoadFailed =
    !isDownloading &&
    !isAbsent &&
    !isFailed &&
    (runtimeFailed || Boolean(model.error?.message));
  const isLoading =
    (model.state === "loading" || pendingAction === "load") && !isLoadFailed;
  const isDownloaded =
    (model.state === "idle" || model.state === "loaded") && !isLoadFailed;
  const isInUse = !isLoadFailed && isSelected && (isDownloaded || isLoading);
  const hasError = isFailed || isLoadFailed;
  const errorMessage =
    model.error?.message ?? (runtimeFailed ? t(m.runtimeError) : undefined);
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
            aria-label={`${t(m.ttsModelActionDownload)} ${label}`}
            disabled={!canAct || pendingAction !== undefined}
            onClick={onDownload}
            size="compact"
            tone="subtle"
          >
            <Icon icon={Download01Icon} size={13} />
            <span>{t(m.ttsModelActionDownload)}</span>
          </Button>
        ) : isDownloading ? (
          <Button
            aria-label={`${t(m.ttsModelActionCancel)} ${label}`}
            disabled={!canAct || pendingAction === "cancel"}
            loading={pendingAction === "cancel"}
            onClick={onCancel}
            size="compact"
            tone="secondary"
          >
            {t(m.ttsModelActionCancel)}
          </Button>
        ) : isFailed ? (
          <Button
            aria-label={`${t(m.ttsModelActionRetry)} ${label}`}
            disabled={!canAct || pendingAction !== undefined}
            onClick={onDownload}
            size="compact"
            tone="secondary"
          >
            {t(m.ttsModelActionRetry)}
          </Button>
        ) : isOwner && canAct && (isDownloaded || isLoadFailed) ? (
          <Button
            aria-label={`${t(m.deleteDialogConfirm)} ${label}`}
            className="hover:text-destructive"
            data-voice-risk="never"
            disabled={pendingAction !== undefined}
            loading={pendingAction === "remove"}
            onClick={onRemoveRequest}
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
      alert={hasError ? errorMessage : undefined}
      attributes={{ "data-tts-model": model.id }}
      checked={isInUse}
      danger={hasError}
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
        isDownloaded && !savingSettings && pendingAction === undefined
      }
    />
  );
}

function TtsUnavailableRow({
  children,
  extraAction,
  title,
}: {
  children: ReactNode;
  extraAction?: ReactNode;
  title: string;
}) {
  return (
    <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-sm font-medium text-foreground">{title}</p>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {children}
        </p>
      </div>
      {extraAction ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {extraAction}
        </div>
      ) : null}
    </div>
  );
}

export function TtsModelDialogs({
  deleteTarget,
  models,
  onCloseDelete,
  onConfirmDelete,
}: {
  deleteTarget: TeamHubLocalTtsModel | null;
  models: readonly TeamHubLocalTtsModel[];
  onCloseDelete: () => void;
  onConfirmDelete: () => void;
}) {
  const t = useT();
  if (!deleteTarget) return null;
  return (
    <ModalDialog
      closeOnBackdrop
      footer={
        <div className="flex justify-end gap-2">
          <Button onClick={onCloseDelete} size="compact" tone="secondary">
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-voice-risk="never"
            onClick={onConfirmDelete}
            size="compact"
            tone="danger"
          >
            {t(m.deleteDialogConfirm)}
          </Button>
        </div>
      }
      onClose={onCloseDelete}
      size="sm"
      title={t(m.ttsModelDeleteTitle)}
    >
      <p className="px-5 py-4 text-sm text-muted-foreground">
        {t(m.ttsModelDeleteBody, {
          name:
            voiceModelCapabilityLabels(models, t).get(deleteTarget.id) ??
            deleteTarget.name,
          size: formatSpeechSize(deleteTarget.disk_size_bytes, t),
        })}
      </p>
    </ModalDialog>
  );
}
