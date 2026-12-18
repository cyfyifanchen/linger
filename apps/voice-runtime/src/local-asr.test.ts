import { describe, expect, it, vi } from "vitest";

import type { ASREvent } from "./asr.js";
import { DictationASRStream } from "./dictation-asr.js";
import {
  encodePcm16Wav,
  isLocalModelFailure,
  LocalASRProvider,
  RmsSpeechActivityDetector,
  type LocalASRTranscribeInput,
} from "./local-asr.js";
import {
  voiceSpeechFromMetadata,
  voiceTrackFailureCode,
} from "./livekit-worker.js";
import { VoiceFailure } from "./voice-failure.js";
import type {
  SpeechActivity,
  SpeechActivityDetector,
} from "./voice-activity.js";

const SAMPLE_RATE = 16_000;
const WINDOW = 512;

/** Deterministic fake VAD driven by sample amplitude (non-zero = speech). */
class ScriptedVad implements SpeechActivityDetector {
  private pending = 0;
  private throughSample = 0;
  private buffer = new Int16Array(WINDOW);

  async pushPCM(frame: Int16Array): Promise<SpeechActivity[]> {
    const out: SpeechActivity[] = [];
    let offset = 0;
    while (offset < frame.length) {
      const count = Math.min(frame.length - offset, WINDOW - this.pending);
      this.buffer.set(frame.subarray(offset, offset + count), this.pending);
      this.pending += count;
      offset += count;
      if (this.pending < WINDOW) continue;
      let peak = 0;
      for (const sample of this.buffer) {
        const abs = Math.abs(sample);
        if (abs > peak) peak = abs;
      }
      this.throughSample += WINDOW;
      out.push({
        throughSample: this.throughSample,
        speech: peak > 100,
        levelDb: peak > 100 ? -12 : -90,
      });
      this.pending = 0;
    }
    return out;
  }

  close(): void {}
}

function makePcm(ms: number, amplitude: number): Int16Array {
  const samples = Math.round((ms / 1_000) * SAMPLE_RATE);
  const frame = new Int16Array(samples);
  if (amplitude !== 0) {
    for (let i = 0; i < samples; i += 1) {
      frame[i] = i % 2 === 0 ? amplitude : -amplitude;
    }
  }
  return frame;
}

async function sendChunked(
  stream: { sendPCM(frame: Int16Array): Promise<void> },
  pcm: Int16Array,
  chunkSamples = 320,
) {
  for (let offset = 0; offset < pcm.length; offset += chunkSamples) {
    await stream.sendPCM(
      pcm.subarray(offset, Math.min(pcm.length, offset + chunkSamples)),
    );
  }
}

