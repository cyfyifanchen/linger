import { Copy01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import type { EventStreamOptions } from "@/features/teamhub/event-stream";
import { reportTeamHubAuthenticationRequired } from "@/features/teamhub/teamhub-authentication";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";

import { localModelBenchMessages as b } from "./local-model-bench.messages";
import { RecentRunsSection } from "./local-model-bench-details";
import {
  ALL_BENCH_PILLARS,
  detectMemoryBrake,
  type LocalModelBenchPillar,
  type LocalModelBenchPreset,
} from "./local-model-bench-parser";
import {
  BenchActiveBanner,
  BenchControlsBar,
  LiveProgressChecklist,
} from "./local-model-bench-progress";
import {
  benchReducer,
  INITIAL_BENCH_STATE,
  mapErrorCodeToNoticeKind,
  type DialogPhase,
} from "./local-model-bench-state";
import {
  cancelLocalModelBenchmark,
  fetchLocalModelBenchmarkHistory,
  openLocalModelBenchStream,
  startLocalModelBenchmark,
  type LocalModelBenchHistoryEntry,
} from "./local-model-bench-stream";
import { BenchResultsSection } from "./local-model-bench-summary";
import type { LocalModelsView } from "./local-models-queries";
import {
  contextThousands,
  modelBaseName,
  type ModelEntry,
} from "./local-models-rules";

function useBenchHistory({
  computerId,
  modelId,
  tenantId,
}: {
  computerId: string;
  modelId: string;
  tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<
    readonly LocalModelBenchHistoryEntry[] | null
  >(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const openRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    openRef.current = open;
  }, [open]);

  const load = useCallback(() => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(false);
    void fetchLocalModelBenchmarkHistory(client, {
      computerId,
      modelId,
      signal: controller.signal,
      tenantId,
    }).then(
      (response) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        setEntries(response.entries);
        setLoading(false);
      },
      () => {
        if (!mountedRef.current || controller.signal.aborted) return;
        setError(true);
        setLoading(false);
      },
    );
  }, [client, computerId, modelId, tenantId]);

  const refreshAfterDone = useCallback(() => {
    if (openRef.current) {
      load();
    } else {
      setEntries(null);
    }
  }, [load]);

  function toggle() {
    const next = !open;
    setOpen(next);
    if (next && entries === null && !loading) {
      load();
    }
  }

  return { entries, error, loading, open, refreshAfterDone, toggle };
}

