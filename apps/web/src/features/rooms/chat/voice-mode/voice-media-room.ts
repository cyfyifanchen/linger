import { bounded } from "@/features/rooms/voice-control/voice-media-connection";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubVoiceSession } from "@/features/teamhub/teamhub-types";

/**
 * Helpers for the Voice Mode dictation transport: the microphone lease,
 * VoiceSession cleanup and the level meter.
 */

/** Bounded lease acquisition; a lease granted after abandonment is released. */
export async function acquireVoiceMicrophone(
  acquire: () => Promise<() => Promise<void>>,
  signal: AbortSignal,
) {
  const acquiring = acquire();
  try {
    const release = await bounded(acquiring, 5_000, signal);
    signal.throwIfAborted();
    return release;
  } catch (error) {
    void acquiring.then((release) => release()).catch(() => undefined);
    throw error;
  }
}

/**
 * The failure that ends a session still waiting to listen. A publisher
 * marked absent is not one: on a slow network TeamHub can look before the
 * browser has joined, and its next check clears the mark once the browser is there.
 */
export function sessionReadinessFailure(session: TeamHubVoiceSession) {
  const code = session.last_failure_code;
  return code && code !== "publisher_absent" ? code : undefined;
}

/** Closes a VoiceSession whose creation finishes after the caller gave up. */
export function closeAbandonedVoiceSession(
  client: TeamHubClient,
  creating: Promise<TeamHubVoiceSession>,
  abandoned: () => boolean,
) {
  void creating.then(
    (created) => {
      if (abandoned()) void closeVoiceSessionQuietly(client, created.id);
    },
    () => undefined,
  );
}

export function closeVoiceSessionQuietly(
  client: TeamHubClient,
  voiceSessionId: string,
) {
  return teamHubData(
    client.api.DELETE("/v0/voice-sessions/{voiceSessionId}", {
      params: { path: { voiceSessionId } },
      signal: AbortSignal.timeout(5_000),
      keepalive: true,
    }),
  ).catch(() => undefined);
}

export function smoothVoiceLevel(previous: number, raw: number) {
  const noiseFloor = 0.04;
  const normalized =
    raw <= noiseFloor ? 0 : Math.min(1, (raw - noiseFloor) / (1 - noiseFloor));
  const coefficient = normalized > previous ? 0.45 : 0.16;
  return previous + (normalized - previous) * coefficient;
}

/** Strictly digital-zero PCM ceiling (~-120 dBFS), well below real mic noise. */
export const SILENT_MICROPHONE_ZERO_EPSILON = 1e-6;
/** Sustained all-zero duration before warning that microphone capture is silenced. */
export const SILENT_MICROPHONE_THRESHOLD_MS = 5_500;
const SILENT_MICROPHONE_MIN_SAMPLES = 10;
const SILENT_MICROPHONE_MAX_STEP_MS = 250;
const AUDIO_LEVEL_SAMPLE_MS = 50;

export interface SilentMicrophoneDetectorOptions {
  readonly thresholdMs?: number;
  readonly epsilon?: number;
  readonly minSamples?: number;
  readonly maxStepMs?: number;
}

export interface SilentMicrophoneDetector {
  /**
   * Feeds one raw time-domain PCM frame. Returns true once active capture stays
   * strictly at digital zero across the threshold window, and clears as soon as
   * capture becomes inactive (muted/suspended) or any non-zero sample arrives.
   */
  sample(samples: ArrayLike<number>, nowMs: number, active: boolean): boolean;
  reset(): boolean;
  isSilent(): boolean;
}