describe("LocalASRProvider", () => {
  it("encodes valid 16 kHz mono PCM16 WAV headers", () => {
    const pcm = new Int16Array([0, 1000, -1000, 32767]);
    const wav = encodePcm16Wav(pcm);
    expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(wav.subarray(12, 16).toString("ascii")).toBe("fmt ");
    expect(wav.readUInt16LE(20)).toBe(1);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.subarray(36, 40).toString("ascii")).toBe("data");
    expect(wav.readUInt32LE(40)).toBe(8);
    expect(wav.readInt16LE(46)).toBe(1000);
    expect(wav.readInt16LE(48)).toBe(-1000);
  });

  it("opens immediately without blocking on a slow transcription backend", async () => {
    const transcribe = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      return { text: "never called during open" };
    });
    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      transcribe,
      createVad: async () => new ScriptedVad(),
    });
    const started = Date.now();
    const stream = await provider.open(new AbortController().signal);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(transcribe).not.toHaveBeenCalled();
    await stream.close();
  });

  it("handles chat_dictation partials, VAD silence utterance_end, manual commit, and finish without dictation_unconfirmed", async () => {
    const calls: LocalASRTranscribeInput[] = [];
    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      segmentCloseMs: 300,
      turnEndMs: 600,
      partialIntervalMs: 400,
      preRollMs: 200,
      createVad: async () => new ScriptedVad(),
      transcribe: async (input) => {
        calls.push(input);
        return {
          text: input.partial ? "\u4f60\u597d" : "\u4f60\u597d\u4e16\u754c",
        };
      },
    });

    const controller = new AbortController();
    const dictation = await DictationASRStream.open(
      provider,
      controller.signal,
    );
    const events: ASREvent[] = [];
    const reading = (async () => {
      for await (const event of dictation.events()) events.push(event);
    })();

    // Turn 1: speech + VAD silence -> partial + final + turn_finalized
    await sendChunked(dictation, makePcm(200, 0));
    await sendChunked(dictation, makePcm(1_000, 8_000));
    await sendChunked(dictation, makePcm(700, 0));

    // Turn 2: speech + manual commit -> final + turn_finalized
    await sendChunked(dictation, makePcm(600, 8_000));
    await dictation.commit("req-manual-1");

    // Turn 3: speech + finish (no trailing silence) -> final + turn_finalized
    await sendChunked(dictation, makePcm(600, 8_000));
    await dictation.finish();
    await reading;
    await dictation.close();

    const turns = events.filter((event) => event.kind === "turn_finalized");
    expect(turns.map((event) => event.text)).toEqual([
      "\u4f60\u597d\u4e16\u754c",
      "\u4f60\u597d\u4e16\u754c",
      "\u4f60\u597d\u4e16\u754c",
    ]);
    expect(events.some((event) => event.kind === "partial")).toBe(true);
    expect(events.every((event) => event.speakerId === undefined)).toBe(true);
    expect(calls.some((call) => call.partial)).toBe(true);
    expect(calls.some((call) => !call.partial)).toBe(true);
  });

  it("clears partial state on finish even when final decode returns empty text", async () => {
    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      partialIntervalMs: 300,
      turnEndMs: 1_000,
      createVad: async () => new ScriptedVad(),
      transcribe: async (input) => ({
        text: input.partial ? "transient noise" : "",
      }),
    });

    const dictation = await DictationASRStream.open(
      provider,
      new AbortController().signal,
    );
    const events: ASREvent[] = [];
    const reading = (async () => {
      for await (const event of dictation.events()) events.push(event);
    })();

    await sendChunked(dictation, makePcm(700, 8_000));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await dictation.finish();
    await reading;
    await dictation.close();

    expect(events.some((event) => event.kind === "final")).toBe(true);
    expect(events.some((event) => event.kind === "turn_finalized")).toBe(false);
  });

  it("enforces hardware_control recording invariants: silence progress, active hold, no dictation endpoints, and clean max-segment cuts", async () => {
    let finalCount = 0;
    const provider = new LocalASRProvider({
      mode: "hardware_control",
      segmentCloseMs: 800,
      partialIntervalMs: 400,
      maxSegmentMs: 2_000,
      progressIntervalMs: 500,
      preRollMs: 200,
      createVad: async () => new ScriptedVad(),
      transcribe: async (input) => {
        if (input.partial) return { text: "speaking..." };
        finalCount += 1;
        return { text: `segment ${finalCount}` };
      },
    });

    const stream = await provider.open(new AbortController().signal);
    const events: ASREvent[] = [];
    const reading = (async () => {
      for await (const event of stream.events()) events.push(event);
    })();

    // 1.5s of silence should advance progress periodically.
    await sendChunked(stream, makePcm(1_500, 0));
    const silenceProgress = events.filter((e) => e.kind === "progress");
    expect(silenceProgress.length).toBeGreaterThanOrEqual(2);
    expect(silenceProgress.at(-1)!.committedThroughMs).toBeGreaterThanOrEqual(
      1_000,
    );

    // 4.5s of continuous speech with a quiet 100ms dip around 1.8s -> triggers maxSegmentMs cuts!
    await sendChunked(stream, makePcm(1_700, 9_000));
    await sendChunked(stream, makePcm(100, 500)); // still speech (>100), quietest frame!
    await sendChunked(stream, makePcm(2_700, 9_000));
    await sendChunked(stream, makePcm(900, 0)); // VAD silence closes last segment
    await stream.finish();
    await reading;
    await stream.close();

    // Never emit utterance_end or finalization_ack in hardware_control mode.
    expect(
      events.some(
        (event) =>
          event.kind === "utterance_end" || event.kind === "finalization_ack",
      ),
    ).toBe(false);
    // Never emit speakerId.
    expect(events.every((event) => event.speakerId === undefined)).toBe(true);

    // Consecutive finals must be strictly monotonic and non-overlapping.
    const finals = events.filter((event) => event.kind === "final");
    expect(finals.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < finals.length; i += 1) {
      expect(finals[i]!.endOffsetMs).toBeGreaterThanOrEqual(
        finals[i]!.startOffsetMs,
      );
      if (i > 0) {
        expect(finals[i]!.startOffsetMs).toBeGreaterThanOrEqual(
          finals[i - 1]!.endOffsetMs,
        );
      }
    }

    // Final progress must cover total processed audio.
    const lastCommitted = Math.max(
      ...events
        .map((e) => e.committedThroughMs)
        .filter((v): v is number => v !== undefined),
    );
    expect(lastCommitted).toBeGreaterThanOrEqual(6_800);
  });

  it("closes a segment at a short pause and ends the turn only at the longer one", async () => {
    let finalCount = 0;
    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      segmentCloseMs: 400,
      turnEndMs: 1_200,
      partialIntervalMs: 10_000,
      createVad: async () => new ScriptedVad(),
      transcribe: async (input) => {
        if (input.partial) return { text: "" };
        finalCount += 1;
        return { text: `phrase ${finalCount}` };
      },
    });
    const stream = await provider.open(new AbortController().signal);
    const events: ASREvent[] = [];
    const reading = (async () => {
      for await (const event of stream.events()) events.push(event);
    })();

    await sendChunked(stream, makePcm(800, 8_000));
    await sendChunked(stream, makePcm(600, 0)); // a breath: closes, turn stays
    await sendChunked(stream, makePcm(800, 8_000));
    await sendChunked(stream, makePcm(1_000, 0)); // under the turn end
    await sendChunked(stream, makePcm(800, 8_000));
    await sendChunked(stream, makePcm(1_400, 0)); // ends the turn
    await sendChunked(stream, makePcm(2_000, 0)); // silence ends nothing more
    await stream.finish();
    await reading;
    await stream.close();

    const endpoints = events
      .filter(
        (event) => event.kind === "final" || event.kind === "utterance_end",
      )
      .map((event) => (event.kind === "final" ? event.text : event.kind));
    expect(endpoints).toEqual([
      "phrase 1",
      "phrase 2",
      "phrase 3",
      "utterance_end",
    ]);
    const end = events.find((event) => event.kind === "utterance_end")!;
    // 800 + 600 + 800 + 1000 + 800 ms of audio, then the 1.2 s pause.
    expect(end.endOffsetMs).toBeGreaterThanOrEqual(4_000 + 1_200);
    expect(end.endOffsetMs).toBeLessThan(4_000 + 1_400);
  });

  it("dispatches an overdue partial right after a queued final settles instead of waiting another full interval", async () => {
    let releaseFinal!: () => void;
    const finalStarted = new Promise<void>((resolve) => {
      releaseFinal = resolve;
    });
    let allowFinalResolve!: () => void;
    let blockFirstFinal = true;
    const partialStarts: number[] = [];
    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      segmentCloseMs: 400,
      turnEndMs: 2_000,
      partialIntervalMs: 700,
      createVad: async () => new ScriptedVad(),
      transcribe: async (input) => {
        if (!input.partial) {
          if (blockFirstFinal) {
            blockFirstFinal = false;
            releaseFinal();
            await new Promise<void>((resolve) => {
              allowFinalResolve = resolve;
            });
            return { text: "first phrase" };
          }
          return { text: "second phrase" };
        }
        partialStarts.push((input.wav.length - 44) / 2 / 16);
        return { text: "second phrase partial" };
      },
    });

    const stream = await provider.open(new AbortController().signal);
    const events: ASREvent[] = [];
    const reading = (async () => {
      for await (const event of stream.events()) events.push(event);
    })();

    // First phrase closes at 400 ms pause (before 700 ms) and holds pendingFinals > 0.
    await sendChunked(stream, makePcm(200, 8_000));
    await sendChunked(stream, makePcm(450, 0));
    await finalStarted;

    // Second phrase speaks past the 700 ms partial interval while the first final is still decoding.
    await sendChunked(stream, makePcm(800, 8_000));
    expect(partialStarts).toEqual([]);

    // Once the final settles, the next short chunk dispatches the overdue partial immediately.
    allowFinalResolve();
    await Promise.resolve();
    await Promise.resolve();
    await sendChunked(stream, makePcm(100, 8_000));
    await Promise.resolve();
    await Promise.resolve();
    expect(partialStarts).toHaveLength(1);

    await stream.finish();
    await reading;
    await stream.close();
  });

  it("never moves coverage back while a final is still decoding", async () => {
    let releaseFinal!: () => void;
    const finalDecoded = new Promise<void>((resolve) => {
      releaseFinal = resolve;
    });
    const provider = new LocalASRProvider({
      mode: "hardware_control",
      partialIntervalMs: 10_000,
      progressIntervalMs: 100,
      createVad: async () => new ScriptedVad(),
      transcribe: async (input) => {
        if (input.partial) return { text: "" };
        await finalDecoded;
        return { text: "words" };
      },
    });
    const stream = await provider.open(new AbortController().signal);
    const events: ASREvent[] = [];
    const reading = (async () => {
      for await (const event of stream.events()) events.push(event);
    })();

    await sendChunked(stream, makePcm(1_000, 8_000));
    await sendChunked(stream, makePcm(3_000, 0)); // decodes slowly meanwhile
    releaseFinal();
    await stream.finish();
    await reading;
    await stream.close();

    const committed = events
      .map((event) => event.committedThroughMs)
      .filter((value): value is number => value !== undefined);
    expect(committed.length).toBeGreaterThan(2);
    for (let index = 1; index < committed.length; index += 1)
      expect(committed[index]).toBeGreaterThanOrEqual(committed[index - 1]!);
    expect(events.some((event) => event.kind === "final")).toBe(true);
  });

  it("never decodes audio without enough detected speech", async () => {
    const calls: LocalASRTranscribeInput[] = [];
    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      segmentCloseMs: 400,
      turnEndMs: 800,
      createVad: async () => new ScriptedVad(),
      transcribe: async (input) => {
        calls.push(input);
        return { text: "invented words" };
      },
    });
    const stream = await provider.open(new AbortController().signal);
    const events: ASREvent[] = [];
    const reading = (async () => {
      for await (const event of stream.events()) events.push(event);
    })();

    await sendChunked(stream, makePcm(1_000, 0));
    await sendChunked(stream, makePcm(32, 8_000)); // one window: a click
    await sendChunked(stream, makePcm(2_000, 0));
    await stream.finish();
    await reading;
    await stream.close();

    expect(calls).toHaveLength(0);
    expect(events.some((event) => event.kind === "final")).toBe(false);
    expect(events.some((event) => event.kind === "utterance_end")).toBe(false);
    // Coverage still reaches the end of the audio, to the detector window.
    expect(events.at(-1)?.kind).toBe("progress");
    expect(events.at(-1)?.committedThroughMs).toBeGreaterThanOrEqual(3_000);
  });

  it("keeps the audio before a late speech onset in the segment", async () => {
    const finals: LocalASRTranscribeInput[] = [];
    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      preRollMs: 300,
      partialIntervalMs: 10_000,
      createVad: async () => new ScriptedVad(),
      transcribe: async (input) => {
        if (!input.partial) finals.push(input);
        return { text: "words" };
      },
    });
    const stream = await provider.open(new AbortController().signal);
    const reading = (async () => {
      for await (const _event of stream.events());
    })();

    await sendChunked(stream, makePcm(2_000, 0));
    await sendChunked(stream, makePcm(1_000, 8_000));
    await sendChunked(stream, makePcm(1_500, 0));
    await stream.finish();
    await reading;
    await stream.close();

    expect(finals).toHaveLength(1);
    const samples = (finals[0]!.wav.length - 44) / 2;
    // The speech, the closing pause, and at least 250 ms before the onset.
    expect(samples).toBeGreaterThanOrEqual((1_000 + 400 + 250) * 16);
  });

  it("cuts a segment that reached its length limit at a detected pause", async () => {
    const provider = new LocalASRProvider({
      mode: "hardware_control",
      segmentCloseMs: 1_000,
      maxSegmentMs: 4_000,
      partialIntervalMs: 10_000,
      preRollMs: 0,
      createVad: async () => new ScriptedVad(),
      transcribe: async (input) => ({ text: input.partial ? "" : "words" }),
    });
    const stream = await provider.open(new AbortController().signal);
    const events: ASREvent[] = [];
    const reading = (async () => {
      for await (const event of stream.events()) events.push(event);
    })();

    // Speech with a 200 ms pause (too short to close) in the last half, and a
    // quieter stretch of speech near the end that is not a pause.
    await sendChunked(stream, makePcm(2_400, 8_000));
    await sendChunked(stream, makePcm(200, 0));
    await sendChunked(stream, makePcm(800, 8_000));
    await sendChunked(stream, makePcm(400, 200));
    await sendChunked(stream, makePcm(1_000, 8_000));
    await sendChunked(stream, makePcm(1_200, 0));
    await stream.finish();
    await reading;
    await stream.close();

    const finals = events.filter((event) => event.kind === "final");
    expect(finals.length).toBeGreaterThanOrEqual(2);
    expect(finals[0]!.endOffsetMs).toBeGreaterThanOrEqual(2_400);
    expect(finals[0]!.endOffsetMs).toBeLessThanOrEqual(2_600);
    expect(finals[1]!.startOffsetMs).toBe(finals[0]!.endOffsetMs);
  });

  it("drops stale partial ticks while one partial decode is in flight", async () => {
    let releasePartial!: () => void;
    let partialCalls = 0;
    const provider = new LocalASRProvider({
      mode: "hardware_control",
      partialIntervalMs: 300,
      segmentCloseMs: 2_000,
      maxSegmentMs: 10_000,
      createVad: async () => new ScriptedVad(),
      transcribe: async (input) => {
        if (input.partial) {
          partialCalls += 1;
          await new Promise<void>((resolve) => {
            releasePartial = resolve;
          });
          return { text: "partial text" };
        }
        return { text: "final text" };
      },
    });

    const stream = await provider.open(new AbortController().signal);
    const events: ASREvent[] = [];
    const reading = (async () => {
      for await (const event of stream.events()) events.push(event);
    })();

    // Feed 1.5s of speech (would normally trigger ~5 partial ticks at 300ms interval).
    await sendChunked(stream, makePcm(1_500, 8_000));
    expect(partialCalls).toBe(1);
    releasePartial();
    await stream.finish();
    await reading;
    await stream.close();

    expect(partialCalls).toBe(1);
    expect(
      events.some((e) => e.kind === "final" && e.text === "final text"),
    ).toBe(true);
  });

  it("relaxes the default partial interval from 700 ms to 1200 ms once a segment exceeds 10 s", async () => {
    const partialDurationsMs: number[] = [];
    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      maxSegmentMs: 22_000,
      createVad: async () => new ScriptedVad(),
      transcribe: async (input) => {
        if (input.partial) {
          partialDurationsMs.push((input.wav.length - 44) / 2 / 16);
          return { text: `partial ${partialDurationsMs.length}` };
        }
        return { text: "final" };
      },
    });

    const stream = await provider.open(new AbortController().signal);
    const reading = (async () => {
      for await (const _event of stream.events()) {
        // drain
      }
    })();

    // Feed 15s of continuous speech in 100ms chunks, letting each partial settle.
    for (let i = 0; i < 150; i += 1) {
      await stream.sendPCM(makePcm(100, 8_000));
      await Promise.resolve();
      await Promise.resolve();
    }
    await stream.finish();
    await reading;
    await stream.close();

    const beforeGaps: number[] = [];
    const afterGaps: number[] = [];
    for (let i = 1; i < partialDurationsMs.length; i += 1) {
      const prev = partialDurationsMs[i - 1]!;
      const curr = partialDurationsMs[i]!;
      const gap = curr - prev;
      if (curr < 10_000) beforeGaps.push(gap);
      else if (prev >= 10_000) afterGaps.push(gap);
    }

    expect(beforeGaps.length).toBeGreaterThanOrEqual(5);
    expect(afterGaps.length).toBeGreaterThanOrEqual(3);
    for (const gap of beforeGaps) {
      expect(gap).toBeGreaterThanOrEqual(700);
      expect(gap).toBeLessThan(800);
    }
    for (const gap of afterGaps) {
      expect(gap).toBeGreaterThanOrEqual(1_200);
      expect(gap).toBeLessThan(1_300);
    }
  });

  it("sends expected payload over Runner Gateway relay and supports direct HTTP fallback", async () => {
    const relayFetch = vi.fn(async (_url: URL | string, init?: RequestInit) => {
      expect(typeof init?.body).toBe("string");
      const body = JSON.parse(init?.body as string) as Record<string, unknown>;
      expect(body.tenant_id).toBe("tenant-1");
      expect(body.owner_actor_id).toBe("actor-1");
      expect(body.computer_id).toBe("computer-1");
      expect(body.model_id).toBe("sensevoice-small");
      expect(body.language).toBe("zh");
      expect(body.use_gpu).toBe(false);
      expect(body.keep_loaded_seconds).toBe(900);
      expect(typeof body.audio_wav_base64).toBe("string");
      expect(new Headers(init?.headers).get("authorization")).toBe(
        "Bearer internal-tok",
      );
      return Response.json({
        text: "relayed text",
        language: "zh",
        model: "sensevoice-small",
        requested_device: "cpu",
        effective_device: "cpu",
      });
    });

    const relayProvider = new LocalASRProvider({
      mode: "hardware_control",
      modelId: "sensevoice-small",
      language: "zh",
      useGpu: false,
      keepLoadedSeconds: 900,
      relay: {
        url: "http://127.0.0.1:4319",
        token: "internal-tok",
        tenantId: "tenant-1",
        ownerActorId: "actor-1",
        computerId: "computer-1",
      },
      fetchImpl: relayFetch as unknown as typeof fetch,
      createVad: async () => new RmsSpeechActivityDetector(),
    });
    const stream = await relayProvider.open(new AbortController().signal);
    const events: ASREvent[] = [];
    const reading = (async () => {
      for await (const event of stream.events()) events.push(event);
    })();
    await sendChunked(stream, makePcm(500, 8_000));
    await stream.finish();
    await reading;
    await stream.close();
    expect(relayFetch).toHaveBeenCalledTimes(1);
    expect(events.find((e) => e.kind === "final")).toMatchObject({
      text: "relayed text",
      language: "zh",
    });

    const directFetch = vi.fn(async (url: URL | string, init?: RequestInit) => {
      expect(String(url)).toBe(
        "http://127.0.0.1:18771/v1/audio/transcriptions",
      );
      expect(init?.body).toBeInstanceOf(FormData);
      return Response.json({ text: "direct text" });
    });
    const directProvider = new LocalASRProvider({
      mode: "hardware_control",
      modelId: "whisper-large-v3-turbo",
      language: "en",
      directUrl: "http://127.0.0.1:18771",
      fetchImpl: directFetch as unknown as typeof fetch,
      createVad: async () => new RmsSpeechActivityDetector(),
    });
    const directStream = await directProvider.open(
      new AbortController().signal,
    );
    const directEvents: ASREvent[] = [];
    const directReading = (async () => {
      for await (const event of directStream.events()) directEvents.push(event);
    })();
    await sendChunked(directStream, makePcm(500, 8_000));
    await directStream.finish();
    await directReading;
    await directStream.close();
    expect(directFetch).toHaveBeenCalledTimes(1);
    expect(directEvents.find((e) => e.kind === "final")?.text).toBe(
      "direct text",
    );
  });

  it("warms the model once, reports it loading until then, and fails every stream when it cannot load", async () => {
    let finishLoad: (error?: Error) => void = () => undefined;
    const calls: LocalASRTranscribeInput[] = [];
    const transcribe = vi.fn((input: LocalASRTranscribeInput) => {
      calls.push(input);
      return new Promise<{ text: string }>((resolve, reject) => {
        finishLoad = (error) => (error ? reject(error) : resolve({ text: "" }));
      });
    });
    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      modelId: "sensevoice-small",
      transcribe,
      warmUp: true,
      createVad: async () => new ScriptedVad(),
    });
    expect(provider.engineLoading()).toBe(false);
    const stream = await provider.open(new AbortController().signal);
    expect(provider.engineLoading()).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.modelId).toBe("sensevoice-small");
    // The speech sidecar skips loading for audio under int16 RMS 150.
    const warmUpWav = calls[0]!.wav;
    let energy = 0;
    const warmUpSamples = (warmUpWav.length - 44) / 2;
    for (let offset = 44; offset < warmUpWav.length; offset += 2)
      energy += warmUpWav.readInt16LE(offset) ** 2;
    expect(Math.sqrt(energy / warmUpSamples)).toBeGreaterThan(450);
    await provider.open(new AbortController().signal).then((s) => s.close());
    expect(calls).toHaveLength(1);

    const reading = (async () => {
      for await (const _event of stream.events()) {
        // drain
      }
    })();
    finishLoad(
      new VoiceFailure(
        "local_asr_model_sidecar_http_500",
        "sensevoice-small worker exited with status 3221225477",
        { recoverable: true },
      ),
    );
    await provider.engineSettled();
    expect(provider.engineLoading()).toBe(false);
    await expect(reading).rejects.toMatchObject({
      code: "local_asr_model_sidecar_http_500",
      recoverable: false,
    });
    await expect(
      provider.open(new AbortController().signal),
    ).rejects.toMatchObject({ code: "local_asr_model_sidecar_http_500" });
    await stream.close();
  });

  it("warms again on the next open after an offline Computer, without failing the stream", async () => {
    let calls = 0;
    const transcribe = vi.fn(async () => {
      calls += 1;
      if (calls === 1)
        throw new VoiceFailure(
          "local_asr_local_computer_offline",
          "Computer offline",
          { recoverable: true },
        );
      return { text: "" };
    });
    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      transcribe,
      warmUp: true,
      createVad: async () => new ScriptedVad(),
    });
    const first = await provider.open(new AbortController().signal);
    await provider.engineSettled();
    expect(provider.engineLoading()).toBe(false);
    await expect(first.sendPCM(makePcm(100, 0))).resolves.toBeUndefined();
    const second = await provider.open(new AbortController().signal);
    await provider.engineSettled();
    expect(calls).toBe(2);
    await first.close();
    await second.close();
  });

  it("fails the stream after repeated partial failures instead of waiting for the segment to end", async () => {
    const transcribe = vi.fn(async (input: LocalASRTranscribeInput) => {
      if (input.partial)
        throw new VoiceFailure(
          "local_asr_model_sidecar_http_500",
          "worker exited",
          {
            recoverable: true,
          },
        );
      return { text: "never reached" };
    });
    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      transcribe,
      partialIntervalMs: 100,
      maxSegmentMs: 22_000,
      createVad: async () => new ScriptedVad(),
    });
    const stream = await provider.open(new AbortController().signal);
    const reading = (async () => {
      for await (const _event of stream.events()) {
        // drain
      }
    })();
    const sending = (async () => {
      for (let i = 0; i < 40; i += 1) {
        await sendChunked(stream, makePcm(100, 8_000));
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    })().catch(() => undefined);
    await expect(reading).rejects.toMatchObject({
      code: "local_asr_model_sidecar_http_500",
    });
    await sending;
    expect(
      transcribe.mock.calls.filter(([input]) => !input.partial),
    ).toHaveLength(0);
    await stream.close();
  });

  it("marks every failure from the local speech path with the local code prefix", async () => {
    const relayFetch = vi.fn(async () =>
      Response.json(
        { error: { code: "SIDECAR_HTTP_500", message: "worker exited" } },
        { status: 503 },
      ),
    );
    const provider = new LocalASRProvider({
      mode: "hardware_control",
      relay: {
        url: "http://127.0.0.1:4319",
        token: "internal-tok",
        tenantId: "tenant-1",
        ownerActorId: "actor-1",
        computerId: "computer-1",
      },
      fetchImpl: relayFetch,
      createVad: async () => new RmsSpeechActivityDetector(),
    });
    const stream = await provider.open(new AbortController().signal);
    const reading = (async () => {
      for await (const _event of stream.events()) {
        // drain
      }
    })();
    await sendChunked(stream, makePcm(500, 8_000));
    await stream.finish().catch(() => undefined);
    await expect(reading).rejects.toMatchObject({
      code: "local_asr_model_sidecar_http_500",
      recoverable: true,
    });
    await stream.close();
  });

  it.each([
    ["SIDECAR_HTTP_500", 503, "local_asr_model_sidecar_http_500", true],
    ["TOOL_NOT_INSTALLED", 502, "local_asr_model_tool_not_installed", true],
    ["LOCAL_COMPUTER_OFFLINE", 503, "local_asr_local_computer_offline", false],
    ["LOCAL_ASR_TIMEOUT", 504, "local_asr_timeout", false],
    [undefined, 502, "local_asr_http_502", false],
  ] as const)(
    "decides once whether the Computer's %s is a model failure",
    async (computerCode, status, code, modelFailure) => {
      const provider = new LocalASRProvider({
        mode: "chat_dictation",
        relay: {
          url: "http://127.0.0.1:4319",
          token: "internal-tok",
          tenantId: "tenant-1",
          ownerActorId: "actor-1",
          computerId: "computer-1",
        },
        fetchImpl: async () =>
          Response.json(
            computerCode
              ? { error: { code: computerCode, message: "failed" } }
              : {},
            { status },
          ),
        warmUp: true,
        createVad: async () => new ScriptedVad(),
      });
      const stream = await provider.open(new AbortController().signal);
      await provider.engineSettled();
      const failure = await provider
        .open(new AbortController().signal)
        .then(async (next) => {
          await next.close();
          return undefined;
        })
        .catch((error: unknown) => error);
      if (modelFailure) {
        expect(failure).toMatchObject({ code });
        expect(isLocalModelFailure(failure)).toBe(true);
      } else {
        expect(failure).toBeUndefined();
      }
      await stream.close();
    },
  );

  it("parses speech dispatch metadata safely and remains backward compatible when absent", () => {
    expect(
      voiceSpeechFromMetadata(
        JSON.stringify({
          voice_session_created_at: "2026-11-26T00:00:00Z",
          voice_purpose: "chat_dictation",
        }),
      ),
    ).toBeUndefined();

    expect(
      voiceSpeechFromMetadata(
        JSON.stringify({
          voice_session_created_at: "2026-11-26T00:00:00Z",
          voice_purpose: "hardware_control",
          speech: {
            provider: "local",
            computer_id: "comp-1",
            model_id: "sensevoice-small",
            language: "auto",
            use_gpu: true,
            keep_loaded_seconds: 900,
            tenant_id: "tenant-1",
            owner_actor_id: "actor-1",
          },
        }),
      ),
    ).toEqual({
      provider: "local",
      computerId: "comp-1",
      modelId: "sensevoice-small",
      language: "auto",
      useGpu: true,
      keepLoadedSeconds: 900,
      tenantId: "tenant-1",
      ownerActorId: "actor-1",
    });
  });

  it("aborts a stale in-flight partial request once its segment final settles", async () => {
    let partialSignal: AbortSignal | undefined;
    let finalStarted = false;
    let resolveFinalDone!: () => void;
    const finalDone = new Promise<void>((resolve) => {
      resolveFinalDone = resolve;
    });
    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      partialIntervalMs: 100,
      segmentCloseMs: 200,
      createVad: async () => new ScriptedVad(),
      transcribe: async (input) => {
        if (input.partial) {
          partialSignal = input.signal;
          return await new Promise((_resolve, reject) => {
            input.signal.addEventListener("abort", () =>
              reject(new Error("aborted")),
            );
          });
        }
        finalStarted = true;
        resolveFinalDone();
        return { text: "final transcript" };
      },
    });
    const stream = await provider.open(new AbortController().signal);
    const events: ASREvent[] = [];
    const reading = (async () => {
      for await (const event of stream.events()) events.push(event);
    })();

    // Send 250ms speech to trigger an in-flight partial, then finalize.
    await sendChunked(stream, makePcm(250, 8_000));
    expect(partialSignal).toBeDefined();
    expect(partialSignal!.aborted).toBe(false);

    await stream.finalize!();
    await finalDone;
    await Promise.resolve();
    expect(partialSignal!.aborted).toBe(true);

    await stream.finish();
    await reading;
    await stream.close();
    expect(finalStarted).toBe(true);
    expect(events.find((e) => e.kind === "final")?.text).toBe(
      "final transcript",
    );
  });

  it("retains an in-flight partial caption across segment close and confirms it even on an empty final", async () => {
    let releasePartial!: (text: string) => void;
    let releaseFinal!: (text: string) => void;
    let partialSignal: AbortSignal | undefined;
    let finalQueued!: () => void;
    const finalStarted = new Promise<void>((resolve) => {
      finalQueued = resolve;
    });
    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      firstPartialMs: 150,
      partialIntervalMs: 700,
      segmentCloseMs: 200,
      turnEndMs: 600,
      createVad: async () => new ScriptedVad(),
      transcribe: async (input) => {
        if (input.partial) {
          partialSignal = input.signal;
          return await new Promise((resolve) => {
            releasePartial = (text) => resolve({ text });
          });
        }
        finalQueued();
        return await new Promise((resolve) => {
          releaseFinal = (text) => resolve({ text });
        });
      },
    });

    const dictation = await DictationASRStream.open(
      provider,
      new AbortController().signal,
    );
    const events: ASREvent[] = [];
    const reading = (async () => {
      for await (const event of dictation.events()) events.push(event);
    })();

    // Trigger an in-flight partial, then pause past segmentCloseMs so the final queues behind it.
    await sendChunked(dictation, makePcm(250, 8_000));
    expect(partialSignal).toBeDefined();
    expect(partialSignal!.aborted).toBe(false);

    await sendChunked(dictation, makePcm(250, 0));
    await finalStarted;
    expect(partialSignal!.aborted).toBe(false);

    // Single-worker order: the already-running partial settles before the queued final.
    releasePartial("live caption before close");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(
      events.some(
        (event) =>
          event.kind === "partial" &&
          event.text === "live caption before close",
      ),
    ).toBe(true);

    // Even when the subsequent final resolves empty, it must still confirm the
    // late-settled partial so DictationASRStream finishes without dictation_unconfirmed.
    releaseFinal("");
    await new Promise((resolve) => setTimeout(resolve, 10));
    await dictation.finish();
    await reading;
    await dictation.close();

    expect(events.some((event) => event.kind === "final")).toBe(true);
    expect(events.some((event) => event.kind === "turn_finalized")).toBe(false);
  });

  it("adapts first-partial delay and partial cadence to post-warmup decode latency", async () => {
    vi.useFakeTimers();
    try {
      let decodeLatencyMs = 80;
      let finishWarmup!: () => void;
      let isWarmupCall = true;
      const partialSnapshotsMs: number[] = [];
      const provider = new LocalASRProvider({
        mode: "chat_dictation",
        preRollMs: 0,
        segmentCloseMs: 280,
        turnEndMs: 600,
        firstPartialMs: 450,
        partialIntervalMs: 700,
        warmUp: true,
        createVad: async () => new ScriptedVad(),
        transcribe: async (input) => {
          if (isWarmupCall) {
            isWarmupCall = false;
            await new Promise<void>((resolve) => {
              finishWarmup = resolve;
            });
            return { text: "" };
          }
          if (input.partial) {
            const samples = (input.wav.byteLength - 44) / 2;
            partialSnapshotsMs.push(
              Math.round((samples / SAMPLE_RATE) * 1_000),
            );
          }
          await new Promise<void>((resolve) =>
            setTimeout(resolve, decodeLatencyMs),
          );
          return { text: input.partial ? "partial" : "final" };
        },
      });

      const stream = await provider.open(new AbortController().signal);
      const reading = (async () => {
        for await (const _event of stream.events()) {
          // drain
        }
      })();

      // Simulate a 6 s cold model load during warmUp; it must not poison steady-state pacing.
      vi.advanceTimersByTime(6_000);
      finishWarmup();
      await provider.engineSettled();

      // Fast backend (~80 ms): Turn 1 fires its first partial around 450 ms.
      await sendChunked(stream, makePcm(520, 8_000));
      expect(partialSnapshotsMs).toHaveLength(1);
      expect(partialSnapshotsMs[0]).toBeLessThan(600);
      await vi.advanceTimersByTimeAsync(100);
      await sendChunked(stream, makePcm(350, 0));
      await vi.advanceTimersByTimeAsync(100);

      // Slow down backend (~1000 ms) and run two slow final decodes so EWMA rises past 700 ms.
      decodeLatencyMs = 1_000;
      await sendChunked(stream, makePcm(300, 8_000));
      await sendChunked(stream, makePcm(350, 0));
      await vi.advanceTimersByTimeAsync(1_050);

      await sendChunked(stream, makePcm(300, 8_000));
      await sendChunked(stream, makePcm(350, 0));
      await vi.advanceTimersByTimeAsync(1_050);

      // With high observed latency, a 600 ms short utterance must NOT fire a doomed partial at 450 ms.
      const countBeforeShort = partialSnapshotsMs.length;
      await sendChunked(stream, makePcm(600, 8_000));
      expect(partialSnapshotsMs).toHaveLength(countBeforeShort);
      await sendChunked(stream, makePcm(350, 0));
      await vi.advanceTimersByTimeAsync(1_050);

      // A longer utterance still emits a partial once the adapted first-partial threshold elapses.
      await sendChunked(stream, makePcm(1_400, 8_000));
      expect(partialSnapshotsMs).toHaveLength(countBeforeShort + 1);
      expect(partialSnapshotsMs[countBeforeShort]!).toBeGreaterThan(700);
      await vi.advanceTimersByTimeAsync(1_050);

      const finishing = stream.finish();
      await vi.advanceTimersByTimeAsync(1_050);
      await finishing;
      await reading;
      await stream.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("maps AggregateError and nested cause network codes in voiceTrackFailureCode", () => {
    const refusedV6 = Object.assign(new Error("connect ECONNREFUSED ::1"), {
      code: "ECONNREFUSED",
    });
    const refusedV4 = Object.assign(
      new Error("connect ECONNREFUSED 127.0.0.1"),
      { code: "ECONNREFUSED" },
    );
    expect(
      voiceTrackFailureCode(new AggregateError([refusedV6, refusedV4], "")),
    ).toBe("network_refused");
    expect(
      voiceTrackFailureCode(new Error("wrapped", { cause: refusedV4 })),
    ).toBe("network_refused");
  });

  it("does not launch a partial during trailing silence on a short utterance", async () => {
    const calls: Array<{ partial: boolean; bytes: number }> = [];
    let workerBusy = false;
    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      createVad: async () => new RmsSpeechActivityDetector(),
      transcribe: async (input) => {
        // Simulate a single-worker backend that rejects concurrent overlap.
        expect(workerBusy).toBe(false);
        workerBusy = true;
        calls.push({ partial: input.partial, bytes: input.wav.byteLength });
        await new Promise((resolve) => setTimeout(resolve, 15));
        workerBusy = false;
        return { text: input.partial ? "partial" : "yes" };
      },
    });

    const stream = await provider.open(new AbortController().signal);
    const events: ASREvent[] = [];
    const draining = (async () => {
      for await (const event of stream.events()) events.push(event);
    })();

    // 240 ms short reply followed by 1200 ms trailing silence: crosses the
    // 450 ms first-partial threshold during silence, then closes at ~640 ms.
    await sendChunked(stream, makePcm(240, 8_000));
    await sendChunked(stream, makePcm(1_200, 0));
    await stream.finish();
    await draining;
    await stream.close();

    expect(calls.filter((call) => call.partial)).toHaveLength(0);
    expect(calls.filter((call) => !call.partial)).toHaveLength(1);
    expect(events.find((event) => event.kind === "final")?.text).toBe("yes");
    expect(events.some((event) => event.kind === "utterance_end")).toBe(true);
  });

  it("fires the first partial early during continuous speech and resumes immediately after a brief pause", async () => {
    const partialSnapshotsMs: number[] = [];
    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      createVad: async () => new RmsSpeechActivityDetector(),
      transcribe: async (input) => {
        if (input.partial) {
          const samples = (input.wav.byteLength - 44) / 2;
          partialSnapshotsMs.push(Math.round((samples / 16_000) * 1_000));
        }
        return { text: input.partial ? "live words" : "final words" };
      },
    });

    const stream = await provider.open(new AbortController().signal);
    const draining = (async () => {
      for await (const _event of stream.events()) {
        // drain
      }
    })();

    // Continuous speech triggers the first partial around 450 ms (< 700 ms).
    await sendChunked(stream, makePcm(550, 8_000));
    expect(partialSnapshotsMs).toHaveLength(1);
    await sendChunked(stream, makePcm(1_200, 0));

    // Second utterance: 240 ms speech + 280 ms brief pause (crosses 450 ms while
    // silent, below 400 ms segment close) -> no partial during the pause, then
    // dispatches immediately once speech resumes.
    const countBeforeSecond = partialSnapshotsMs.length;
    await sendChunked(stream, makePcm(240, 8_000));
    await sendChunked(stream, makePcm(280, 0));
    expect(partialSnapshotsMs.length).toBe(countBeforeSecond);

    await sendChunked(stream, makePcm(64, 8_000));
    expect(partialSnapshotsMs.length).toBe(countBeforeSecond + 1);

    await stream.finish();
    await draining;
    await stream.close();
  });

  it("skips partial decodes while a final decode is queued and resumes once backlog drains", async () => {
    let releaseFirstFinal!: () => void;
    const firstFinalStarted = new Promise<void>((resolve) => {
      releaseFirstFinal = resolve;
    });
    let unblockFinal!: () => void;
    const finalGate = new Promise<void>((resolve) => {
      unblockFinal = resolve;
    });
    let finalCount = 0;
    let partialCount = 0;

    const provider = new LocalASRProvider({
      mode: "hardware_control",
      partialIntervalMs: 300,
      segmentCloseMs: 400,
      createVad: async () => new RmsSpeechActivityDetector(),
      transcribe: async (input) => {
        if (input.partial) {
          partialCount += 1;
          return { text: `partial ${partialCount}` };
        }
        finalCount += 1;
        if (finalCount === 1) {
          releaseFirstFinal();
          await finalGate;
        }
        return { text: `final ${finalCount}` };
      },
    });

    const stream = await provider.open(new AbortController().signal);
    const events: ASREvent[] = [];
    let resolveFirstFinalEvent!: () => void;
    const firstFinalEmitted = new Promise<void>((resolve) => {
      resolveFirstFinalEvent = resolve;
    });
    const draining = (async () => {
      for await (const event of stream.events()) {
        events.push(event);
        if (event.kind === "final") resolveFirstFinalEvent();
      }
    })();

    // First utterance + silence closes segment 1 and queues final #1.
    await sendChunked(stream, makePcm(250, 8_000));
    await sendChunked(stream, makePcm(450, 0));
    await firstFinalStarted;
    const partialsBeforeBacklog = partialCount;

    // While final #1 is still running, feed 1s of new speech: partials must be skipped.
    await sendChunked(stream, makePcm(1_000, 8_000));
    expect(partialCount).toBe(partialsBeforeBacklog);

    // Unblock final #1 and let it settle; subsequent speech resumes partials.
    unblockFinal();
    await firstFinalEmitted;
    await sendChunked(stream, makePcm(400, 8_000));
    expect(partialCount).toBeGreaterThan(partialsBeforeBacklog);

    await stream.finish();
    await draining;
    expect(events.filter((e) => e.kind === "final").length).toBe(2);
    await stream.close();
  });

  it("soft-cuts long dictation segments at a brief breath pause and caps unbroken dictation at 10 s", async () => {
    const finalDurationsMs: number[] = [];
    const partialDurationsMs: number[] = [];
    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      preRollMs: 0,
      createVad: async () => new ScriptedVad(),
      transcribe: async (input) => {
        const durMs = Math.round(((input.wav.length - 44) / 2 / 16_000) * 1000);
        if (input.partial) {
          partialDurationsMs.push(durMs);
          return { text: `partial ${partialDurationsMs.length}` };
        }
        finalDurationsMs.push(durMs);
        return { text: `clause ${finalDurationsMs.length}` };
      },
    });

    const stream = await provider.open(new AbortController().signal);
    const events: ASREvent[] = [];
    const reading = (async () => {
      for await (const event of stream.events()) events.push(event);
    })();

    // 5.6 s continuous speech + 220 ms breath pause (< 400 ms segmentCloseMs) + 2 s more speech.
    // The breath pause soft-cuts clause 1 without ending the turn, so clause 2 partials reset small.
    await sendChunked(stream, makePcm(5_600, 8_000));
    await sendChunked(stream, makePcm(220, 0));
    await Promise.resolve();
    await Promise.resolve();
    expect(finalDurationsMs).toHaveLength(1);
    expect(events.some((e) => e.kind === "utterance_end")).toBe(false);

    const partialsBeforeClause2 = partialDurationsMs.length;
    await sendChunked(stream, makePcm(2_000, 8_000));
    await Promise.resolve();
    await Promise.resolve();
    expect(partialDurationsMs.length).toBeGreaterThan(partialsBeforeClause2);
    // Clause 2's first partial must be short (< 2 s), not re-decoding the prior 5.8 s.
    expect(partialDurationsMs[partialsBeforeClause2]!).toBeLessThan(2_000);

    // Finish turn with silence.
    await sendChunked(stream, makePcm(1_000, 0));
    await Promise.resolve();
    await Promise.resolve();
    expect(events.filter((e) => e.kind === "utterance_end")).toHaveLength(1);

    // Now test 11 s of completely unbroken speech: default dictation max segment (10 s) must split it.
    const finalsBeforeLong = finalDurationsMs.length;
    await sendChunked(stream, makePcm(11_000, 8_000));
    await sendChunked(stream, makePcm(1_000, 0));
    await stream.finish();
    await reading;
    await stream.close();

    expect(finalDurationsMs.length - finalsBeforeLong).toBeGreaterThanOrEqual(
      2,
    );
    for (const dur of finalDurationsMs.slice(finalsBeforeLong)) {
      expect(dur).toBeLessThanOrEqual(10_100);
    }
  });

  it("paces subsequent partials after a slow partial finishes while speech keeps arriving", async () => {
    vi.useFakeTimers();
    try {
      let releaseSlowPartial!: () => void;
      let partialCount = 0;
      const provider = new LocalASRProvider({
        mode: "chat_dictation",
        preRollMs: 0,
        createVad: async () => new ScriptedVad(),
        transcribe: async (input) => {
          if (input.partial) {
            partialCount += 1;
            if (partialCount === 1) {
              await new Promise<void>((resolve) => {
                releaseSlowPartial = resolve;
              });
            }
            return { text: `p${partialCount}` };
          }
          return { text: "final" };
        },
      });

      const stream = await provider.open(new AbortController().signal);
      const reading = (async () => {
        for await (const _event of stream.events()) {
          // drain
        }
      })();

      // Trigger first partial around 450 ms (512-sample / 32 ms windows).
      await sendChunked(stream, makePcm(550, 8_000));
      expect(partialCount).toBe(1);

      // Simulate 800 ms of speech arriving while partial #1 is still busy on CPU.
      vi.advanceTimersByTime(800);
      await sendChunked(stream, makePcm(800, 8_000));
      expect(partialCount).toBe(1);

      // Partial #1 completes after 800 ms: next 100 ms chunk should NOT immediately re-lock the worker.
      releaseSlowPartial();
      await Promise.resolve();
      await Promise.resolve();
      await sendChunked(stream, makePcm(100, 8_000));
      expect(partialCount).toBe(1);

      // Once the post-partial cooldown (~360 ms) elapses with fresh speech, partial #2 fires.
      await sendChunked(stream, makePcm(350, 8_000));
      expect(partialCount).toBe(2);

      await stream.finish();
      await reading;
      await stream.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops buffered speech when discardPending is called so trailing silence emits no duplicate final", async () => {
    const events: ASREvent[] = [];
    let finalTranscribeCalls = 0;
    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      preRollMs: 0,
      segmentCloseMs: 200,
      turnEndMs: 400,
      partialIntervalMs: 300,
      createVad: async () => new ScriptedVad(),
      transcribe: async (input) => {
        if (!input.partial) finalTranscribeCalls += 1;
        return { text: "Do you have some background of me." };
      },
    });

    const stream = await provider.open(new AbortController().signal);
    const reading = (async () => {
      for await (const event of stream.events()) {
        events.push(event);
      }
    })();

    // Speak long enough for a partial, leaving the segment still open.
    await sendChunked(stream, makePcm(450, 8_000));
    await new Promise((r) => setTimeout(r, 20));
    expect(events.some((e) => e.kind === "partial")).toBe(true);

    // Caller commits the turn on the partial and discards pending local ASR audio.
    stream.discardPending?.();

    // Subsequent silence after reply finishes must not flush the old segment.
    await sendChunked(stream, makePcm(500, 0));
    await stream.finish();
    await reading;
    await stream.close();

    expect(finalTranscribeCalls).toBe(0);
    expect(events.filter((e) => e.kind === "final")).toHaveLength(0);
  });

  it("isolates short-clip first-partial pacing from outlier spikes and long finals when durationAwarePacing is enabled", async () => {
    vi.useFakeTimers();
    try {
      let decodeLatencyMs = 1_500;
      const partialSnapshotsMs: number[] = [];
      const provider = new LocalASRProvider({
        mode: "chat_dictation",
        preRollMs: 0,
        segmentCloseMs: 280,
        turnEndMs: 900,
        firstPartialMs: 500,
        firstPartialCapMs: 750,
        partialIntervalMs: 700,
        partialIntervalCapMs: 1_100,
        postPartialCooldownCapMs: 350,
        durationAwarePacing: true,
        createVad: async () => new ScriptedVad(),
        transcribe: async (input) => {
          if (input.partial) {
            const samples = (input.wav.byteLength - 44) / 2;
            partialSnapshotsMs.push(
              Math.round((samples / SAMPLE_RATE) * 1_000),
            );
          }
          await new Promise<void>((resolve) =>
            setTimeout(resolve, decodeLatencyMs),
          );
          return { text: input.partial ? "partial" : "final" };
        },
      });

      const stream = await provider.open(new AbortController().signal);
      const reading = (async () => {
        for await (const _event of stream.events()) {
          // drain
        }
      })();

      // Turn 1: trigger a 1500 ms outlier spike on a short 600 ms clip.
      await sendChunked(stream, makePcm(600, 8_000));
      expect(partialSnapshotsMs).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_550);
      decodeLatencyMs = 650;
      await sendChunked(stream, makePcm(350, 0));
      await vi.advanceTimersByTimeAsync(700);

      // Turn 2: despite the 1500 ms spike, first partial stays capped at <= 750 ms (never 1500 ms).
      decodeLatencyMs = 200;
      await sendChunked(stream, makePcm(820, 8_000));
      expect(partialSnapshotsMs).toHaveLength(2);
      expect(partialSnapshotsMs[1]!).toBeLessThanOrEqual(820);
      await vi.advanceTimersByTimeAsync(250);
      await sendChunked(stream, makePcm(350, 0));
      await vi.advanceTimersByTimeAsync(250);

      // Turn 3: a long 3.2 s final taking 520 ms must not push the next short first partial back up.
      decodeLatencyMs = 200;
      await sendChunked(stream, makePcm(3_200, 8_000));
      await vi.advanceTimersByTimeAsync(250);
      decodeLatencyMs = 520;
      await sendChunked(stream, makePcm(350, 0));
      await vi.advanceTimersByTimeAsync(560);

      // Turn 4: short clip recovers near base firstPartialMs (~500-600 ms).
      const beforeTurn4 = partialSnapshotsMs.length;
      decodeLatencyMs = 200;
      await sendChunked(stream, makePcm(620, 8_000));
      expect(partialSnapshotsMs.length).toBe(beforeTurn4 + 1);
      await vi.advanceTimersByTimeAsync(250);

      const finishPromise = stream.finish();
      await vi.advanceTimersByTimeAsync(300);
      await finishPromise;
      await reading;
      await stream.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reuses a completed or in-flight fresh partial as the final and falls back when new speech arrives or partial fails", async () => {
    const events: ASREvent[] = [];
    let partialCalls = 0;
    let finalCalls = 0;
    let releaseInFlightPartial: ((text: string) => void) | undefined;
    let rejectInFlightPartial: ((err: Error) => void) | undefined;
    let mode: "instant" | "inflight_ok" | "inflight_empty" = "instant";

    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      preRollMs: 0,
      segmentCloseMs: 200,
      turnEndMs: 600,
      firstPartialMs: 300,
      partialIntervalMs: 700,
      reusePartialMaxNewSpeechMs: 64,
      createVad: async () => new ScriptedVad(),
      transcribe: async (input) => {
        if (input.partial) {
          partialCalls += 1;
          if (mode === "instant") return { text: "Hello world" };
          return await new Promise((resolve, reject) => {
            releaseInFlightPartial = (text) => resolve({ text });
            rejectInFlightPartial = reject;
          });
        }
        finalCalls += 1;
        return { text: `final-${finalCalls}` };
      },
    });

    const stream = await provider.open(new AbortController().signal);
    const reading = (async () => {
      for await (const event of stream.events()) events.push(event);
    })();

    // Case 1: completed partial with 0 ms new speech -> promoted to final with no second decode.
    await sendChunked(stream, makePcm(352, 8_000));
    await new Promise((r) => setTimeout(r, 10));
    expect(partialCalls).toBe(1);
    await sendChunked(stream, makePcm(256, 0));
    await new Promise((r) => setTimeout(r, 10));
    expect(finalCalls).toBe(0);
    expect(events.filter((e) => e.kind === "final").map((e) => e.text)).toEqual(
      ["Hello world"],
    );

    // Case 2: > 64 ms new speech after partial -> runs a real final decode.
    await sendChunked(stream, makePcm(352, 8_000));
    await new Promise((r) => setTimeout(r, 10));
    await sendChunked(stream, makePcm(160, 8_000));
    await sendChunked(stream, makePcm(256, 0));
    await new Promise((r) => setTimeout(r, 10));
    expect(finalCalls).toBe(1);
    expect(events.filter((e) => e.kind === "final").at(-1)?.text).toBe(
      "final-1",
    );

    // Case 3: in-flight partial covering the utterance -> awaited and promoted without a second decode.
    mode = "inflight_ok";
    await sendChunked(stream, makePcm(352, 8_000));
    await sendChunked(stream, makePcm(256, 0));
    await new Promise((r) => setTimeout(r, 10));
    expect(finalCalls).toBe(1);
    releaseInFlightPartial!("In-flight caption");
    await new Promise((r) => setTimeout(r, 15));
    expect(finalCalls).toBe(1);
    expect(events.filter((e) => e.kind === "final").at(-1)?.text).toBe(
      "In-flight caption",
    );

    // Case 4: in-flight partial returning empty text -> cleanly falls back to a real final decode.
    mode = "inflight_empty";
    await sendChunked(stream, makePcm(352, 8_000));
    await sendChunked(stream, makePcm(256, 0));
    await new Promise((r) => setTimeout(r, 10));
    releaseInFlightPartial!("");
    await new Promise((r) => setTimeout(r, 15));
    expect(finalCalls).toBe(2);
    expect(events.filter((e) => e.kind === "final").at(-1)?.text).toBe(
      "final-2",
    );
    expect(rejectInFlightPartial).toBeDefined();

    await stream.finish();
    await reading;
    await stream.close();
  });

  it("supports custom softCutMinMs and softCutPauseMs alongside maxSegmentMs", async () => {
    const finalAudioDurationsMs: number[] = [];
    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      preRollMs: 0,
      segmentCloseMs: 280,
      turnEndMs: 900,
      softCutMinMs: 2_800,
      softCutPauseMs: 140,
      maxSegmentMs: 5_500,
      partialIntervalMs: 10_000,
      createVad: async () => new ScriptedVad(),
      transcribe: async (input) => {
        if (!input.partial) {
          finalAudioDurationsMs.push(
            Math.round(((input.wav.byteLength - 44) / 2 / SAMPLE_RATE) * 1_000),
          );
        }
        return { text: "clause" };
      },
    });

    const stream = await provider.open(new AbortController().signal);
    const reading = (async () => {
      for await (const _event of stream.events()) {
        // drain
      }
    })();

    // Speak 2.9 s, pause briefly for 160 ms (>= 140 ms softCutPauseMs, < 280 ms segmentCloseMs), then continue 1.2 s.
    await sendChunked(stream, makePcm(2_912, 8_000));
    await sendChunked(stream, makePcm(160, 0));
    await sendChunked(stream, makePcm(1_216, 8_000));
    await sendChunked(stream, makePcm(320, 0));
    await stream.finish();
    await reading;
    await stream.close();

    expect(finalAudioDurationsMs).toHaveLength(2);
    expect(finalAudioDurationsMs[0]!).toBeGreaterThanOrEqual(2_900);
    expect(finalAudioDurationsMs[0]!).toBeLessThan(3_300);
    expect(finalAudioDurationsMs[1]!).toBeLessThan(1_800);
  });

  it("accepts precomputed vadActivities when externalVad is enabled without opening an internal VAD", async () => {
    const events: ASREvent[] = [];
    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      preRollMs: 0,
      segmentCloseMs: 160,
      turnEndMs: 400,
      partialIntervalMs: 10_000,
      externalVad: true,
      transcribe: async () => ({ text: "External VAD works" }),
    });

    const stream = await provider.open(new AbortController().signal);
    const reading = (async () => {
      for await (const event of stream.events()) events.push(event);
    })();

    let throughSample = 0;
    const pushWindow = async (speech: boolean) => {
      throughSample += 512;
      await stream.sendPCM(new Int16Array(512), [
        {
          throughSample,
          speech,
          levelDb: speech ? -20 : -60,
          probability: speech ? 0.95 : 0.05,
        },
      ]);
    };

    for (let i = 0; i < 6; i += 1) await pushWindow(true);
    for (let i = 0; i < 6; i += 1) await pushWindow(false);

    await stream.finish();
    await reading;
    await stream.close();

    expect(events.filter((e) => e.kind === "final").map((e) => e.text)).toEqual(
      ["External VAD works"],
    );
  });

  it("holds short opening segments across brief breath pauses when shortSegmentCloseMs is configured", async () => {
    const finalAudioDurationsMs: number[] = [];
    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      preRollMs: 0,
      segmentCloseMs: 280,
      shortSegmentCloseMs: 650,
      shortSegmentMaxSpeechMs: 1_200,
      turnEndMs: 900,
      partialIntervalMs: 10_000,
      createVad: async () => new ScriptedVad(),
      transcribe: async (input) => {
        if (!input.partial) {
          finalAudioDurationsMs.push(
            Math.round(((input.wav.byteLength - 44) / 2 / SAMPLE_RATE) * 1_000),
          );
        }
        return { text: "Hey, good afternoon." };
      },
    });

    const stream = await provider.open(new AbortController().signal);
    const reading = (async () => {
      for await (const _event of stream.events()) {
        // drain
      }
    })();

    // Short 320 ms opening ("Hey"), brief 384 ms pause (>= 280 ms, < 650 ms),
    // then 1,024 ms continuation ("good afternoon"): must decode as ONE segment.
    await sendChunked(stream, makePcm(320, 8_000));
    await sendChunked(stream, makePcm(384, 0));
    await sendChunked(stream, makePcm(1_024, 8_000));
    // Total detected speech is now 1,344 ms (>= 1,200 ms), so normal 280 ms pause closes it.
    await sendChunked(stream, makePcm(320, 0));

    // Standalone short 320 ms utterance still closes promptly on explicit finalize().
    await sendChunked(stream, makePcm(320, 8_000));
    await sendChunked(stream, makePcm(320, 0));
    await stream.finalize?.();

    await stream.finish();
    await reading;
    await stream.close();

    expect(finalAudioDurationsMs).toHaveLength(2);
    expect(finalAudioDurationsMs[0]!).toBeGreaterThanOrEqual(1_600);
    expect(finalAudioDurationsMs[1]!).toBeGreaterThanOrEqual(500);
    expect(finalAudioDurationsMs[1]!).toBeLessThan(900);
  });

  it("aborts an in-flight final decode on discardPending() and swallows its abort error without failing the stream", async () => {
    let callCount = 0;
    let firstFinalSignal: AbortSignal | undefined;
    let firstFinalStarted!: () => void;
    const firstFinalStartedPromise = new Promise<void>((resolve) => {
      firstFinalStarted = resolve;
    });

    const transcribeFn = vi.fn(
      async (input: { partial: boolean; signal: AbortSignal }) => {
        if (input.partial) return { text: "" };
        callCount += 1;
        if (callCount === 1) {
          firstFinalSignal = input.signal;
          firstFinalStarted();
          return await new Promise<{ text: string }>((_resolve, reject) => {
            input.signal.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        }
        return { text: "Fresh turn after discard." };
      },
    );

    const provider = new LocalASRProvider({
      mode: "chat_dictation",
      segmentCloseMs: 280,
      turnEndMs: 900,
      firstPartialMs: 5_000,
      partialIntervalMs: 5_000,
      transcribe: transcribeFn,
      createVad: async () => new ScriptedVad(),
    });
    const stream = await provider.open(new AbortController().signal);
    const events: ASREvent[] = [];
    const reading = (async () => {
      for await (const ev of stream.events()) events.push(ev);
    })();

    // Utterance 1 closes and starts an in-flight final decode.
    await sendChunked(stream, makePcm(320, 8_000));
    await sendChunked(stream, makePcm(320, 0));
    await firstFinalStartedPromise;
    expect(firstFinalSignal?.aborted).toBe(false);

    // Discarding pending state aborts the in-flight final decode cleanly.
    stream.discardPending?.();
    expect(firstFinalSignal?.aborted).toBe(true);

    // Utterance 2 must transcribe normally without the stream failing.
    await sendChunked(stream, makePcm(320, 8_000));
    await sendChunked(stream, makePcm(320, 0));
    await stream.finish();
    await reading;
    await stream.close();

    const finals = events.filter((ev) => ev.kind === "final");
    expect(finals.map((ev) => ev.text)).toEqual(["Fresh turn after discard."]);
  });
});
