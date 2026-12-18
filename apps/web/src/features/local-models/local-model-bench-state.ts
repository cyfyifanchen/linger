import {
  ALL_BENCH_PILLARS,
  type BenchAccuracySummary,
  type BenchContextSummary,
  type BenchPillarStatus,
  type BenchResultDocument,
  type BenchStreamEvent,
  type BenchThroughputSummary,
  type LocalModelBenchPillar,
} from "./local-model-bench-parser";

export type DialogPhase = "cancelled" | "done" | "error" | "ready" | "running";

export type BenchNoticeKind =
  | "BENCH_UNSUPPORTED"
  | "CANCELLED"
  | "ERROR"
  | "INTERRUPTED"
  | "JOB_RUNNING"
  | "MODEL_IDLE"
  | "OFFLINE"
  | "SLOTS_BUSY"
  | "TIMEOUT";

export interface PillarProgressState {
  current?: number;
  done?: boolean;
  message?: string;
  percent?: number;
  status?: BenchPillarStatus | null;
  total?: number;
}

export interface BenchDialogState {
  accuracySummary: BenchAccuracySummary | null;
  activePillars: readonly LocalModelBenchPillar[];
  cancelling: boolean;
  connectionState: "connected" | "offline" | "reconnecting";
  contextSummary: BenchContextSummary | null;
  currentPillar: LocalModelBenchPillar | null;
  elapsedS: number | null;
  notice: BenchNoticeKind | null;
  overallStatus: BenchPillarStatus | null;
  phase: DialogPhase;
  pillarProgress: Partial<Record<LocalModelBenchPillar, PillarProgressState>>;
  result: BenchResultDocument | null;
  runId: string | null;
  startedAtMs: number | null;
  starting: boolean;
  throughputSummary: BenchThroughputSummary | null;
}

export type BenchAction =
  | { kind: "attach_empty" }
  | { kind: "cancel_done" }
  | { kind: "cancel_pending" }
  | { kind: "connection"; state: "connected" | "offline" | "reconnecting" }
  | { event: BenchStreamEvent; kind: "event"; nowMs: number }
  | { kind: "notice"; noticeKind: BenchNoticeKind }
  | {
      kind: "start_accepted";
      nowMs: number;
      pillars: readonly LocalModelBenchPillar[];
      runId: string;
    }
  | { kind: "start_pending" }
  | { kind: "stream_ended" };

export const INITIAL_BENCH_STATE: BenchDialogState = {
  accuracySummary: null,
  activePillars: ALL_BENCH_PILLARS,
  cancelling: false,
  connectionState: "connected",
  contextSummary: null,
  currentPillar: null,
  elapsedS: null,
  notice: null,
  overallStatus: null,
  phase: "ready",
  pillarProgress: {},
  result: null,
  runId: null,
  startedAtMs: null,
  starting: false,
  throughputSummary: null,
};

export function mapErrorCodeToNoticeKind(
  code: string | undefined,
): BenchNoticeKind {
  switch (code) {
    case "LOCAL_MODEL_SLOTS_BUSY":
    case "SLOTS_BUSY":
      return "SLOTS_BUSY";
    case "LOCAL_MODEL_JOB_RUNNING":
    case "JOB_RUNNING":
    case "BENCH_ALREADY_RUNNING":
      return "JOB_RUNNING";
    case "LOCAL_MODEL_IDLE":
    case "MODEL_IDLE":
      return "MODEL_IDLE";
    case "LOCAL_MODEL_BENCH_UNSUPPORTED":
    case "BENCH_UNSUPPORTED":
    case "LOCAL_MODELS_UNAVAILABLE":
    case "TOOL_NOT_INSTALLED":
      return "BENCH_UNSUPPORTED";
    case "LOCAL_COMPUTER_OFFLINE":
    case "LOCAL_MODEL_OFFLINE":
    case "COMPUTER_OFFLINE":
      return "OFFLINE";
    case "LOCAL_MODEL_ACTION_UNCONFIRMED":
    case "BENCH_TIMEOUT":
      return "TIMEOUT";
    case "CANCELLED":
      return "CANCELLED";
    default:
      return "ERROR";
  }
}

function resolveStartTimeMs(
  state: BenchDialogState,
  runId: string,
  observedAt: string,
  nowMs: number,
): number {
  if (runId && runId === state.runId && state.startedAtMs !== null) {
    return state.startedAtMs;
  }
  const parsed = observedAt ? Date.parse(observedAt) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : nowMs;
}

