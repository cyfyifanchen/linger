import { asError } from "@linger/service-kit";

import type { ASREvent, ASRProvider, ASRStream } from "./asr.js";
import { ASREventQueue } from "./event-queue.js";
import {
  SileroSpeechActivityDetector,
  type SpeechActivity,
  type SpeechActivityDetector,
} from "./voice-activity.js";
import { VoiceFailure } from "./voice-failure.js";

const SAMPLE_RATE = 16_000;
const SAMPLES_PER_MS = SAMPLE_RATE / 1_000;
const QUIET_FRAME_SAMPLES = 50 * SAMPLES_PER_MS; // 50 ms = 800 samples
const DEFAULT_PRE_ROLL_MS = 300;
const DEFAULT_FIRST_PARTIAL_MS = 450;
const DEFAULT_PARTIAL_INTERVAL_MS = 700;
const LONG_SEGMENT_PARTIAL_THRESHOLD_MS = 10_000;
const LONG_SEGMENT_PARTIAL_INTERVAL_MS = 1_200;
// Backends whose single-decode latency stays at or below this threshold keep
// fast first-partial captions without risking collisions with short segment
// closes; slower backends scale first-partial delay and cadence upward.
const ADAPTIVE_FAST_DECODE_MS = 250;
const ADAPTIVE_FIRST_PARTIAL_CAP_MS = 1_500;
const ADAPTIVE_PARTIAL_INTERVAL_CAP_MS = 2_500;
const ADAPTIVE_PARTIAL_INTERVAL_MULTIPLIER = 1.5;
const ADAPTIVE_DECODE_EWMA_ALPHA = 0.5;
const ADAPTIVE_SPIKE_RISE_EWMA_ALPHA = 0.35;
const ADAPTIVE_SHORT_CLIP_MAX_MS = 1_800;
const ADAPTIVE_SHORT_CLIP_INITIAL_CAP_MS = 700;
const ADAPTIVE_OUTLIER_INITIAL_CAP_MS = 900;
const ADAPTIVE_OUTLIER_MAX_RATIO = 1.6;
const ADAPTIVE_OUTLIER_MIN_HEADROOM_MS = 250;
const DEFAULT_MAX_SEGMENT_MS = 22_000;
// Dictation keeps segments shorter so incremental partials stay fast on
// CPU-bound single-worker local ASR models instead of re-decoding 15-22 s of
// audio from scratch on every tick.
const DEFAULT_DICTATION_MAX_SEGMENT_MS = 10_000;
// Once a dictation segment has accumulated enough speech, a brief breath pause
// closes it early (without ending the turn) so prior words lock in as a final
// and the next clause starts fresh from 0 s.
const DICTATION_SOFT_CUT_MIN_MS = 5_500;
const DICTATION_SOFT_CUT_PAUSE_MS = 180;
// After a slow partial finishes on a single-worker backend, require a brief
// speech gap before firing the next partial so the worker lock is not pinned at
// 100% utilization when a segment closes.
const MIN_POST_PARTIAL_COOLDOWN_MS = 250;
const MAX_POST_PARTIAL_COOLDOWN_MS = 800;
const DEFAULT_PROGRESS_INTERVAL_MS = 500;
// A short pause closes the segment and decodes it as a final; only a longer
// one ends a dictation turn. Decoding at every breath keeps segments short and
// aligned to phrases, which the local models transcribe far better than a cut
// in the middle of a sentence, without sending half a sentence as a turn.
const DEFAULT_SEGMENT_CLOSE_MS = 400;
/** The pause that ends a local dictation turn when none is configured. */
const DEFAULT_LOCAL_TURN_END_MS = 900;
// A segment needs this much detected speech to be decoded: a lone window of a
// cough or a click is not worth a decode, and Whisper turns such audio into
// invented text.
const MINIMUM_SPEECH_SAMPLES = 3 * 512;
// A long unbroken segment is cut inside its last part, preferring a window the
// detector heard as a pause, so the cut lands between words.
const MAXIMUM_CUT_SEARCH_MS = 8_000;
const RMS_WINDOW_SAMPLES = 512;
const RMS_SPEECH_ONSET_DB = -40;
const RMS_SPEECH_HOLD_DB = -46;
const WARM_UP_SAMPLES = SAMPLE_RATE / 2;
// The speech sidecar answers audio under its noise floor (int16 RMS 150) as
// silence without loading a model, so the warm-up clip is a quiet 440 Hz tone
// at int16 RMS ~700 (-33 dBFS) instead of digital silence.
const WARM_UP_TONE_HZ = 440;
const WARM_UP_TONE_AMPLITUDE = 1_000;
// A partial that fails this many times in a row means the engine is broken,
// not busy; the stream fails instead of waiting for the segment's final.
const MAXIMUM_CONSECUTIVE_PARTIAL_FAILURES = 2;
// Every failure from the local speech path carries this code prefix, so the
// worker and clients can tell a local model failure from a cloud one.
export const LOCAL_ASR_FAILURE_PREFIX = "local_asr_";
// A failure of the model or its engine, which every retry answers the same
// way, carries this longer prefix. The Runtime decides the category once,
// here, and clients word a failure from its prefix alone.
export const LOCAL_ASR_MODEL_FAILURE_PREFIX = "local_asr_model_";
// Computer codes on the transcribe path for a missing or broken localmodels
// tool or speech support. Besides these, every sidecar_ code (the sidecar
// cannot start, or it answers with an error) is a model failure.
const localModelFailureCodes = new Set([
  "local_speech_unsupported",
  "local_voice_asr_unsupported",
  "speech_unsupported",
  "tool_not_installed",
]);

/**
 * Whether a local speech failure comes from the model or its engine, which
 * a retry does not fix, as opposed to an offline Computer, a timeout or the
 * relay, which recover on their own.
 */
export function isLocalModelFailure(error: unknown): error is VoiceFailure {
  return (
    error instanceof VoiceFailure &&
    error.code.startsWith(LOCAL_ASR_MODEL_FAILURE_PREFIX)
  );
}

export interface LocalASRRelayTarget {
  readonly url: string;
  readonly token: string;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
}

export interface LocalASRTranscribeInput {
  readonly wav: Buffer;
  readonly modelId?: string;
  readonly language?: string;
  readonly useGpu?: boolean;
  readonly keepLoadedSeconds?: number;
  readonly partial: boolean;
  readonly signal: AbortSignal;
}

export interface LocalASRTranscribeOutput {
  readonly text: string;
  readonly language?: string;
}

export type LocalASRTranscribeFn = (
  input: LocalASRTranscribeInput,
) => Promise<LocalASRTranscribeOutput>;

export interface LocalASRProviderOptions {
  readonly mode: "chat_dictation" | "hardware_control";
  readonly modelId?: string;
  readonly language?: string;
  readonly useGpu?: boolean;
  readonly keepLoadedSeconds?: number;
  readonly relay?: LocalASRRelayTarget;
  readonly directUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly transcribe?: LocalASRTranscribeFn;
  readonly createVad?: () => Promise<SpeechActivityDetector>;
  /** The pause after speech that closes a segment and decodes it as a final. */
  readonly segmentCloseMs?: number;
  /**
   * Extended pause (ms) required to close a segment when it has accumulated
   * less detected speech than `shortSegmentMaxSpeechMs`, so brief breath pauses
   * after short openings do not split them into low-context isolated clips.
   */
  readonly shortSegmentCloseMs?: number;
  /** Detected speech threshold (ms) below which `shortSegmentCloseMs` applies. */
  readonly shortSegmentMaxSpeechMs?: number;
  /** The pause after speech that ends a dictation turn with utterance_end. */
  readonly turnEndMs?: number;
  /** Delay before the first partial of a new segment fires (adapts upward on slow backends). */
  readonly firstPartialMs?: number;
  /** Upper bound on adaptive first-partial delay (ms). Defaults to 1500 ms. */
  readonly firstPartialCapMs?: number;
  readonly partialIntervalMs?: number;
  /** Upper bound on adaptive partial cadence (ms). Defaults to 2500 ms. */
  readonly partialIntervalCapMs?: number;
  /** Upper bound on post-partial cooldown (ms). Defaults to 800 ms. */
  readonly postPartialCooldownCapMs?: number;
  /**
   * Separates short-clip latency from long finals and clamps upward outlier
   * decode spikes so one slow decode does not stall the next turn's first partial.
   */
  readonly durationAwarePacing?: boolean;
  /** Minimum segment duration (ms) before a brief pause soft-cuts a segment. */
  readonly softCutMinMs?: number;
  /** Pause duration (ms) that triggers a soft-cut once softCutMinMs is reached. */
  readonly softCutPauseMs?: number;
  readonly maxSegmentMs?: number;
  /**
   * When positive, closing a segment without a tail cut reuses the segment's
   * latest completed or in-flight partial as the final whenever at most this
   * many milliseconds of new detected speech arrived after the partial snapshot.
   */
  readonly reusePartialMaxNewSpeechMs?: number;
  /**
   * Skip opening an internal VAD when the caller passes precomputed
   * `SpeechActivity[]` observations to `sendPCM(frame, vadActivities)`.
   */
  readonly externalVad?: boolean;
  readonly preRollMs?: number;
  readonly progressIntervalMs?: number;
  /**
   * Transcribe half a second of a quiet tone when the first stream opens, so
   * the model loads before the first words arrive, engineLoading() reports the
   * load, and a model that cannot load fails every stream at once.
   */
  readonly warmUp?: boolean;
}

