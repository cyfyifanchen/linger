import {
  addSpeechDuration,
  type ASRProvider,
  type ASRStream,
  dominantLanguage,
  speechLanguage,
} from "./asr.js";
import { joinPhrases } from "./dictation-asr.js";
import {
  LiveSessionError,
  type LiveAudioFrameMeta,
  type LiveEvent,
} from "./live-session.js";
import {
  AcousticTurnController,
  type EndOfTurnDetector,
  type TurnControllerEvent,
  type TurnControllerOptions,
} from "./turn-controller.js";
import {
  createDetectorResampler,
  SileroSpeechActivityDetector,
  type SpeechActivity,
  type SpeechActivityDetector,
} from "./voice-activity.js";

const EXTERNAL_VAD_WINDOW_SAMPLES = 512; // 32 ms at 16 kHz (matches Silero)

export interface CascadedInputCommit {
  readonly itemId: string;
  readonly text: string;
  readonly language?: string;
  readonly eouWaitMs: number;
  readonly eotInferenceMs: number;
}

export interface CascadedInputCallbacks {
  readonly isClosed: () => boolean;
  readonly isEventChannelClosed: () => boolean;
  readonly nextItemId: () => string;
  readonly emitEvent: (event: LiveEvent) => void;
  readonly beforeCommit?: (itemId: string) => void;
  readonly hasPendingReply?: () => boolean;
  readonly onInputProgress?: (canResumeAudio: boolean, speech: boolean) => void;
  readonly onRecognitionTimeout?: (itemId: string) => void;
  readonly onCommit: (commit: CascadedInputCommit) => void;
  readonly onFatalError: (
    error: LiveSessionError,
    failedAsrStream?: ASRStream,
  ) => void;
}

export interface CascadedInputPipelineOptions {
  readonly asr: ASRProvider;
  readonly vad?: SpeechActivityDetector;
  readonly eotDetector?: EndOfTurnDetector;
  readonly turnControllerOptions?: Omit<TurnControllerOptions, "eotDetector">;
  readonly callbacks: CascadedInputCallbacks;
}

/**
 * Owns microphone input adaptation for Cascaded Live: 24->16 kHz resampling,
 * external VAD 512-sample bucketing and internal Silero VAD fallback, streaming
 * ASR consumption with `#committedAudioEndMs` watermark filtering,
 * `AcousticTurnController` turn boundaries, and mute/discard coordination.
 */
export class CascadedInputPipeline {
  readonly #asr: ASRProvider;
  readonly #turnController: AcousticTurnController;
  readonly #callbacks: CascadedInputCallbacks;
  readonly #micResampler = createDetectorResampler();
  readonly #asrAbort = new AbortController();
  readonly #pendingExternalVad: SpeechActivity[] = [];

  #vad: SpeechActivityDetector | undefined;
  #vadOpening: Promise<SpeechActivityDetector> | undefined;
  #vadClosed = false;
  #asrStream: ASRStream | undefined;
  #asrClosePromise: Promise<void> | undefined;
  #asrReaderTask: Promise<void> | undefined;

  #muted = false;
  #muteEpoch = 0;
  #vadSkippedSamples = 0;
  #externalVadThroughSample = 0;
  #externalVadBucketSamples = 0;
  #lastExternalVad: SpeechActivity | undefined;

  #asrAudioEndMs = 0;
  #lastTurnTranscriptEndMs = 0;
  #committedAudioEndMs = 0;
  #activeItemId: string | undefined;
  #uncommittedSpeechPending = false;
  #committedSegments: string[] = [];
  #currentPartial = "";
  #finalLanguageMs = new Map<string, number>();
  #partialLanguage?: string;
  #carriedTurn: CascadedInputCommit | undefined;