export function createSilentMicrophoneDetector(
  options: SilentMicrophoneDetectorOptions = {},
): SilentMicrophoneDetector {
  const thresholdMs = options.thresholdMs ?? SILENT_MICROPHONE_THRESHOLD_MS;
  const epsilon = options.epsilon ?? SILENT_MICROPHONE_ZERO_EPSILON;
  const minSamples = options.minSamples ?? SILENT_MICROPHONE_MIN_SAMPLES;
  const maxStepMs = options.maxStepMs ?? SILENT_MICROPHONE_MAX_STEP_MS;

  let silent = false;
  let silentMs = 0;
  let silentSamples = 0;
  let lastActiveAt: number | undefined;

  const clear = (): boolean => {
    silentMs = 0;
    silentSamples = 0;
    lastActiveAt = undefined;
    silent = false;
    return false;
  };

  return {
    sample(samples, nowMs, active) {
      if (!active || samples.length === 0) return clear();
      let peak = 0;
      for (let i = 0; i < samples.length; i += 1) {
        const magnitude = Math.abs(samples[i] ?? 0);
        if (magnitude > peak) peak = magnitude;
      }
      if (peak > epsilon) return clear();
      const step =
        lastActiveAt === undefined
          ? 0
          : Math.min(maxStepMs, Math.max(0, nowMs - lastActiveAt));
      lastActiveAt = nowMs;
      silentMs += step;
      silentSamples += 1;
      if (silentMs >= thresholdMs && silentSamples >= minSamples) {
        silent = true;
      }
      return silent;
    },
    reset: clear,
    isSilent: () => silent,
  };
}

export interface ObserveAudioLevelOptions {
  /** Notified when sustained digital-zero capture starts or recovers. */
  readonly onSilenceChange?: (silent: boolean) => void;
  readonly silenceThresholdMs?: number;
}

/** Analyse a track already in the page; never request a second microphone. */
export function observeAudioLevel(
  track: MediaStreamTrack,
  update: (level: number) => void,
  options?: ObserveAudioLevelOptions,
) {
  if (typeof AudioContext === "undefined") return () => undefined;
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.fftSize = 256;
  const source = context.createMediaStreamSource(new MediaStream([track]));
  source.connect(analyser);
  const data = new Float32Array(analyser.fftSize);
  const detector = options?.onSilenceChange
    ? createSilentMicrophoneDetector({
        thresholdMs: options.silenceThresholdMs,
      })
    : undefined;
  let smoothed = 0;
  let reportedSilent = false;
  let disposed = false;
  const notifySilence = (next: boolean) => {
    if (next === reportedSilent) return;
    reportedSilent = next;
    options?.onSilenceChange?.(next);
  };
  const sample = () => {
    if (disposed) return;
    analyser.getFloatTimeDomainData(data);
    let sumSquares = 0;
    for (let i = 0; i < data.length; i += 1) {
      const value = data[i] ?? 0;
      sumSquares += value * value;
    }
    const rms = Math.sqrt(sumSquares / data.length);
    smoothed = smoothVoiceLevel(smoothed, Math.min(1, rms * 8));
    update(smoothed);
    if (detector) {
      const active =
        context.state === "running" &&
        track.readyState === "live" &&
        track.enabled &&
        !track.muted;
      notifySilence(detector.sample(data, performance.now(), active));
    }
  };
  void context.resume().catch(() => undefined);
  // Interval polling keeps running while a floating voice window holds the
  // hidden main window unthrottled, where requestAnimationFrame can pause.
  const timer = globalThis.setInterval(sample, AUDIO_LEVEL_SAMPLE_MS);
  return () => {
    disposed = true;
    globalThis.clearInterval(timer);
    if (reportedSilent) notifySilence(false);
    source.disconnect();
    analyser.disconnect();
    void context.close().catch(() => undefined);
  };
}

/** Watches an active microphone track for sustained all-zero PCM input. */
export function observeMicrophoneSilence(
  track: MediaStreamTrack,
  onSilenceChange: (silent: boolean) => void,
  options?: { readonly silenceThresholdMs?: number },
) {
  return observeAudioLevel(track, () => undefined, {
    onSilenceChange,
    silenceThresholdMs: options?.silenceThresholdMs,
  });
}

export { bounded } from "@/features/rooms/voice-control/voice-media-connection";