function warmUpClip(): Int16Array {
  const clip = new Int16Array(WARM_UP_SAMPLES);
  for (let i = 0; i < clip.length; i += 1) {
    clip[i] = Math.round(
      WARM_UP_TONE_AMPLITUDE *
        Math.sin((2 * Math.PI * WARM_UP_TONE_HZ * i) / SAMPLE_RATE),
    );
  }
  return clip;
}

/** Encodes mono 16-bit signed little-endian PCM into a standard RIFF/WAVE buffer. */
export function encodePcm16Wav(
  samples: Int16Array,
  sampleRate = SAMPLE_RATE,
): Buffer {
  const dataByteLength = samples.length * 2;
  const buffer = Buffer.allocUnsafe(44 + dataByteLength);
  buffer.write("RIFF", 0, 4, "ascii");
  buffer.writeUInt32LE(36 + dataByteLength, 4);
  buffer.write("WAVE", 8, 4, "ascii");
  buffer.write("fmt ", 12, 4, "ascii");
  buffer.writeUInt32LE(16, 16); // PCM fmt chunk size
  buffer.writeUInt16LE(1, 20); // PCM linear quantization
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buffer.writeUInt16LE(2, 32); // block align
  buffer.writeUInt16LE(16, 34); // bits per sample
  buffer.write("data", 36, 4, "ascii");
  buffer.writeUInt32LE(dataByteLength, 40);
  for (let index = 0; index < samples.length; index += 1) {
    buffer.writeInt16LE(samples[index]!, 44 + index * 2);
  }
  return buffer;
}

/** Energy-based fallback VAD used when native Silero is unavailable. */
export class RmsSpeechActivityDetector implements SpeechActivityDetector {
  private readonly window = new Int16Array(RMS_WINDOW_SAMPLES);
  private pending = 0;
  private throughSample = 0;
  private speech = false;
  private closed = false;

  async pushPCM(frame: Int16Array): Promise<SpeechActivity[]> {
    if (this.closed) throw new Error("Local ASR VAD is closed");
    const activities: SpeechActivity[] = [];
    let offset = 0;
    while (offset < frame.length) {
      const count = Math.min(
        frame.length - offset,
        this.window.length - this.pending,
      );
      this.window.set(frame.subarray(offset, offset + count), this.pending);
      this.pending += count;
      offset += count;
      if (this.pending < this.window.length) continue;
      const db = windowLevelDb(this.window);
      this.speech =
        db >= (this.speech ? RMS_SPEECH_HOLD_DB : RMS_SPEECH_ONSET_DB);
      this.throughSample += this.window.length;
      activities.push({
        throughSample: this.throughSample,
        speech: this.speech,
        levelDb: db,
      });
      this.pending = 0;
    }
    return activities;
  }

  close(): void {
    this.closed = true;
    this.window.fill(0);
  }
}

/**
 * Streams 16 kHz mono PCM through local VAD segmentation and relays WAV
 * segments to either the Runner Gateway internal transcribe endpoint or a
 * direct OpenAI-compatible local speech sidecar.
 */
export class LocalASRProvider implements ASRProvider {
  private readonly transcribeFn: LocalASRTranscribeFn;
  private warmup?: Promise<void>;
  private loading = false;
  private loadFailure?: VoiceFailure;
  private warmupAttempt = 0;

  constructor(private readonly options: LocalASRProviderOptions) {
    if (options.transcribe) {
      this.transcribeFn = options.transcribe;
    } else if (options.relay) {
      this.transcribeFn = createRelayTranscribe(
        options.relay,
        options.fetchImpl ?? fetch,
      );
    } else if (options.directUrl) {
      this.transcribeFn = createDirectTranscribe(
        options.directUrl,
        options.fetchImpl ?? fetch,
      );
    } else {
      throw new Error(
        "LocalASRProvider requires a relay target, directUrl, or transcribe function",
      );
    }
  }

  /** Resolves promptly without waiting for a cold local speech model load. */
  async open(signal: AbortSignal): Promise<ASRStream> {
    signal.throwIfAborted();
    if (this.loadFailure) throw this.loadFailure;
    const warmup = this.warmUp(signal);
    const vad =
      this.options.externalVad && !this.options.createVad
        ? undefined
        : await openVad(this.options.createVad);
    if (signal.aborted) {
      vad?.close();
      signal.throwIfAborted();
    }
    return new LocalASRStream(
      this.options,
      this.transcribeFn,
      vad,
      signal,
      warmup,
    );
  }

  engineLoading(): boolean {
    return this.loading;
  }

  engineSettled(): Promise<void> {
    return (this.warmup ?? Promise.resolve()).catch(() => undefined);
  }

  private warmUp(signal: AbortSignal): Promise<void> {
    if (!this.options.warmUp) return Promise.resolve();
    if (this.warmup) return this.warmup;
    this.loading = true;
    const attempt = (this.warmupAttempt += 1);
    const warmup = this.loadModel(signal).finally(() => {
      if (this.warmupAttempt === attempt) this.loading = false;
    });
    this.warmup = warmup;
    warmup.catch(() => undefined);
    return warmup;
  }

  private async loadModel(signal: AbortSignal): Promise<void> {
    try {
      await this.transcribeFn({
        wav: encodePcm16Wav(warmUpClip()),
        modelId: this.options.modelId,
        language: this.options.language,
        useGpu: this.options.useGpu,
        keepLoadedSeconds: this.options.keepLoadedSeconds,
        partial: true,
        signal,
      });
    } catch (error) {
      // An abandoned consumer, an offline Computer or a timeout says nothing
      // about the model: streams carry on, and the next open loads again.
      if (signal.aborted || !isLocalModelFailure(error)) {
        this.warmup = undefined;
        return;
      }
      // A model that cannot load does not recover by retrying the stream:
      // the sidecar already retried, and it now answers every request with
      // the same failure.
      this.loadFailure = new VoiceFailure(error.code, error.message, {
        cause: error,
      });
      throw this.loadFailure;
    }
  }
}

function localCode(code: string | undefined, status: number): string {
  if (!code) return `${LOCAL_ASR_FAILURE_PREFIX}http_${status}`;
  if (code.startsWith(LOCAL_ASR_FAILURE_PREFIX)) return code;
  return code.startsWith("sidecar_") || localModelFailureCodes.has(code)
    ? `${LOCAL_ASR_MODEL_FAILURE_PREFIX}${code}`
    : `${LOCAL_ASR_FAILURE_PREFIX}${code}`;
}

interface ActivePartialTrack {
  readonly segmentId: number;
  readonly snapshotEndSample: number;
  readonly snapshotSpeechSamples: number;
  promise: Promise<LocalASRTranscribeOutput | undefined>;
  result?: LocalASRTranscribeOutput;
  settled: boolean;
}