  constructor(options: CascadedInputPipelineOptions) {
    this.#asr = options.asr;
    this.#vad = options.vad;
    this.#callbacks = options.callbacks;
    this.#turnController = new AcousticTurnController({
      ...options.turnControllerOptions,
      eotDetector: options.eotDetector,
    });
  }

  get inTurn(): boolean {
    // The controller returns to idle before the final transcript is handed off.
    return this.#turnController.inTurn || this.#uncommittedSpeechPending;
  }

  get #canResumeAudio(): boolean {
    return (
      !this.#carriedTurn &&
      !this.#currentPartial &&
      this.#committedSegments.length === 0 &&
      this.#asrStream?.belowDecodeThresholdAfterPause === true
    );
  }

  get stalledInputTimeoutMs(): number {
    return this.#turnController.stalledInputTimeoutMs;
  }

  expireStalledInput(itemId: string): void {
    if (this.#activeItemId !== itemId || this.#callbacks.isClosed()) return;
    this.#turnController.reset();
    this.#handleTurnEvents([{ type: "asr_timeout", transcript: "" }]);
  }

  carryTurn(turn: CascadedInputCommit): void {
    this.#carriedTurn = turn;
  }

  async start(): Promise<void> {
    const stream = await this.#asr.open(this.#asrAbort.signal);
    this.#asrStream = stream;
    this.#asrReaderTask = this.#consumeAsr(stream);
  }

  async appendAudio(
    frame: Int16Array,
    meta?: LiveAudioFrameMeta,
  ): Promise<void> {
    if (
      this.#callbacks.isClosed() ||
      this.#callbacks.isEventChannelClosed() ||
      this.#muted ||
      frame.length === 0
    ) {
      return;
    }
    const muteEpoch = this.#muteEpoch;
    // LiveVoiceWorker already gates echo to digital silence while reply audio
    // plays and forwards real user audio whenever no audio is playing or after
    // admitting barge-in. Keep feeding VAD/ASR continuously so continued speech
    // during LLM thinking and barge-in onsets are never dropped.
    const pcm16k = meta?.pcm16k ?? this.#micResampler(frame);
    if (pcm16k.length === 0) return;

    this.#turnController.pushAudio16k(pcm16k);
    const vadObservations = await this.#resolveVadObservations(
      pcm16k,
      meta,
      muteEpoch,
    );
    if (!vadObservations) return;

    if (this.#asrStream) {
      const stream = this.#asrStream;
      try {
        await stream.sendPCM(pcm16k, vadObservations);
        this.#asrAudioEndMs += pcm16k.length / 16;
      } catch (error) {
        if (!this.#callbacks.isClosed()) {
          const detail =
            error instanceof Error
              ? error.message.slice(0, 200)
              : "ASR write failed";
          this.#callbacks.onFatalError(
            new LiveSessionError("cascaded_asr_error", true, detail),
            stream,
          );
        }
        return;
      }
      if (
        this.#callbacks.isClosed() ||
        this.#muted ||
        muteEpoch !== this.#muteEpoch
      ) {
        return;
      }
    }

    // Closing a sub-threshold segment resets the recognizer's pause flag.
    // Only new speech or transcript evidence may close a released audio gate.
    if (this.#uncommittedSpeechPending && vadObservations.length > 0)
      this.#callbacks.onInputProgress?.(
        this.#canResumeAudio,
        vadObservations.some((activity) => activity.speech),
      );
    for (const activity of vadObservations) {
      const turnEvents = await this.#turnController.onVadActivity(
        activity,
        Boolean(
          this.#asrStream?.finalize && this.#callbacks.hasPendingReply?.(),
        ),
      );
      if (
        this.#callbacks.isClosed() ||
        this.#muted ||
        muteEpoch !== this.#muteEpoch
      ) {
        return;
      }
      this.#handleTurnEvents(turnEvents, meta?.vadActivities !== undefined);
    }
  }

  mute(): void {
    if (this.#muted) return;
    this.#muted = true;
    this.#muteEpoch += 1;
    if (this.#callbacks.isClosed()) return;
    const turnEvents = this.#turnController.flushOnMute({
      supportsFinalize: Boolean(this.#asrStream?.finalize),
    });
    if (turnEvents.length > 0) {
      this.#handleTurnEvents(turnEvents);
      if (
        turnEvents.some((ev) => ev.type === "request_final") &&
        !this.#asrStream?.finalize
      ) {
        this.#handleFinalizationAck();
      }
    } else if (!this.#turnController.inTurn && this.#uncommittedSpeechPending) {
      const text = this.#composeUserTranscript();
      if (text || this.#carriedTurn) {
        this.#handleTurnEvents([
          {
            type: "commit",
            transcript: text,
            eotProbability: 1,
            eouWaitMs: 0,
            eotInferenceMs: 0,
          },
        ]);
      } else {
        this.#committedAudioEndMs = Math.max(
          this.#committedAudioEndMs,
          this.#asrAudioEndMs,
        );
        this.#clearActiveItemWithoutCommit();
        this.#asrStream?.discardPending?.();
      }
    }
  }

  unmute(): void {
    if (!this.#muted) return;
    this.#muted = false;
    if (!this.#turnController.inTurn && !this.#uncommittedSpeechPending) {
      this.#asrStream?.discardPending?.();
    }
  }

  resetInputState(): void {
    this.#clearActiveItemWithoutCommit();
    this.#carriedTurn = undefined;
    this.#turnController.reset();
    this.#asrStream?.discardPending?.();
  }

  stop(failedAsrStream?: ASRStream): void {
    this.#asrAbort.abort();
    this.resetInputState();
    this.#closeVad();
    const streamToClose = this.#asrStream ?? failedAsrStream;
    this.#asrStream = undefined;
    if (streamToClose) {
      this.#asrClosePromise = streamToClose.close().catch(() => undefined);
    }
  }

  async waitClosed(): Promise<void> {
    await this.#asrClosePromise;
    await this.#asrReaderTask?.catch(() => undefined);
  }

  async close(): Promise<void> {
    this.stop();
    await this.waitClosed();
  }

  async #resolveVadObservations(
    pcm16k: Int16Array,
    meta: LiveAudioFrameMeta | undefined,
    muteEpoch: number,
  ): Promise<SpeechActivity[] | undefined> {
    if (meta && (meta.gatedSilence || meta.vadActivities !== undefined)) {
      return this.#pushExternalVad(pcm16k, meta);
    }
    let rawVadObservations: SpeechActivity[];
    try {
      const vad = this.#vad ?? (await this.#ensureFallbackVad());
      if (this.#callbacks.isClosed()) return undefined;
      rawVadObservations = await vad.pushPCM(pcm16k);
    } catch (error) {
      if (!this.#callbacks.isClosed()) {
        const detail =
          error instanceof Error ? error.message.slice(0, 200) : "VAD failed";
        this.#callbacks.onFatalError(
          new LiveSessionError("cascaded_vad_error", true, detail),
        );
      }
      return undefined;
    }
    if (this.#callbacks.isClosed()) return undefined;
    if (this.#muted || muteEpoch !== this.#muteEpoch) {
      // VAD already consumed pcm16k; shift later throughSample clocks by this
      // delta so LocalASRStream and AcousticTurnController remain sample-aligned.
      this.#vadSkippedSamples += pcm16k.length;
      return undefined;
    }
    return this.#vadSkippedSamples > 0
      ? rawVadObservations.map((activity) => ({
          ...activity,
          throughSample: activity.throughSample - this.#vadSkippedSamples,
        }))
      : rawVadObservations;
  }

  #closeVad(): void {
    if (this.#vadClosed) return;
    this.#vadClosed = true;
    this.#vad?.close();
    if (this.#vadOpening) {
      const opening = this.#vadOpening;
      this.#vadOpening = undefined;
      void opening.then((vad) => vad.close()).catch(() => undefined);
    }
  }

  async #ensureFallbackVad(): Promise<SpeechActivityDetector> {
    if (this.#vad) return this.#vad;
    this.#vadOpening ??= SileroSpeechActivityDetector.openPrewarmed();
    const vad = await this.#vadOpening;
    this.#vadOpening = undefined;
    if (this.#vadClosed || this.#callbacks.isClosed()) {
      vad.close();
      throw new Error("VAD closed while opening");
    }
    this.#vad = vad;
    return vad;
  }

  #pushExternalVad(
    pcm16k: Int16Array,
    meta: LiveAudioFrameMeta,
  ): SpeechActivity[] {
    const observations: SpeechActivity[] = [];
    if (meta.gatedSilence) {
      this.#pendingExternalVad.length = 0;
      this.#lastExternalVad = undefined;
      this.#externalVadBucketSamples += pcm16k.length;
      while (this.#externalVadBucketSamples >= EXTERNAL_VAD_WINDOW_SAMPLES) {
        this.#externalVadBucketSamples -= EXTERNAL_VAD_WINDOW_SAMPLES;
        this.#externalVadThroughSample += EXTERNAL_VAD_WINDOW_SAMPLES;
        observations.push({
          throughSample: this.#externalVadThroughSample,
          speech: false,
          levelDb: -Infinity,
          probability: 0,
        });
      }
      return observations;
    }
    if (meta.vadActivities && meta.vadActivities.length > 0) {
      for (const activity of meta.vadActivities) {
        this.#pendingExternalVad.push(activity);
      }
      if (this.#pendingExternalVad.length > 8) {
        this.#pendingExternalVad.splice(0, this.#pendingExternalVad.length - 8);
      }
    }
    this.#externalVadBucketSamples += pcm16k.length;
    while (this.#externalVadBucketSamples >= EXTERNAL_VAD_WINDOW_SAMPLES) {
      this.#externalVadBucketSamples -= EXTERNAL_VAD_WINDOW_SAMPLES;
      this.#externalVadThroughSample += EXTERNAL_VAD_WINDOW_SAMPLES;
      const next = this.#pendingExternalVad.shift();
      if (next) {
        this.#lastExternalVad = next;
      }
      const src = next ?? this.#lastExternalVad;
      observations.push({
        throughSample: this.#externalVadThroughSample,
        speech: src?.speech ?? false,
        levelDb: src?.levelDb ?? -Infinity,
        ...(src?.probability !== undefined
          ? { probability: src.probability }
          : {}),
      });
    }
    return observations;
  }

  async #consumeAsr(stream: ASRStream): Promise<void> {
    try {
      for await (const event of stream.events()) {
        if (this.#callbacks.isClosed()) return;
        if (event.kind === "partial" || event.kind === "final") {
          const text = (event.text ?? "").trim();
          if (!text) continue;
          if (
            Number.isFinite(event.endOffsetMs) &&
            event.endOffsetMs <= this.#committedAudioEndMs
          ) {
            continue;
          }
          if (!this.#turnController.inTurn && !this.#uncommittedSpeechPending) {
            continue;
          }
          if (Number.isFinite(event.endOffsetMs)) {
            this.#lastTurnTranscriptEndMs = Math.max(
              this.#lastTurnTranscriptEndMs,
              event.endOffsetMs,
            );
          }
          const isFinal = event.kind === "final";
          if (isFinal) {
            if (event.languageMs) {
              for (const [language, ms] of event.languageMs)
                addSpeechDuration(this.#finalLanguageMs, language, ms);
            } else {
              addSpeechDuration(
                this.#finalLanguageMs,
                event.language,
                event.endOffsetMs - event.startOffsetMs,
              );
            }
            this.#committedSegments.push(text);
            this.#currentPartial = "";
            this.#partialLanguage = undefined;
          } else {
            this.#currentPartial = text;
            this.#partialLanguage = speechLanguage(event.language);
          }
          const combined = this.#composeUserTranscript();
          if (this.#activeItemId) {
            this.#callbacks.emitEvent({
              type: "transcript_delta",
              itemId: this.#activeItemId,
              text: combined,
            });
          }
          const turnEvents = this.#turnController.onTranscript(combined, {
            isFinal,
            endOffsetMs: event.endOffsetMs,
          });
          if (turnEvents.length > 0) {
            this.#handleTurnEvents(turnEvents);
          } else if (
            isFinal &&
            !this.#turnController.inTurn &&
            this.#uncommittedSpeechPending
          ) {
            // Delayed local ASR final arrived after VAD silence window closed
            // without committing (for example on cold model load): commit once.
            this.#handleTurnEvents([
              {
                type: "commit",
                transcript: combined,
                eotProbability: 1,
                eouWaitMs: 0,
                eotInferenceMs: 0,
              },
            ]);
          }
        } else if (event.kind === "finalization_ack") {
          this.#handleFinalizationAck(event.endOffsetMs);
        }
      }
      if (!this.#callbacks.isClosed()) {
        this.#callbacks.onFatalError(
          new LiveSessionError(
            "cascaded_asr_error",
            true,
            "ASR stream ended unexpectedly",
          ),
          stream,
        );
      }
    } catch (error) {
      if (!this.#callbacks.isClosed()) {
        const detail =
          error instanceof Error ? error.message.slice(0, 200) : "ASR failed";
        this.#callbacks.onFatalError(
          new LiveSessionError("cascaded_asr_error", true, detail),
          stream,
        );
      }
    }
  }

  #clearActiveItemWithoutCommit(): void {
    const itemId = this.#activeItemId;
    this.#activeItemId = undefined;
    this.#uncommittedSpeechPending = false;
    this.#resetTranscript();
    if (itemId && !this.#callbacks.isClosed()) {
      this.#callbacks.emitEvent({
        type: "transcript_completed",
        itemId,
        text: "",
      });
    }
  }

  #handleFinalizationAck(endOffsetMs?: number): void {
    const turnEvents = this.#turnController.onFinalizationAck(endOffsetMs);
    if (turnEvents.length > 0) {
      this.#handleTurnEvents(turnEvents);
    } else if (!this.#turnController.inTurn && this.#carriedTurn) {
      this.#handleTurnEvents([
        {
          type: "commit",
          transcript: "",
          eotProbability: 1,
          eouWaitMs: 0,
          eotInferenceMs: 0,
        },
      ]);
    } else if (!this.#turnController.inTurn && this.#uncommittedSpeechPending) {
      this.#committedAudioEndMs = Math.max(
        this.#committedAudioEndMs,
        this.#asrAudioEndMs,
      );
      this.#clearActiveItemWithoutCommit();
      this.#asrStream?.discardPending?.();
    }
  }

  #handleTurnEvents(
    turnEvents: readonly TurnControllerEvent[],
    sharedVad = false,
  ): void {
    for (const event of turnEvents) {
      if (this.#callbacks.isClosed()) return;
      if (event.type === "speech_started") {
        this.#activeItemId = this.#callbacks.nextItemId();
        this.#uncommittedSpeechPending = true;
        this.#resetTranscript();
        this.#callbacks.emitEvent({
          type: "speech_started",
          itemId: this.#activeItemId,
          ...(sharedVad ? { source: "shared_vad" } : {}),
        });
      } else if (event.type === "request_final") {
        void this.#asrStream?.finalize?.().catch(() => undefined);
      } else if (event.type === "asr_timeout") {
        const spoken = this.#composeUserTranscript() || event.transcript;
        if (spoken || this.#carriedTurn) {
          this.#handleTurnEvents([
            {
              type: "commit",
              transcript: spoken,
              eotProbability: 1,
              eouWaitMs: 0,
              eotInferenceMs: 0,
            },
          ]);
        } else {
          if (this.#activeItemId)
            this.#callbacks.onRecognitionTimeout?.(this.#activeItemId);
          this.#committedAudioEndMs = Math.max(
            this.#committedAudioEndMs,
            this.#asrAudioEndMs,
          );
          this.#clearActiveItemWithoutCommit();
          this.#asrStream?.discardPending?.();
        }
      } else if (event.type === "commit") {
        const itemId = this.#activeItemId ?? this.#callbacks.nextItemId();
        const spoken = this.#composeUserTranscript() || event.transcript.trim();
        // Settle the prior generation before reading its unheard question.
        if (spoken) this.#callbacks.beforeCommit?.(itemId);
        const carried = this.#carriedTurn;
        this.#carriedTurn = undefined;
        this.#committedAudioEndMs = Math.max(
          this.#committedAudioEndMs,
          this.#asrAudioEndMs,
          this.#lastTurnTranscriptEndMs,
        );
        const language =
          dominantLanguage(this.#finalLanguageMs) ??
          this.#partialLanguage ??
          carried?.language;
        this.#activeItemId = undefined;
        this.#uncommittedSpeechPending = false;
        this.#resetTranscript();
        // Discard any buffered local ASR audio for the utterance we just
        // committed so silence frames after the reply finishes cannot flush
        // the same speech segment a second time as a duplicate final.
        this.#asrStream?.discardPending?.();
        this.#callbacks.emitEvent({
          type: "transcript_completed",
          itemId,
          text: spoken,
          continuationOf: carried?.itemId ?? null,
        });
        // A noise-only interruption resumes the same question and reply owner.
        this.#callbacks.onCommit({
          itemId: carried && !spoken ? carried.itemId : itemId,
          text: carried ? joinPhrases([carried.text, spoken]) : spoken,
          language,
          eouWaitMs: event.eouWaitMs,
          eotInferenceMs: event.eotInferenceMs,
        });
      }
    }
  }

  #resetTranscript(): void {
    this.#lastTurnTranscriptEndMs = 0;
    this.#committedSegments = [];
    this.#currentPartial = "";
    this.#finalLanguageMs.clear();
    this.#partialLanguage = undefined;
  }

  #composeUserTranscript(): string {
    const parts = [
      ...this.#committedSegments,
      ...(this.#currentPartial ? [this.#currentPartial] : []),
    ];
    return parts.join(" ").trim();
  }
}