function reduceBenchEvent(
  state: BenchDialogState,
  ev: BenchStreamEvent,
  nowMs: number,
): BenchDialogState {
  switch (ev.kind) {
    case "start":
      return {
        ...INITIAL_BENCH_STATE,
        activePillars: ev.tests.length ? ev.tests : state.activePillars,
        phase: "running",
        runId: ev.runId || state.runId,
        startedAtMs: resolveStartTimeMs(state, ev.runId, ev.observedAt, nowMs),
      };
    case "progress":
      return {
        ...state,
        activePillars: state.activePillars.includes(ev.pillar)
          ? state.activePillars
          : [...state.activePillars, ev.pillar],
        currentPillar: ev.pillar,
        phase: "running",
        pillarProgress: {
          ...state.pillarProgress,
          [ev.pillar]: {
            ...state.pillarProgress[ev.pillar],
            current: ev.current,
            message: ev.message,
            percent: ev.percent,
            total: ev.total,
          },
        },
        runId: ev.runId || state.runId,
        startedAtMs: state.startedAtMs ?? nowMs,
        starting: false,
      };
    case "pillar_done":
      return {
        ...state,
        accuracySummary: ev.accuracySummary ?? state.accuracySummary,
        activePillars: state.activePillars.includes(ev.pillar)
          ? state.activePillars
          : [...state.activePillars, ev.pillar],
        contextSummary: ev.contextSummary ?? state.contextSummary,
        currentPillar:
          state.currentPillar === ev.pillar ? null : state.currentPillar,
        pillarProgress: {
          ...state.pillarProgress,
          [ev.pillar]: {
            ...state.pillarProgress[ev.pillar],
            done: true,
            percent: 100,
            status: ev.status,
          },
        },
        starting: false,
        throughputSummary: ev.throughputSummary ?? state.throughputSummary,
      };
    case "done": {
      const doc = ev.result;
      return {
        ...state,
        accuracySummary: doc?.accuracy?.summary ?? state.accuracySummary,
        activePillars: doc?.tests.length ? doc.tests : state.activePillars,
        cancelling: false,
        connectionState: "connected",
        contextSummary: doc?.context?.summary ?? state.contextSummary,
        elapsedS: doc?.elapsedS ?? ev.elapsedS,
        notice: null,
        overallStatus: doc?.overallStatus ?? ev.overallStatus,
        phase: "done",
        result: doc,
        runId: ev.runId || state.runId,
        startedAtMs: null,
        starting: false,
        throughputSummary: doc?.throughput?.summary ?? state.throughputSummary,
      };
    }
    case "cancelled":
      return {
        ...state,
        cancelling: false,
        connectionState: "connected",
        notice: "CANCELLED",
        phase: "cancelled",
        startedAtMs: null,
        starting: false,
      };
    case "error":
      return {
        ...state,
        cancelling: false,
        connectionState: "connected",
        notice: mapErrorCodeToNoticeKind(ev.code),
        phase: "error",
        startedAtMs: null,
        starting: false,
      };
  }
}

export function benchReducer(
  state: BenchDialogState,
  action: BenchAction,
): BenchDialogState {
  switch (action.kind) {
    case "start_pending":
      return { ...state, notice: null, starting: true };
    case "start_accepted":
      return {
        ...INITIAL_BENCH_STATE,
        activePillars: action.pillars,
        phase: "running",
        runId: action.runId,
        startedAtMs: action.nowMs,
      };
    case "attach_empty":
      if (state.starting) return state;
      if (state.phase !== "running") {
        return { ...state, cancelling: false };
      }
      return {
        ...state,
        cancelling: false,
        connectionState: "connected",
        notice: "INTERRUPTED",
        phase: "error",
        startedAtMs: null,
        starting: false,
      };
    case "stream_ended":
      if (state.phase !== "running") {
        return { ...state, cancelling: false, starting: false };
      }
      return {
        ...state,
        cancelling: false,
        connectionState: "connected",
        notice: "INTERRUPTED",
        phase: "error",
        startedAtMs: null,
        starting: false,
      };
    case "cancel_pending":
      return { ...state, cancelling: true };
    case "cancel_done":
      return { ...state, cancelling: false };
    case "connection":
      return { ...state, connectionState: action.state };
    case "notice":
      return {
        ...state,
        cancelling: false,
        connectionState: "connected",
        notice: action.noticeKind,
        phase: state.phase === "running" ? "error" : state.phase,
        startedAtMs: state.phase === "running" ? null : state.startedAtMs,
        starting: false,
      };
    case "event":
      return reduceBenchEvent(state, action.event, action.nowMs);
  }
}