class LocalASRStream implements ASRStream {
  private readonly queue = new ASREventQueue();
  private readonly controller = new AbortController();
  private readonly onCallerAbort: () => void;
  private readonly segmentCloseSamples: number;
  private readonly shortSegmentCloseSamples: number;
  private readonly shortSegmentMaxSpeechSamples: number;
  private readonly turnEndSamples: number;
  private readonly baseFirstPartialSamples: number;
  private readonly firstPartialCapMs: number;
  private readonly partialIntervalSamples: number;
  private readonly partialIntervalCapMs: number;
  private readonly postPartialCooldownCapMs: number;
  private readonly adaptivePartialPacing: boolean;
  private readonly durationAwarePacing: boolean;
  private readonly maxSegmentSamples: number;
  private readonly softCutMinSamples: number;
  private readonly softCutPauseSamples: number;
  private readonly reusePartialMaxNewSpeechSamples: number;
  private readonly preRollSamples: number;
  private readonly progressIntervalMs: number;

  private vadPendingChunks: Int16Array[] = [];
  private vadPendingLength = 0;
  private vadConsumedSamples = 0;
  private processedSamples = 0;
  private committedThroughSample = 0;

  private preRollChunks: Int16Array[] = [];
  private preRollLength = 0;
  private preRollStartSample = 0;

  private inSpeech = false;
  private segmentId = 0;
  private finalizedSegmentId = 0;
  private discardGeneration = 0;
  private segmentStartSample = 0;
  private segmentChunks: Int16Array[] = [];
  private segmentSampleCount = 0;
  private segmentSpeechSamples = 0;
  // One entry per detector window of the active segment, by its end offset
  // within the segment, for choosing where a long segment is cut.
  private segmentWindows: SegmentWindow[] = [];
  private trailingSilenceSamples = 0;
  private lastSpeechEndSample = 0;
  // A dictation segment closed since the last utterance_end, so the turn ends
  // once the pause reaches turnEndSamples.
  private turnOpen = false;
  private segmentPartialDispatched = false;
  private lastPartialSample = 0;
  private lastPartialEndMs?: number;
  private partialToken = 0;
  private partialFailures = 0;
  private partialInFlight?: Promise<LocalASRTranscribeOutput | undefined>;
  private partialSegmentId?: number;
  private partialController?: AbortController;
  private finalController?: AbortController;
  private lastPartialTrack?: ActivePartialTrack;
  private pendingFinals = 0;
  private readonly closedSegmentEndMs = new Map<number, number>();
  private readonly emittedPartialEndMsBySegment = new Map<number, number>();
  private warmupSettled: boolean;
  private observedDecodeMs?: number;
  private observedShortDecodeMs?: number;

  private maxFinalEndMs = 0;
  private lastProgressMs = -1;
  private serialOps: Promise<void> = Promise.resolve();
  private finishing = false;
  private closed = false;
  private failure?: unknown;
  private finishTask?: Promise<void>;

  constructor(
    private readonly options: LocalASRProviderOptions,
    private readonly transcribeFn: LocalASRTranscribeFn,
    private readonly vad: SpeechActivityDetector | undefined,
    private readonly callerSignal: AbortSignal,
    warmup: Promise<void> = Promise.resolve(),
  ) {
    this.warmupSettled = !options.warmUp;
    void warmup
      .catch((error: unknown) => this.failWith(error))
      .finally(() => {
        this.warmupSettled = true;
      });
    this.segmentCloseSamples = Math.max(
      RMS_WINDOW_SAMPLES,
      Math.round(
        (options.segmentCloseMs ?? DEFAULT_SEGMENT_CLOSE_MS) * SAMPLES_PER_MS,
      ),
    );
    this.turnEndSamples = Math.max(
      this.segmentCloseSamples,
      Math.round(
        (options.turnEndMs ?? DEFAULT_LOCAL_TURN_END_MS) * SAMPLES_PER_MS,
      ),
    );
    this.shortSegmentMaxSpeechSamples =
      options.shortSegmentMaxSpeechMs !== undefined &&
      options.shortSegmentMaxSpeechMs > 0
        ? Math.round(options.shortSegmentMaxSpeechMs * SAMPLES_PER_MS)
        : 0;
    this.shortSegmentCloseSamples =
      this.shortSegmentMaxSpeechSamples > 0 &&
      options.shortSegmentCloseMs !== undefined &&
      options.shortSegmentCloseMs > 0
        ? Math.min(
            this.turnEndSamples,
            Math.max(
              this.segmentCloseSamples,
              Math.round(options.shortSegmentCloseMs * SAMPLES_PER_MS),
            ),
          )
        : this.segmentCloseSamples;
    this.partialIntervalSamples = Math.max(
      RMS_WINDOW_SAMPLES,
      Math.round(
        (options.partialIntervalMs ?? DEFAULT_PARTIAL_INTERVAL_MS) *
          SAMPLES_PER_MS,
      ),
    );
    this.adaptivePartialPacing =
      options.partialIntervalMs === undefined ||
      options.firstPartialMs !== undefined;
    this.durationAwarePacing = options.durationAwarePacing === true;
    this.firstPartialCapMs = Math.max(
      1,
      options.firstPartialCapMs ?? ADAPTIVE_FIRST_PARTIAL_CAP_MS,
    );
    this.partialIntervalCapMs = Math.max(
      1,
      options.partialIntervalCapMs ?? ADAPTIVE_PARTIAL_INTERVAL_CAP_MS,
    );
    this.postPartialCooldownCapMs = Math.max(
      0,
      options.postPartialCooldownCapMs ?? MAX_POST_PARTIAL_COOLDOWN_MS,
    );
    this.baseFirstPartialSamples =
      options.firstPartialMs !== undefined
        ? Math.min(
            this.partialIntervalSamples,
            Math.max(
              RMS_WINDOW_SAMPLES,
              Math.round(options.firstPartialMs * SAMPLES_PER_MS),
            ),
          )
        : options.partialIntervalMs === undefined
          ? Math.min(
              this.partialIntervalSamples,
              DEFAULT_FIRST_PARTIAL_MS * SAMPLES_PER_MS,
            )
          : this.partialIntervalSamples;
    const defaultMaxSegmentMs =
      options.mode === "chat_dictation"
        ? DEFAULT_DICTATION_MAX_SEGMENT_MS
        : DEFAULT_MAX_SEGMENT_MS;
    this.maxSegmentSamples = Math.max(
      QUIET_FRAME_SAMPLES * 4,
      Math.round(
        (options.maxSegmentMs ?? defaultMaxSegmentMs) * SAMPLES_PER_MS,
      ),
    );
    this.softCutMinSamples =
      options.softCutMinMs !== undefined
        ? Math.min(
            this.maxSegmentSamples,
            Math.max(0, Math.round(options.softCutMinMs * SAMPLES_PER_MS)),
          )
        : options.mode === "chat_dictation" &&
            options.maxSegmentMs === undefined
          ? Math.min(
              this.maxSegmentSamples,
              Math.round(DICTATION_SOFT_CUT_MIN_MS * SAMPLES_PER_MS),
            )
          : 0;
    this.softCutPauseSamples = Math.min(
      this.segmentCloseSamples,
      Math.max(
        RMS_WINDOW_SAMPLES,
        Math.round(
          (options.softCutPauseMs ?? DICTATION_SOFT_CUT_PAUSE_MS) *
            SAMPLES_PER_MS,
        ),
      ),
    );
    this.reusePartialMaxNewSpeechSamples =
      options.reusePartialMaxNewSpeechMs !== undefined &&
      options.reusePartialMaxNewSpeechMs > 0
        ? Math.round(options.reusePartialMaxNewSpeechMs * SAMPLES_PER_MS)
        : 0;
    this.preRollSamples = Math.max(
      0,
      Math.round((options.preRollMs ?? DEFAULT_PRE_ROLL_MS) * SAMPLES_PER_MS),
    );
    this.progressIntervalMs = Math.max(
      50,
      options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS,
    );
    this.onCallerAbort = () => {
      this.controller.abort(callerSignal.reason);
    };
    callerSignal.addEventListener("abort", this.onCallerAbort, { once: true });
  }