function useLocalModelBenchSession({
  computerId,
  computerOffline,
  modelId,
  modelLoaded,
  onRunDone,
  streamOptions,
  tenantId,
}: {
  computerId: string;
  computerOffline: boolean;
  modelId: string;
  modelLoaded: boolean;
  onRunDone: () => void;
  streamOptions?: EventStreamOptions;
  tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const [preset, setPreset] = useState<LocalModelBenchPreset>("quick");
  const [selectedPillars, setSelectedPillars] =
    useState<readonly LocalModelBenchPillar[]>(ALL_BENCH_PILLARS);
  const [state, dispatch] = useReducer(benchReducer, INITIAL_BENCH_STATE);
  const [detailsOpen, setDetailsOpen] = useState(false);

  const streamCleanupRef = useRef<(() => void) | null>(null);
  const streamOptionsRef = useRef(streamOptions);
  const phaseRef = useRef<DialogPhase>(state.phase);
  const mountedRef = useRef(true);

  useEffect(() => {
    streamOptionsRef.current = streamOptions;
  }, [streamOptions]);

  useEffect(() => {
    phaseRef.current = state.phase;
  }, [state.phase]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      streamCleanupRef.current?.();
      streamCleanupRef.current = null;
    };
  }, []);

  const closeActiveStream = useCallback(() => {
    streamCleanupRef.current?.();
    streamCleanupRef.current = null;
  }, []);

  const openStream = useCallback(
    (
      mode: "attach" | "live",
      options?: {
        activeOnly?: boolean;
        expectedRunId?: string;
        ignoreRunId?: string;
        onNoActiveRun?: () => void;
        onStreamEnded?: () => void;
      },
    ) => {
      closeActiveStream();
      streamCleanupRef.current = openLocalModelBenchStream(
        {
          activeOnly: options?.activeOnly,
          computerId,
          expectedRunId: options?.expectedRunId,
          ignoreRunId: options?.ignoreRunId,
          mode,
          modelId,
          streamOptions: streamOptionsRef.current,
          tenantId,
        },
        {
          onComplete: (terminalKind) => {
            if (!mountedRef.current || terminalKind !== "done") return;
            onRunDone();
          },
          onConnectionState: (connectionState) => {
            if (mountedRef.current) {
              dispatch({ kind: "connection", state: connectionState });
            }
          },
          onEvent: (event) => {
            if (!mountedRef.current) return;
            if (event.kind === "start") {
              if (event.preset) setPreset(event.preset);
              if (event.tests.length > 0) setSelectedPillars(event.tests);
            }
            dispatch({ event, kind: "event", nowMs: Date.now() });
          },
          onNoActiveRun: () => {
            if (mountedRef.current) options?.onNoActiveRun?.();
          },
          onSessionExpired: reportTeamHubAuthenticationRequired,
          onStreamEnded: () => {
            if (mountedRef.current) options?.onStreamEnded?.();
          },
        },
      );
    },
    [closeActiveStream, computerId, modelId, onRunDone, tenantId],
  );

  // On open or offline->online transition, probe for an already-running or
  // retained run; if we were running and the Computer came back with no active
  // run (Daemon restart), exit running cleanly instead of hanging.
  useEffect(() => {
    if (computerOffline) return;
    openStream("attach", {
      onNoActiveRun: () => {
        dispatch({ kind: "attach_empty" });
      },
    });
    return closeActiveStream;
  }, [closeActiveStream, computerOffline, openStream]);

  function togglePillar(pillar: LocalModelBenchPillar) {
    setSelectedPillars((current) => {
      if (current.includes(pillar)) {
        if (current.length <= 1) return current;
        return current.filter((item) => item !== pillar);
      }
      return ALL_BENCH_PILLARS.filter(
        (item) => item === pillar || current.includes(item),
      );
    });
  }

  function handleStart() {
    if (
      state.starting ||
      state.phase === "running" ||
      computerOffline ||
      !modelLoaded ||
      selectedPillars.length === 0
    ) {
      return;
    }
    // Cancel any in-flight initial attach probe before POST /benchmark so it
    // cannot clear `starting` or clobber early frames from the new run.
    closeActiveStream();
    const previousSettledRunId = state.runId ?? undefined;
    setDetailsOpen(false);
    dispatch({ kind: "start_pending" });
    void startLocalModelBenchmark(client, {
      computerId,
      modelId,
      preset,
      tenantId,
      tests: selectedPillars,
    }).then(
      (response) => {
        if (!mountedRef.current) return;
        dispatch({
          kind: "start_accepted",
          nowMs: Date.now(),
          pillars: selectedPillars,
          runId: response.run_id,
        });
        openStream("live", {
          expectedRunId: response.run_id,
          onStreamEnded: () => dispatch({ kind: "stream_ended" }),
        });
      },
      (error: unknown) => {
        if (!mountedRef.current) return;
        const code = error instanceof TeamHubError ? error.code : undefined;
        if (code === "LOCAL_MODEL_JOB_RUNNING") {
          // Keep `starting: true` until the activeOnly probe commits an active
          // run or invokes onNoActiveRun for the calm JOB_RUNNING banner.
          openStream("attach", {
            activeOnly: true,
            ignoreRunId: previousSettledRunId,
            onNoActiveRun: () =>
              dispatch({ kind: "notice", noticeKind: "JOB_RUNNING" }),
            onStreamEnded: () => dispatch({ kind: "stream_ended" }),
          });
          return;
        }
        dispatch({
          kind: "notice",
          noticeKind: mapErrorCodeToNoticeKind(code),
        });
      },
    );
  }

  function handleStop() {
    if (state.cancelling || state.phase !== "running") return;
    dispatch({ kind: "cancel_pending" });
    void cancelLocalModelBenchmark(client, {
      computerId,
      modelId,
      runId: state.runId ?? undefined,
      tenantId,
    }).then(
      (response) => {
        if (!mountedRef.current) return;
        if (!response.cancelled && phaseRef.current === "running") {
          closeActiveStream();
          dispatch({ kind: "cancel_done" });
          openStream("attach", {
            onNoActiveRun: () => dispatch({ kind: "attach_empty" }),
          });
          return;
        }
        dispatch({ kind: "cancel_done" });
      },
      (error: unknown) => {
        if (!mountedRef.current) return;
        if (phaseRef.current !== "running") {
          dispatch({ kind: "cancel_done" });
          return;
        }
        closeActiveStream();
        const code = error instanceof TeamHubError ? error.code : undefined;
        dispatch({
          kind: "notice",
          noticeKind: mapErrorCodeToNoticeKind(code),
        });
      },
    );
  }

  return {
    detailsOpen,
    handleStart,
    handleStop,
    preset,
    selectedPillars,
    setDetailsOpen,
    setPreset,
    state,
    togglePillar,
  };
}

/**
 * Lazy-loaded post-deploy Deployment Health Check dialog for an installed
 * model under Settings > Models (My Models).
 */
