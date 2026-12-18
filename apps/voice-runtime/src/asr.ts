import type { SpeechActivity } from "./voice-activity.js";

export interface ASRWord {
  startOffsetMs: number;
  endOffsetMs: number;
  textStart: number;
  textEnd: number;
}

export interface ASREvent {
  kind:
    | "partial"
    | "final"
    | "progress"
    | "utterance_end"
    | "finalization_ack"
    | "turn_finalized";
  startOffsetMs: number;
  endOffsetMs: number;
  committedThroughMs?: number;
  text?: string;
  language?: string;
  /** Token durations keep mixed windows additive across a spoken turn. */
  languageMs?: ReadonlyMap<string, number>;
  words?: ASRWord[];
  speakerId?: string;
}

export function speechLanguage(tag?: string): string | undefined {
  const language = tag?.trim().toLowerCase().split(/[-_]/, 1)[0];
  if (!language || language === "auto" || language === "und") return;
  if (language === "cmn" || language === "yue" || language === "chinese")
    return "zh";
  return language === "english" ? "en" : language;
}

export function addSpeechDuration(
  totals: Map<string, number>,
  tag: string | undefined,
  ms: number,
) {
  const language = speechLanguage(tag);
  if (!language || !Number.isFinite(ms) || ms <= 0) return;
  totals.set(language, (totals.get(language) ?? 0) + ms);
}

export function dominantLanguage(totals: ReadonlyMap<string, number>) {
  let best: string | undefined;
  let longest = 0;
  for (const [language, ms] of totals) {
    if (ms <= longest) continue;
    best = language;
    longest = ms;
  }
  return best;
}

export function speakerIdFromZeroBased(
  index: number | undefined | null,
): string | undefined {
  if (index == null || !Number.isInteger(index) || index < 0) return undefined;
  return `spk_${index + 1}`;
}

export function speakerIdFromOneBased(
  index: number | undefined | null,
): string | undefined {
  if (index == null || !Number.isInteger(index) || index < 1) return undefined;
  return `spk_${index}`;
}

export function asrEventBytes(event: ASREvent) {
  return Buffer.byteLength(event.text ?? "") + (event.words?.length ?? 0) * 32;
}

export function offsetASREvent(event: ASREvent, baseMs: number): ASREvent {
  const result = {
    ...event,
    startOffsetMs: event.startOffsetMs + baseMs,
    endOffsetMs: event.endOffsetMs + baseMs,
  };
  if (event.committedThroughMs !== undefined)
    result.committedThroughMs = event.committedThroughMs + baseMs;
  if (event.words)
    result.words = event.words.map((word) => ({
      ...word,
      startOffsetMs: word.startOffsetMs + baseMs,
      endOffsetMs: word.endOffsetMs + baseMs,
    }));
  return result;
}

export function transcriptCharacters(text: string) {
  const characters: { value: string; start: number; end: number }[] = [];
  let offset = 0;
  for (const character of text) {
    for (const value of character.normalize("NFKC")) {
      if (!/[\s\p{P}]/u.test(value))
        characters.push({
          value,
          start: offset,
          end: offset + character.length,
        });
    }
    offset += character.length;
  }
  return characters;
}

export interface ASRStream {
  /** A brief, now quiet onset below this recognizer's decode floor. Audio can resume provisionally. */
  readonly belowDecodeThresholdAfterPause?: boolean;
  sendPCM(
    frame: Int16Array,
    vadActivities?: readonly SpeechActivity[],
  ): Promise<void>;
  /** Writes a non-closing turn boundary; acknowledgement arrives in events(). */
  finalize?(): Promise<void>;
  /** Discards any buffered speech and suppresses in-flight decodes for an already-committed turn. */
  discardPending?(): void;
  finish(): Promise<void>;
  events(): AsyncIterable<ASREvent>;
  close(): Promise<void>;
}

export interface ASRProvider {
  open(signal: AbortSignal): Promise<ASRStream>;
  /**
   * True while an engine that keeps loading after open() resolved (a local
   * speech model) is not ready to transcribe yet. Absent: always ready.
   */
  engineLoading?(): boolean;
  /** Settles when the current engine load ends, whether it loaded or failed. */
  engineSettled?(): Promise<void>;
}