  async sendPCM(
    frame: Int16Array,
    vadActivities?: readonly SpeechActivity[],
  ): Promise<void> {
    if (this.closed || this.finishing) {
      throw new Error("Local ASR stream is closed");
    }
    if (this.failure) throw asError(this.failure);
    this.controller.signal.throwIfAborted();
    if (frame.length === 0) return;

    const copy = frame.slice();
    this.vadPendingChunks.push(copy);
    this.vadPendingLength += copy.length;

    let activities: readonly SpeechActivity[];
    if (vadActivities !== undefined) {
      activities = vadActivities;
    } else if (this.vad) {
      activities = await this.vad.pushPCM(copy);
    } else {
      throw new Error(
        "Local ASR stream with externalVad requires vadActivities",
      );
    }
    for (const activity of activities) {
      const count = Math.min(
        this.vadPendingLength,
        activity.throughSample - this.vadConsumedSamples,
      );
      if (count <= 0) continue;
      const windowSamples = this.takeVadPending(count);
      const windowStartSample = this.vadConsumedSamples;
      const windowEndSample = windowStartSample + count;
      this.vadConsumedSamples = windowEndSample;
      this.processedSamples = windowEndSample;
      this.handleVadWindow(
        windowSamples,
        windowStartSample,
        windowEndSample,
        activity,
      );
    }
  }

  get belowDecodeThresholdAfterPause(): boolean {
    // Allow a full minimum speech window for a weak onset to resume. Preserve
    // the segment and pre-roll so another window can still complete the word.
    return (
      this.inSpeech &&
      !this.turnOpen &&
      this.pendingFinals === 0 &&
      this.segmentSpeechSamples < MINIMUM_SPEECH_SAMPLES &&
      this.trailingSilenceSamples >= MINIMUM_SPEECH_SAMPLES
    );
  }

  async finalize(): Promise<void> {
    if (this.closed || this.finishing) return;
    if (this.failure) throw asError(this.failure);
    this.controller.signal.throwIfAborted();

    this.flushVadPendingIntoActiveSegment();
    if (this.inSpeech && this.segmentSampleCount > 0) {
      this.closeActiveSegment(this.processedSamples, {
        emitUtteranceEnd: false,
      });
    } else if (this.pendingFinals === 0) {
      this.abortPartial();
    }
    // A manual commit ends the turn with finalization_ack, not utterance_end.
    this.turnOpen = false;
    const targetSample = this.processedSamples;
    const generation = this.discardGeneration;
    void this.enqueueSerial(async () => {
      if (this.closed || this.discardGeneration !== generation) return;
      this.committedThroughSample = Math.max(
        this.committedThroughSample,
        targetSample,
      );
      if (this.options.mode === "chat_dictation") {
        const endMs = Math.max(samplesToMs(targetSample), this.maxFinalEndMs);
        this.queue.push({
          kind: "finalization_ack",
          startOffsetMs: endMs,
          endOffsetMs: endMs,
        });
      }
    }).catch(() => undefined);
  }

  discardPending(): void {
    if (this.closed || this.finishing) return;
    this.discardGeneration += 1;
    this.abortPartial();
    this.abortInFlightFinal();
    this.lastPartialTrack = undefined;
    this.closedSegmentEndMs.clear();
    this.emittedPartialEndMsBySegment.clear();
    this.inSpeech = false;
    this.turnOpen = false;
    this.segmentId += 1;
    this.finalizedSegmentId = Math.max(this.finalizedSegmentId, this.segmentId);
    this.segmentChunks = [];
    this.segmentSampleCount = 0;
    this.segmentSpeechSamples = 0;
    this.segmentWindows = [];
    this.trailingSilenceSamples = 0;
    this.segmentPartialDispatched = false;
    this.lastPartialEndMs = undefined;
    this.clearPreRoll();
    this.committedThroughSample = Math.max(
      this.committedThroughSample,
      this.processedSamples,
    );
  }

  finish(): Promise<void> {
    if (this.finishTask) return this.finishTask;
    this.finishing = true;
    this.finishTask = (async () => {
      if (this.closed) return;
      this.abortPartial();
      this.flushVadPendingIntoActiveSegment();
      if (this.inSpeech && this.segmentSampleCount > 0) {
        this.closeActiveSegment(this.processedSamples, {
          emitUtteranceEnd: false,
        });
      }
      const finalSample = this.processedSamples;
      const done = this.enqueueSerial(async () => {
        this.committedThroughSample = Math.max(
          this.committedThroughSample,
          finalSample,
        );
        const finalMs = Math.max(samplesToMs(finalSample), this.maxFinalEndMs);
        if (finalMs > this.lastProgressMs) {
          this.queue.push({
            kind: "progress",
            startOffsetMs: 0,
            endOffsetMs: finalMs,
            committedThroughMs: finalMs,
          });
          this.lastProgressMs = finalMs;
        }
        this.queue.end();
      });
      await done;
    })();
    return this.finishTask;
  }

  events(): AsyncIterable<ASREvent> {
    return this.queue.events();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.abortPartial();
    this.abortInFlightFinal();
    this.lastPartialTrack = undefined;
    this.closedSegmentEndMs.clear();
    this.emittedPartialEndMsBySegment.clear();
    this.pendingFinals = 0;
    this.callerSignal.removeEventListener("abort", this.onCallerAbort);
    this.controller.abort();
    this.vad?.close();
    this.queue.end();
  }