export function LocalModelBenchDialog({
  computerId,
  entry,
  offline = false,
  onClose,
  streamOptions,
  tenantId,
  view,
}: {
  computerId: string;
  entry: ModelEntry;
  offline?: boolean;
  onClose: () => void;
  /** Optional SSE transport overrides for unit tests. */
  streamOptions?: EventStreamOptions;
  tenantId: string;
  view: LocalModelsView;
}) {
  const t = useT();
  const model = entry.model;
  const computerOffline = offline || view.computer.status === "offline";
  const displayName = modelBaseName(model);
  const contextK = contextThousands(model.context_tokens);
  const engineTag = [
    model.engine_label,
    contextK !== undefined
      ? t(b.headerContextTag, { thousands: contextK })
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const history = useBenchHistory({
    computerId,
    modelId: model.id,
    tenantId,
  });
  const session = useLocalModelBenchSession({
    computerId,
    computerOffline,
    modelId: model.id,
    modelLoaded: entry.status === "loaded",
    onRunDone: history.refreshAfterDone,
    streamOptions,
    tenantId,
  });
  const { state } = session;

  const [copiedJson, setCopiedJson] = useState(false);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  function handleCopyJson() {
    if (!state.result) return;
    void writeClipboardText(JSON.stringify(state.result.raw, null, 2)).then(
      () => {
        if (!mountedRef.current) return;
        window.clearTimeout(copyTimerRef.current);
        setCopiedJson(true);
        copyTimerRef.current = window.setTimeout(() => {
          if (mountedRef.current) setCopiedJson(false);
        }, 1500);
      },
      () => undefined,
    );
  }

  const hasAnyPillarResult = Boolean(
    state.throughputSummary || state.accuracySummary || state.contextSummary,
  );
  const showResults =
    state.phase === "done" ||
    ((state.phase === "cancelled" ||
      state.phase === "error" ||
      computerOffline) &&
      hasAnyPillarResult);
  const isPartial = showResults && state.phase !== "done";
  const memoryBrake = showResults
    ? detectMemoryBrake(state.result, state.contextSummary)
    : null;
  const canStart =
    !computerOffline &&
    entry.status === "loaded" &&
    session.selectedPillars.length > 0 &&
    !state.starting &&
    state.phase !== "running";

  return (
    <ModalDialog
      description={
        <span>
          <strong className="font-medium text-foreground">
            {t(b.disclaimerLead)}
          </strong>{" "}
          — {t(b.disclaimerBody)}
        </span>
      }
      footer={
        <>
          {state.result ? (
            <Button
              className="mr-auto"
              onClick={handleCopyJson}
              size="compact"
              tone="ghost"
            >
              <Icon icon={copiedJson ? Tick02Icon : Copy01Icon} size={14} />
              {t(copiedJson ? b.actionCopiedJson : b.actionCopyJson)}
            </Button>
          ) : null}
          <Button
            data-voice-close
            onClick={onClose}
            size="compact"
            tone="secondary"
          >
            {t(commonMessages.close)}
          </Button>
          {state.phase === "running" && !computerOffline ? (
            <Button
              loading={state.cancelling}
              onClick={session.handleStop}
              size="compact"
              tone="danger"
            >
              {t(state.cancelling ? b.actionStopping : b.actionStop)}
            </Button>
          ) : (
            <Button
              disabled={!canStart}
              loading={state.starting}
              onClick={session.handleStart}
              size="compact"
              tone="primary"
            >
              {t(state.phase === "ready" ? b.actionRun : b.actionRunAgain)}
            </Button>
          )}
        </>
      }
      onClose={onClose}
      size="lg"
      title={
        <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span>{displayName}</span>
          {engineTag ? (
            <span className="text-xs font-normal text-muted-foreground">
              {engineTag}
            </span>
          ) : null}
        </span>
      }
    >
      <div className="space-y-4 px-5 pt-1 pb-4">
        <BenchActiveBanner
          canStart={canStart}
          computerOffline={computerOffline}
          connectionState={state.connectionState}
          hasAnyPillarResult={hasAnyPillarResult}
          notice={state.notice}
          onRetry={session.handleStart}
          phase={state.phase}
        />

        <BenchControlsBar
          disabled={state.phase === "running" || state.starting}
          onPresetChange={session.setPreset}
          onTogglePillar={session.togglePillar}
          preset={session.preset}
          selectedPillars={session.selectedPillars}
        />

        {state.phase === "running" && !computerOffline ? (
          <LiveProgressChecklist
            accuracySummary={state.accuracySummary}
            activePillars={state.activePillars}
            contextSummary={state.contextSummary}
            currentPillar={state.currentPillar}
            pillarProgress={state.pillarProgress}
            startedAtMs={state.startedAtMs}
            throughputSummary={state.throughputSummary}
          />
        ) : null}

        {showResults ? (
          <BenchResultsSection
            accuracyStatus={
              state.result?.accuracy?.status ??
              state.pillarProgress.accuracy?.status
            }
            accuracySummary={state.accuracySummary}
            contextStatus={
              state.result?.context?.status ??
              state.pillarProgress.context?.status
            }
            contextSummary={state.contextSummary}
            deployedContextFallback={model.context_tokens}
            detailsOpen={session.detailsOpen}
            elapsedS={state.elapsedS}
            isPartial={isPartial}
            memoryBrake={memoryBrake}
            onToggleDetails={() => session.setDetailsOpen((open) => !open)}
            overallStatus={state.overallStatus}
            result={state.result}
            throughputStatus={
              state.result?.throughput?.status ??
              state.pillarProgress.throughput?.status
            }
            throughputSummary={state.throughputSummary}
          />
        ) : null}

        <RecentRunsSection
          entries={history.entries}
          error={history.error}
          loading={history.loading}
          onToggle={history.toggle}
          open={history.open}
        />
      </div>
    </ModalDialog>
  );
}

export default LocalModelBenchDialog;