  private handleVadWindow(
    windowSamples: Int16Array,
    windowStartSample: number,
    windowEndSample: number,
    activity: SpeechActivity,
  ): void {
    const { speech } = activity;
    if (speech) this.lastSpeechEndSample = windowEndSample;
    if (!this.inSpeech) {
      this.appendPreRoll(windowSamples, windowStartSample);
      if (speech) {
        const segmentStart = Math.max(
          this.committedThroughSample,
          this.preRollStartSample,
        );
        const initialSamples = this.slicePreRollFrom(segmentStart);
        this.inSpeech = true;
        this.segmentId += 1;
        this.segmentStartSample = segmentStart;
        this.segmentChunks = initialSamples.length > 0 ? [initialSamples] : [];
        this.segmentSampleCount = initialSamples.length;
        this.segmentSpeechSamples = windowSamples.length;
        const preRollLength = Math.max(
          0,
          initialSamples.length - windowSamples.length,
        );
        this.segmentWindows = [
          ...(preRollLength > 0
            ? [
                {
                  endOffset: preRollLength,
                  speech: false,
                  levelDb: activity.levelDb,
                },
              ]
            : []),
          {
            endOffset: initialSamples.length,
            speech: true,
            levelDb: activity.levelDb,
          },
        ];
        this.trailingSilenceSamples = 0;
        this.segmentPartialDispatched = false;
        this.lastPartialTrack = undefined;
        this.lastPartialSample = windowEndSample;
        this.lastPartialEndMs = undefined;
        this.clearPreRoll();
        return;
      }
      if (
        this.turnOpen &&
        windowEndSample - this.lastSpeechEndSample >= this.turnEndSamples
      ) {
        this.turnOpen = false;
        this.endTurn(windowEndSample);
      }
      // Keep the pre-roll uncommitted: the detector reports an onset a window
      // or more after the word began, and the segment that starts then must
      // still be able to take the audio before it.
      this.committedThroughSample = Math.max(
        this.committedThroughSample,
        windowEndSample - this.preRollSamples,
      );
      const committedMs = samplesToMs(this.committedThroughSample);
      if (this.progressDue(committedMs)) {
        // Behind any final still decoding, so coverage never moves back.
        void this.enqueueSerial(async () => {
          if (!this.progressDue(committedMs)) return;
          this.lastProgressMs = committedMs;
          this.queue.push({
            kind: "progress",
            startOffsetMs: 0,
            endOffsetMs: committedMs,
            committedThroughMs: committedMs,
          });
        }).catch(() => undefined);
      }
      return;
    }

    // Active speech segment: keep committedThroughMs pinned at segmentStartMs.
    this.segmentChunks.push(windowSamples);
    this.segmentSampleCount += windowSamples.length;
    this.segmentWindows.push({
      endOffset: this.segmentSampleCount,
      speech,
      levelDb: activity.levelDb,
    });
    if (speech) {
      this.trailingSilenceSamples = 0;
      this.segmentSpeechSamples += windowSamples.length;
    } else {
      this.trailingSilenceSamples += windowSamples.length;
    }

    const effectiveSegmentCloseSamples =
      this.shortSegmentCloseSamples > this.segmentCloseSamples &&
      this.segmentSpeechSamples < this.shortSegmentMaxSpeechSamples
        ? this.shortSegmentCloseSamples
        : this.segmentCloseSamples;
    if (this.trailingSilenceSamples >= effectiveSegmentCloseSamples) {
      const endsTurn =
        this.options.mode === "chat_dictation" &&
        this.trailingSilenceSamples >= this.turnEndSamples;
      this.closeActiveSegment(windowEndSample, { emitUtteranceEnd: endsTurn });
      return;
    }

    if (
      this.softCutMinSamples > 0 &&
      this.segmentSampleCount >= this.softCutMinSamples &&
      this.trailingSilenceSamples >= this.softCutPauseSamples &&
      this.segmentSpeechSamples >= MINIMUM_SPEECH_SAMPLES
    ) {
      this.closeActiveSegment(windowEndSample, { emitUtteranceEnd: false });
      return;
    }

    if (this.segmentSampleCount >= this.maxSegmentSamples) {
      const merged = concatInt16(this.segmentChunks, this.segmentSampleCount);
      const cutOffset = findCutOffset(merged, this.segmentWindows);
      const head = merged.subarray(0, cutOffset);
      const tail = merged.subarray(cutOffset);
      const cutSample = this.segmentStartSample + cutOffset;
      const tailWindows = this.segmentWindows
        .filter((window) => window.endOffset > cutOffset)
        .map((window) => ({
          ...window,
          endOffset: window.endOffset - cutOffset,
        }));
      this.closeActiveSegmentWithBuffer(
        this.segmentStartSample,
        cutSample,
        head.slice(),
        {
          emitUtteranceEnd: false,
          speechSamples: speechSamplesBefore(this.segmentWindows, cutOffset),
          carryTail: tail.slice(),
          carryTailWindows: tailWindows,
          windowEndSample,
        },
      );
      return;
    }

    // Only dispatch partials while new speech is arriving so trailing silence
    // before segment close never triggers a wasted partial that blocks the
    // final decode on a single-worker backend. Keeping lastPartialSample
    // unadvanced lets an overdue partial fire immediately if speech resumes.
    const requiredElapsedSamples = this.segmentPartialDispatched
      ? this.effectivePartialIntervalSamples()
      : this.effectiveFirstPartialSamples();
    if (
      speech &&
      this.segmentSpeechSamples >= MINIMUM_SPEECH_SAMPLES &&
      windowEndSample - this.lastPartialSample >= requiredElapsedSamples &&
      this.schedulePartial(windowEndSample)
    ) {
      this.segmentPartialDispatched = true;
      this.lastPartialSample = windowEndSample;
    }
  }

  private recordDecodeLatency(
    startedAtMs: number,
    startedUncontendedAfterWarmup: boolean,
    audioMs: number,
  ): void {
    if (!startedUncontendedAfterWarmup) return;
    const elapsedMs = Math.max(0, Date.now() - startedAtMs);
    if (!this.durationAwarePacing) {
      this.observedDecodeMs =
        this.observedDecodeMs === undefined
          ? elapsedMs
          : Math.round(
              this.observedDecodeMs * (1 - ADAPTIVE_DECODE_EWMA_ALPHA) +
                elapsedMs * ADAPTIVE_DECODE_EWMA_ALPHA,
            );
      return;
    }
    this.observedDecodeMs = updateOutlierResistantEwma(
      this.observedDecodeMs,
      elapsedMs,
      ADAPTIVE_OUTLIER_INITIAL_CAP_MS,
    );
    if (audioMs <= ADAPTIVE_SHORT_CLIP_MAX_MS) {
      this.observedShortDecodeMs = updateOutlierResistantEwma(
        this.observedShortDecodeMs,
        elapsedMs,
        ADAPTIVE_SHORT_CLIP_INITIAL_CAP_MS,
      );
    } else if (this.observedShortDecodeMs === undefined) {
      // Seed short-clip latency proportionally from an initial long decode so
      // long finals never inflate the next turn's short first-partial delay.
      const scaledShortMs = Math.round(
        elapsedMs * (1_000 / Math.max(1_000, audioMs)),
      );
      this.observedShortDecodeMs = Math.min(
        scaledShortMs,
        ADAPTIVE_SHORT_CLIP_INITIAL_CAP_MS,
      );
    }
  }

  private effectiveFirstPartialSamples(): number {
    const observedMs = this.durationAwarePacing
      ? (this.observedShortDecodeMs ?? this.observedDecodeMs)
      : this.observedDecodeMs;
    if (
      !this.adaptivePartialPacing ||
      observedMs === undefined ||
      observedMs <= ADAPTIVE_FAST_DECODE_MS
    ) {
      return this.baseFirstPartialSamples;
    }
    const baseFirstMs = samplesToMs(this.baseFirstPartialSamples);
    const intervalMs = samplesToMs(this.effectivePartialIntervalSamples());
    const extraMs = observedMs - ADAPTIVE_FAST_DECODE_MS;
    const capMs = Math.min(
      intervalMs,
      Math.max(baseFirstMs, this.firstPartialCapMs),
    );
    const targetMs = Math.min(capMs, baseFirstMs + extraMs);
    return Math.round(targetMs * SAMPLES_PER_MS);
  }

  private effectivePartialIntervalSamples(): number {
    let intervalSamples = this.partialIntervalSamples;
    if (
      this.adaptivePartialPacing &&
      this.segmentSampleCount >=
        LONG_SEGMENT_PARTIAL_THRESHOLD_MS * SAMPLES_PER_MS
    ) {
      intervalSamples = Math.max(
        intervalSamples,
        LONG_SEGMENT_PARTIAL_INTERVAL_MS * SAMPLES_PER_MS,
      );
    }
    if (
      this.adaptivePartialPacing &&
      this.observedDecodeMs !== undefined &&
      this.observedDecodeMs > ADAPTIVE_FAST_DECODE_MS
    ) {
      const adaptiveMs = Math.min(
        this.partialIntervalCapMs,
        Math.round(
          this.observedDecodeMs * ADAPTIVE_PARTIAL_INTERVAL_MULTIPLIER,
        ),
      );
      intervalSamples = Math.max(
        intervalSamples,
        Math.round(adaptiveMs * SAMPLES_PER_MS),
      );
    }
    return intervalSamples;
  }

  private progressDue(committedMs: number): boolean {
    return this.lastProgressMs < 0
      ? committedMs >= this.progressIntervalMs
      : committedMs - this.lastProgressMs >= this.progressIntervalMs;
  }

  private endTurn(endSample: number): void {
    const endMs = samplesToMs(endSample);
    void this.enqueueSerial(async () => {
      const utteranceEndMs = Math.max(endMs, this.maxFinalEndMs);
      this.queue.push({
        kind: "utterance_end",
        startOffsetMs: utteranceEndMs,
        endOffsetMs: utteranceEndMs,
      });
    }).catch(() => undefined);
  }

  private abortPartial(): void {
    this.partialToken += 1;
    this.partialInFlight = undefined;
    this.partialSegmentId = undefined;
    this.partialController?.abort();
    this.partialController = undefined;
  }

  private abortInFlightFinal(): void {
    this.finalController?.abort();
    this.finalController = undefined;
  }

  private abortPartialThroughSegment(segmentId: number): void {
    if (
      this.partialSegmentId !== undefined &&
      this.partialSegmentId <= segmentId
    ) {
      this.abortPartial();
    }
  }

  private schedulePartial(snapshotEndSample: number): boolean {
    // At most one partial decode in flight; skip ticks while final decodes are
    // queued so live captions never starve final transcription on a single-worker
    // local speech sidecar, without advancing lastPartialSample so a partial
    // dispatches immediately once the final settles.
    if (
      this.partialInFlight ||
      this.pendingFinals > 0 ||
      this.closed ||
      this.finishing
    )
      return false;
    const activeSegmentId = this.segmentId;
    const generation = this.discardGeneration;
    const segStartSample = this.segmentStartSample;
    const segStartMs = samplesToMs(segStartSample);
    const snapshotEndMs = samplesToMs(snapshotEndSample);
    const snapshotSpeechSamples = this.segmentSpeechSamples;
    const pcmSnapshot = concatInt16(
      this.segmentChunks,
      this.segmentSampleCount,
    );
    const snapshotAudioMs = samplesToMs(pcmSnapshot.length);
    const wav = encodePcm16Wav(pcmSnapshot);

    const token = ++this.partialToken;
    const startedAtMs = Date.now();
    const measureLatency = this.warmupSettled;
    const partialController = new AbortController();
    this.partialController = partialController;
    this.partialSegmentId = activeSegmentId;
    const partialSignal = AbortSignal.any([
      this.controller.signal,
      partialController.signal,
    ]);
    const track: ActivePartialTrack = {
      segmentId: activeSegmentId,
      snapshotEndSample,
      snapshotSpeechSamples,
      promise: Promise.resolve(undefined),
      settled: false,
    };
    const partialPromise: Promise<LocalASRTranscribeOutput | undefined> =
      (async () => {
        try {
          const result = await this.transcribeFn({
            wav,
            modelId: this.options.modelId,
            language: this.options.language,
            useGpu: this.options.useGpu,
            keepLoadedSeconds: this.options.keepLoadedSeconds,
            partial: true,
            signal: partialSignal,
          });
          this.recordDecodeLatency(
            startedAtMs,
            measureLatency,
            snapshotAudioMs,
          );
          this.partialFailures = 0;
          if (
            this.closed ||
            this.finishing ||
            this.discardGeneration !== generation ||
            activeSegmentId <= this.finalizedSegmentId
          ) {
            return undefined;
          }
          const text = result.text.trim();
          if (!text) return undefined;
          const outcome: LocalASRTranscribeOutput = {
            text,
            ...(result.language ? { language: result.language } : {}),
          };
          track.result = outcome;
          let endMs: number;
          if (this.inSpeech && this.segmentId === activeSegmentId) {
            endMs = Math.max(snapshotEndMs, this.lastPartialEndMs ?? 0);
            this.lastPartialEndMs = endMs;
          } else {
            // The segment closed while this non-preemptible partial was already
            // decoding; keep its caption visible until the queued final lands.
            const closedEndMs = this.closedSegmentEndMs.get(activeSegmentId);
            if (closedEndMs === undefined) return outcome;
            endMs = Math.max(segStartMs, Math.min(snapshotEndMs, closedEndMs));
            if (endMs <= this.maxFinalEndMs) return outcome;
            this.emittedPartialEndMsBySegment.set(
              activeSegmentId,
              Math.max(
                this.emittedPartialEndMsBySegment.get(activeSegmentId) ?? 0,
                endMs,
              ),
            );
          }
          this.queue.push({
            kind: "partial",
            startOffsetMs: segStartMs,
            endOffsetMs: endMs,
            committedThroughMs: Math.max(segStartMs, this.maxFinalEndMs),
            ...outcome,
          });
          return outcome;
        } catch (error) {
          // One failed partial is not fatal: the segment's final still runs.
          // Repeated model failures mean the engine is down, and waiting for
          // the final would keep the person talking into nothing for up to a
          // whole segment. An offline Computer or a timeout may recover.
          if (
            this.controller.signal.aborted ||
            partialSignal.aborted ||
            this.discardGeneration !== generation ||
            activeSegmentId <= this.finalizedSegmentId ||
            !isLocalModelFailure(error)
          )
            return undefined;
          this.partialFailures += 1;
          if (this.partialFailures >= MAXIMUM_CONSECUTIVE_PARTIAL_FAILURES)
            this.failWith(error);
          return undefined;
        } finally {
          track.settled = true;
          const elapsedMs = Date.now() - startedAtMs;
          const minCooldownMs = Math.min(
            MIN_POST_PARTIAL_COOLDOWN_MS,
            this.postPartialCooldownCapMs,
          );
          if (
            this.inSpeech &&
            this.segmentId === activeSegmentId &&
            this.processedSamples > snapshotEndSample &&
            this.postPartialCooldownCapMs > 0 &&
            elapsedMs >= minCooldownMs
          ) {
            const cooldownMs = Math.min(
              this.postPartialCooldownCapMs,
              Math.max(minCooldownMs, Math.round(elapsedMs * 0.45)),
            );
            const intervalSamples = this.effectivePartialIntervalSamples();
            const minNextLastPartial =
              this.processedSamples -
              Math.max(
                0,
                intervalSamples - Math.round(cooldownMs * SAMPLES_PER_MS),
              );
            if (minNextLastPartial > this.lastPartialSample) {
              this.lastPartialSample = minNextLastPartial;
            }
          }
          if (this.partialToken === token) {
            this.partialInFlight = undefined;
            this.partialSegmentId = undefined;
            if (this.partialController === partialController) {
              this.partialController = undefined;
            }
          }
        }
      })();
    track.promise = partialPromise;
    this.partialInFlight = partialPromise;
    this.lastPartialTrack = track;
    return true;
  }

  private closeActiveSegment(
    endSample: number,
    options: { readonly emitUtteranceEnd: boolean },
  ): void {
    const pcm = concatInt16(this.segmentChunks, this.segmentSampleCount);
    this.closeActiveSegmentWithBuffer(this.segmentStartSample, endSample, pcm, {
      ...options,
      speechSamples: this.segmentSpeechSamples,
    });
  }

  private closeActiveSegmentWithBuffer(
    segStartSample: number,
    endSample: number,
    pcm: Int16Array,
    options: {
      readonly emitUtteranceEnd: boolean;
      readonly speechSamples: number;
      readonly carryTail?: Int16Array;
      readonly carryTailWindows?: SegmentWindow[];
      readonly windowEndSample?: number;
    },
  ): void {
    // Keep any in-flight partial for this segment alive until its final lands:
    // local ONNX backends cannot preempt an active decode mid-flight, so
    // aborting here only discards paid-for captions while leaving the worker
    // locked. Any partial still hanging after the final settles is aborted then.
    const closingSegmentId = this.segmentId;
    // Audio without enough detected speech is never decoded: its range only
    // advances coverage, and the turn it closes ends as it would have.
    const decode = options.speechSamples >= MINIMUM_SPEECH_SAMPLES;
    const turnHasSpeech = decode || this.turnOpen;
    const emitUtteranceEnd = options.emitUtteranceEnd && turnHasSpeech;
    if (this.options.mode === "chat_dictation") {
      this.turnOpen = !options.emitUtteranceEnd && turnHasSpeech;
    }
    const capturedPartialEndMs = this.lastPartialEndMs;
    const candidatePartial =
      decode &&
      this.reusePartialMaxNewSpeechSamples > 0 &&
      !options.carryTail &&
      this.lastPartialTrack?.segmentId === closingSegmentId &&
      this.lastPartialTrack.snapshotEndSample <= endSample &&
      options.speechSamples - this.lastPartialTrack.snapshotSpeechSamples <=
        this.reusePartialMaxNewSpeechSamples
        ? this.lastPartialTrack
        : undefined;
    this.lastPartialTrack = undefined;
    const endMs = samplesToMs(endSample);
    this.closedSegmentEndMs.set(closingSegmentId, endMs);
    let carriedPartialEndMs: number | undefined;
    let partialForThisSegment = capturedPartialEndMs;

    if (options.carryTail && options.carryTail.length > 0) {
      // Carry any partial timestamp past cutSample to the continuation segment
      // so consecutive finals remain strictly non-overlapping.
      if (capturedPartialEndMs !== undefined && capturedPartialEndMs > endMs) {
        carriedPartialEndMs = capturedPartialEndMs;
        partialForThisSegment = endMs;
      }
      this.inSpeech = true;
      this.segmentId += 1;
      this.segmentStartSample = endSample;
      this.segmentChunks = [options.carryTail];
      this.segmentSampleCount = options.carryTail.length;
      this.segmentWindows = options.carryTailWindows ?? [];
      this.segmentSpeechSamples = this.segmentWindows.reduce(
        (total, window, index, windows) =>
          window.speech
            ? total +
              window.endOffset -
              (index > 0 ? windows[index - 1]!.endOffset : 0)
            : total,
        0,
      );
      this.trailingSilenceSamples = 0;
      const tailEndSample = options.windowEndSample ?? endSample;
      this.segmentPartialDispatched = false;
      this.lastPartialSample = tailEndSample;
      this.lastPartialEndMs = carriedPartialEndMs;
    } else {
      this.inSpeech = false;
      this.segmentId += 1;
      this.segmentChunks = [];
      this.segmentSampleCount = 0;
      this.segmentSpeechSamples = 0;
      this.segmentWindows = [];
      this.trailingSilenceSamples = 0;
      this.segmentPartialDispatched = false;
      this.lastPartialEndMs = undefined;
      this.clearPreRoll();
    }

    const wav = decode ? encodePcm16Wav(pcm) : undefined;
    const finalAudioMs = samplesToMs(pcm.length);
    const generation = this.discardGeneration;
    if (wav) this.pendingFinals += 1;
    void this.enqueueSerial(async () => {
      let result: LocalASRTranscribeOutput | undefined;
      let finalController: AbortController | undefined;
      try {
        if (this.discardGeneration !== generation) return;
        if (candidatePartial) {
          const reused = candidatePartial.settled
            ? candidatePartial.result
            : await candidatePartial.promise;
          if (this.closed || this.discardGeneration !== generation) return;
          if (reused && reused.text.trim().length > 0) {
            result = reused;
          }
        }
        if (!result) {
          const startedAtMs = Date.now();
          const measureLatency =
            Boolean(wav) && this.warmupSettled && !this.partialInFlight;
          if (wav) {
            finalController = new AbortController();
            this.finalController = finalController;
            const finalSignal = AbortSignal.any([
              this.controller.signal,
              finalController.signal,
            ]);
            result = await this.transcribeFn({
              wav,
              modelId: this.options.modelId,
              language: this.options.language,
              useGpu: this.options.useGpu,
              keepLoadedSeconds: this.options.keepLoadedSeconds,
              partial: false,
              signal: finalSignal,
            });
          } else {
            result = { text: "" };
          }
          if (!this.closed && this.discardGeneration === generation) {
            this.recordDecodeLatency(startedAtMs, measureLatency, finalAudioMs);
          }
        }
      } catch (error) {
        if (
          this.closed ||
          this.discardGeneration !== generation ||
          finalController?.signal.aborted
        ) {
          return;
        }
        throw error;
      } finally {
        if (finalController && this.finalController === finalController) {
          this.finalController = undefined;
        }
        if (wav) this.pendingFinals = Math.max(0, this.pendingFinals - 1);
        this.closedSegmentEndMs.delete(closingSegmentId);
        this.finalizedSegmentId = Math.max(
          this.finalizedSegmentId,
          closingSegmentId,
        );
        this.abortPartialThroughSegment(closingSegmentId);
      }
      const latePartialEndMs =
        this.emittedPartialEndMsBySegment.get(closingSegmentId);
      this.emittedPartialEndMsBySegment.delete(closingSegmentId);
      if (this.closed || this.discardGeneration !== generation) return;
      const effectivePartialEndMs =
        latePartialEndMs !== undefined
          ? Math.max(partialForThisSegment ?? 0, latePartialEndMs)
          : partialForThisSegment;
      const text = result.text.trim();
      const rawStartMs = samplesToMs(segStartSample);
      const startMs = Math.max(rawStartMs, this.maxFinalEndMs);
      const targetEndMs =
        this.options.mode === "chat_dictation"
          ? Math.max(endMs, effectivePartialEndMs ?? 0, startMs)
          : Math.max(endMs, startMs);

      const mustConfirmPartial =
        this.options.mode === "chat_dictation" &&
        effectivePartialEndMs !== undefined &&
        effectivePartialEndMs > this.maxFinalEndMs;

      if (text.length > 0 || mustConfirmPartial) {
        this.queue.push({
          kind: "final",
          startOffsetMs: startMs,
          endOffsetMs: targetEndMs,
          committedThroughMs: targetEndMs,
          text,
          ...(result.language ? { language: result.language } : {}),
        });
        this.maxFinalEndMs = Math.max(this.maxFinalEndMs, targetEndMs);
        this.lastProgressMs = Math.max(this.lastProgressMs, targetEndMs);
      } else if (targetEndMs > this.lastProgressMs) {
        this.queue.push({
          kind: "progress",
          startOffsetMs: 0,
          endOffsetMs: targetEndMs,
          committedThroughMs: targetEndMs,
        });
        this.lastProgressMs = targetEndMs;
      }

      this.committedThroughSample = Math.max(
        this.committedThroughSample,
        endSample,
      );

      if (emitUtteranceEnd && this.options.mode === "chat_dictation") {
        const utteranceEndMs = Math.max(endMs, this.maxFinalEndMs);
        this.queue.push({
          kind: "utterance_end",
          startOffsetMs: utteranceEndMs,
          endOffsetMs: utteranceEndMs,
        });
      }
    }).catch(() => undefined);
  }

  private failWith(error: unknown): void {
    if (this.closed || this.failure) return;
    this.failure = error;
    this.queue.fail(error);
  }

  private enqueueSerial(operation: () => Promise<void>): Promise<void> {
    const task = this.serialOps
      .then(async () => {
        if (this.closed || this.failure) return;
        await operation();
      })
      .catch((error: unknown) => {
        if (this.closed) return;
        this.failure ??= error;
        this.queue.fail(this.failure);
        throw this.failure;
      });
    this.serialOps = task.catch(() => undefined);
    return task;
  }

  private flushVadPendingIntoActiveSegment(): void {
    if (this.vadPendingLength === 0) return;
    const remaining = this.takeVadPending(this.vadPendingLength);
    this.vadConsumedSamples += remaining.length;
    this.processedSamples = this.vadConsumedSamples;
    if (this.inSpeech) {
      this.segmentChunks.push(remaining);
      this.segmentSampleCount += remaining.length;
    }
  }

  private takeVadPending(count: number): Int16Array {
    const output = new Int16Array(count);
    let written = 0;
    while (written < count && this.vadPendingChunks.length > 0) {
      const head = this.vadPendingChunks[0]!;
      const needed = count - written;
      if (head.length <= needed) {
        output.set(head, written);
        written += head.length;
        this.vadPendingChunks.shift();
      } else {
        output.set(head.subarray(0, needed), written);
        written += needed;
        this.vadPendingChunks[0] = head.subarray(needed);
      }
    }
    this.vadPendingLength -= written;
    return output;
  }

  private appendPreRoll(windowSamples: Int16Array, startSample: number): void {
    if (this.preRollSamples === 0) {
      this.preRollStartSample = startSample + windowSamples.length;
      return;
    }
    if (this.preRollLength === 0) {
      this.preRollStartSample = startSample;
    }
    this.preRollChunks.push(windowSamples);
    this.preRollLength += windowSamples.length;
    let excess = this.preRollLength - this.preRollSamples;
    while (excess > 0 && this.preRollChunks.length > 0) {
      const head = this.preRollChunks[0]!;
      if (head.length <= excess) {
        this.preRollChunks.shift();
        this.preRollLength -= head.length;
        this.preRollStartSample += head.length;
        excess -= head.length;
      } else {
        this.preRollChunks[0] = head.subarray(excess);
        this.preRollLength -= excess;
        this.preRollStartSample += excess;
        excess = 0;
      }
    }
  }

  private slicePreRollFrom(fromSample: number): Int16Array {
    if (this.preRollLength === 0) return new Int16Array(0);
    const merged = concatInt16(this.preRollChunks, this.preRollLength);
    const skip = Math.max(0, fromSample - this.preRollStartSample);
    return skip >= merged.length ? new Int16Array(0) : merged.subarray(skip);
  }

  private clearPreRoll(): void {
    this.preRollChunks = [];
    this.preRollLength = 0;
  }
}

function createRelayTranscribe(
  relay: LocalASRRelayTarget,
  fetchImpl: typeof fetch,
): LocalASRTranscribeFn {
  const endpoint = new URL(
    "/internal/v1/voice/local-asr/transcribe",
    relay.url,
  );
  return async (input) => {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${relay.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        tenant_id: relay.tenantId,
        owner_actor_id: relay.ownerActorId,
        computer_id: relay.computerId,
        ...(input.modelId ? { model_id: input.modelId } : {}),
        ...(input.language ? { language: input.language } : {}),
        ...(input.useGpu === undefined ? {} : { use_gpu: input.useGpu }),
        ...(input.keepLoadedSeconds === undefined
          ? {}
          : { keep_loaded_seconds: input.keepLoadedSeconds }),
        audio_wav_base64: input.wav.toString("base64"),
      }),
      signal: input.signal,
    });
    if (!response.ok) {
      const detail = await readErrorCode(response);
      throw new VoiceFailure(
        localCode(detail.code, response.status),
        detail.message ??
          `Local ASR relay request failed with HTTP ${response.status}`,
        { recoverable: response.status >= 500 || response.status === 429 },
      );
    }
    const payload = (await response.json()) as {
      text?: unknown;
      language?: unknown;
    };
    if (typeof payload.text !== "string") {
      throw new VoiceFailure(
        "local_asr_invalid_response",
        "Local ASR relay returned an invalid response",
      );
    }
    return {
      text: payload.text,
      ...(typeof payload.language === "string"
        ? { language: payload.language }
        : {}),
    };
  };
}

function createDirectTranscribe(
  directUrl: string,
  fetchImpl: typeof fetch,
): LocalASRTranscribeFn {
  const endpoint = new URL(
    `${directUrl.replace(/\/+$/, "")}/v1/audio/transcriptions`,
  );
  return async (input) => {
    const form = new FormData();
    form.append(
      "file",
      new Blob([new Uint8Array(input.wav)], { type: "audio/wav" }),
      "segment.wav",
    );
    form.append("model", input.modelId || "default");
    if (input.language && input.language !== "auto") {
      form.append("language", input.language);
    }
    form.append("response_format", "json");
    const response = await fetchImpl(endpoint, {
      method: "POST",
      body: form,
      signal: input.signal,
    });
    if (!response.ok) {
      const detail = await readErrorCode(response);
      throw new VoiceFailure(
        localCode(detail.code, response.status),
        detail.message ??
          `Local ASR sidecar request failed with HTTP ${response.status}`,
        { recoverable: response.status >= 500 || response.status === 429 },
      );
    }
    const payload = (await response.json()) as {
      text?: unknown;
      language?: unknown;
    };
    if (typeof payload.text !== "string") {
      throw new VoiceFailure(
        "local_asr_invalid_response",
        "Local ASR sidecar returned an invalid response",
      );
    }
    return {
      text: payload.text,
      ...(typeof payload.language === "string"
        ? { language: payload.language }
        : {}),
    };
  };
}

async function readErrorCode(
  response: Response,
): Promise<{ code?: string; message?: string }> {
  try {
    const parsed = (await response.json()) as {
      error?: { code?: unknown; message?: unknown };
    };
    return {
      code:
        typeof parsed?.error?.code === "string"
          ? parsed.error.code.toLowerCase()
          : undefined,
      message:
        typeof parsed?.error?.message === "string"
          ? parsed.error.message
          : undefined,
    };
  } catch {
    return {};
  }
}

async function openVad(
  createVad?: () => Promise<SpeechActivityDetector>,
): Promise<SpeechActivityDetector> {
  if (createVad) return createVad();
  try {
    return await SileroSpeechActivityDetector.openPrewarmed();
  } catch {
    return new RmsSpeechActivityDetector();
  }
}

interface SegmentWindow {
  /** The window's end, in samples from the start of its segment. */
  readonly endOffset: number;
  readonly speech: boolean;
  readonly levelDb: number;
}

/**
 * Picks where a segment that reached its length limit is cut: inside its last
 * part (8 seconds, at most half the segment), the quietest window the detector
 * heard as a pause, else the quietest window. Without windows to choose from,
 * the quietest 50 ms frame of the same span.
 */
function findCutOffset(
  samples: Int16Array,
  windows: readonly SegmentWindow[],
): number {
  const searchSamples = Math.min(
    MAXIMUM_CUT_SEARCH_MS * SAMPLES_PER_MS,
    Math.floor(samples.length / 2),
  );
  const searchStart = samples.length - searchSamples;
  const candidates = windows.filter(
    (window, index) =>
      index > 0 &&
      windows[index - 1]!.endOffset >= searchStart &&
      window.endOffset < samples.length,
  );
  const pauses = candidates.filter((window) => !window.speech);
  const pool = pauses.length > 0 ? pauses : candidates;
  let best: SegmentWindow | undefined;
  for (const window of pool) {
    if (!best || window.levelDb < best.levelDb) best = window;
  }
  if (best) {
    const index = windows.indexOf(best);
    const start = windows[index - 1]!.endOffset;
    return start + Math.floor((best.endOffset - start) / 2);
  }
  return findQuietestFrameOffset(samples, searchStart);
}

function findQuietestFrameOffset(
  samples: Int16Array,
  searchStart: number,
): number {
  const start = Math.max(QUIET_FRAME_SAMPLES, searchStart);
  let bestOffset = samples.length;
  let bestEnergy = Number.POSITIVE_INFINITY;
  for (
    let offset = start;
    offset + QUIET_FRAME_SAMPLES <= samples.length;
    offset += QUIET_FRAME_SAMPLES
  ) {
    let energy = 0;
    for (let i = 0; i < QUIET_FRAME_SAMPLES; i += 1) {
      const sample = samples[offset + i]!;
      energy += sample * sample;
    }
    if (energy < bestEnergy) {
      bestEnergy = energy;
      bestOffset = offset + Math.floor(QUIET_FRAME_SAMPLES / 2);
    }
  }
  return bestOffset;
}

function speechSamplesBefore(
  windows: readonly SegmentWindow[],
  offset: number,
): number {
  let total = 0;
  let previousEnd = 0;
  for (const window of windows) {
    if (window.endOffset > offset) {
      if (window.speech) total += Math.max(0, offset - previousEnd);
      break;
    }
    if (window.speech) total += window.endOffset - previousEnd;
    previousEnd = window.endOffset;
  }
  return total;
}

function concatInt16(chunks: readonly Int16Array[], totalLength: number) {
  const result = new Int16Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

function samplesToMs(samples: number): number {
  return Math.round(samples / SAMPLES_PER_MS);
}

function updateOutlierResistantEwma(
  previous: number | undefined,
  rawMs: number,
  initialCapMs: number,
): number {
  if (previous === undefined) {
    return Math.min(rawMs, initialCapMs);
  }
  const clamped = Math.min(
    rawMs,
    Math.max(
      previous * ADAPTIVE_OUTLIER_MAX_RATIO,
      previous + ADAPTIVE_OUTLIER_MIN_HEADROOM_MS,
    ),
  );
  const alpha =
    clamped > previous
      ? ADAPTIVE_SPIKE_RISE_EWMA_ALPHA
      : ADAPTIVE_DECODE_EWMA_ALPHA;
  return Math.round(previous * (1 - alpha) + clamped * alpha);
}

function windowLevelDb(window: Int16Array): number {
  let sum = 0;
  for (const sample of window) sum += sample * sample;
  return 10 * Math.log10(Math.max(sum / window.length, 1) / 32_768 ** 2);
}
