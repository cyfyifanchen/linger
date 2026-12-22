import type {
  TeamHubLocalTtsErrorCode,
  TeamHubLocalTtsFallbackReason,
  TeamHubLocalTtsModel,
  TeamHubLocalTtsView,
  TeamHubLocalTtsVoice,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { voiceSettingsMessages as m } from "./voice-settings.messages";
import { fallbackReasonCopy } from "./voice-speech-copy";

type KnownTtsErrorCode =
  | TeamHubLocalTtsErrorCode
  | "LOCAL_TTS_SYNTHESIZE_FAILED"
  | "LOCAL_TTS_UNSUPPORTED"
  | "LOCAL_TTS_VOICE_UNKNOWN";

const ttsActionErrorMessages: Record<KnownTtsErrorCode, Message<string>> = {
  LOCAL_COMPUTER_OFFLINE: m.errorComputerOffline,
  LOCAL_TTS_ACTION_FAILED: m.ttsErrorActionFailed,
  LOCAL_TTS_ACTION_FORBIDDEN: m.ttsErrorForbidden,
  LOCAL_TTS_ACTION_UNCONFIRMED: m.errorActionUnconfirmed,
  LOCAL_TTS_DISK_INSUFFICIENT: m.errorDiskInsufficient,
  LOCAL_TTS_INVALID_STATE: m.errorInvalidState,
  LOCAL_TTS_JOB_RUNNING: m.ttsErrorJobRunning,
  LOCAL_TTS_MEMORY_INSUFFICIENT: m.errorMemoryInsufficient,
  LOCAL_TTS_MODEL_UNKNOWN: m.ttsErrorModelUnknown,
  LOCAL_TTS_PLATFORM_UNSUPPORTED: m.ttsErrorPlatformUnsupported,
  LOCAL_TTS_SERVICE_UNAVAILABLE: m.ttsErrorServiceUnavailable,
  LOCAL_TTS_SYNTHESIZE_FAILED: m.ttsErrorSynthesizeFailed,
  LOCAL_TTS_UNAVAILABLE: m.ttsErrorUnavailable,
  LOCAL_TTS_UNSUPPORTED: m.ttsErrorUnsupported,
  LOCAL_TTS_VOICE_UNKNOWN: m.ttsErrorVoiceUnknown,
};

type TtsUnavailableCode = NonNullable<TeamHubLocalTtsView["reason"]>["code"];

export const ttsUnavailableMessages: Record<
  TtsUnavailableCode,
  Message<string>
> = {
  NOT_REPORTED: m.ttsUnavailableNotReported,
  TOOL_FAILED: m.ttsUnavailableToolFailed,
  TOOL_NOT_INSTALLED: m.ttsUnavailableToolNotInstalled,
  TTS_UNSUPPORTED: m.ttsUnavailableUnsupportedBody,
};

export function ttsFallbackReasonCopy(
  reason: TeamHubLocalTtsFallbackReason,
  t: Translate,
): string {
  if (reason === "yielded_to_stt") {
    return t(m.ttsFallbackYieldedToStt);
  }
  return fallbackReasonCopy(reason, t);
}

export function ttsActionErrorCopy(
  code: string | undefined,
  t: Translate,
): string {
  if (code && Object.hasOwn(ttsActionErrorMessages, code)) {
    return t(ttsActionErrorMessages[code as KnownTtsErrorCode]);
  }
  return t(m.ttsErrorActionFailed);
}

const JAPANESE_VOICE_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  Mei: "Yuki",
};

export function formatTtsVoiceLabel(voice: TeamHubLocalTtsVoice): string {
  if (
    primaryLangSubtag(voice.language) === "ja" &&
    Object.hasOwn(JAPANESE_VOICE_DISPLAY_NAMES, voice.id)
  ) {
    return JAPANESE_VOICE_DISPLAY_NAMES[voice.id]!;
  }
  return voice.name;
}

function ttsVoiceLanguageRank(language: string | undefined): number {
  const primary = primaryLangSubtag(language);
  if (primary === "en") return 0;
  if (primary === "ja") return 1;
  if (primary === "zh") return 2;
  return 3;
}

/**
 * Orders local TTS voices with English first, Japanese next, and Chinese after,
 * preserving each language group's original order.
 */
export function sortLocalTtsVoices(
  voices: readonly TeamHubLocalTtsVoice[],
): TeamHubLocalTtsVoice[] {
  return [...voices].sort(
    (left, right) =>
      ttsVoiceLanguageRank(left.language) -
      ttsVoiceLanguageRank(right.language),
  );
}

/** Whether the active voice triggers the GB 45438-2025 voice cloning reminder. */
export function isCloningVoice(
  voice: TeamHubLocalTtsVoice | undefined,
): boolean {
  return voice?.is_clone === true;
}

export interface SystemVoiceDescriptor {
  readonly default?: boolean;
  readonly lang?: string;
  readonly localService?: boolean;
  readonly name: string;
  readonly voiceURI?: string;
}

// macOS exposes 120+ legacy robotic Eloquence voices and novelty sound effects.
// Safari exposes them under bundle URI prefixes, while Chrome and Electron set
// voiceURI === name (often with localized parenthetical locale suffixes).
const LOW_PRIORITY_SYSTEM_URI_PREFIXES = [
  "com.apple.eloquence.",
  "com.apple.speech.synthesis.voice.",
];

const LOW_PRIORITY_SYSTEM_VOICE_NAMES = new Set([
  "albert",
  "bad news",
  "bahh",
  "bells",
  "boing",
  "bubbles",
  "cellos",
  "eddy",
  "flo",
  "fred",
  "good news",
  "grandma",
  "grandpa",
  "jester",
  "junior",
  "kathy",
  "organ",
  "ralph",
  "reed",
  "rocko",
  "sandy",
  "shelley",
  "superstar",
  "trinoids",
  "whisper",
  "wobble",
  "zarvox",
]);

const APPLE_VOICE_URI_RE =
  /^com\.apple\.voice\.(super-compact|compact|enhanced|premium)\.([^.]+)\.([A-Za-z][A-Za-z0-9._-]*)$/u;

function appleVoiceUriParts(
  uri: string | undefined,
): { readonly speaker: string; readonly tier: string } | undefined {
  if (!uri) return undefined;
  const match = APPLE_VOICE_URI_RE.exec(uri.trim());
  if (!match) return undefined;
  return { speaker: match[3]!, tier: match[1]! };
}

function formatSystemVoiceLabel(voice: SystemVoiceDescriptor): string {
  // Drop trailing Windows " - <Language (Region)>" suffixes while preserving
  // speaker names and quality markers such as "Online (Natural)" or "(Enhanced)".
  const trimmed = voice.name.split(/\s+-\s+/u)[0]?.trim();
  return trimmed || voice.name;
}

function extractSystemVoiceBaseName(name: string): string {
  // Strip ASCII "(" or fullwidth "\uFF08" parenthetical suffixes and Windows
  // " - <Locale>" suffixes so OS voice matching stays independent of OS locale.
  const uriParts = appleVoiceUriParts(name);
  const raw = uriParts ? uriParts.speaker : name;
  const beforeParen = raw.split(/[(\uFF08]/u)[0] ?? raw;
  const beforeDash = beforeParen.split(/\s+-\s+/u)[0] ?? beforeParen;
  return beforeDash.trim().toLowerCase().replace(/\s+/gu, " ");
}

function normalizeSystemVoiceSpeakerKey(name: string): string {
  return extractSystemVoiceBaseName(name)
    .replace(/\b(?:desktop|online|natural)\b/gu, " ")
    .replace(/-/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

function systemVoiceSpeakerKey(voice: SystemVoiceDescriptor): string {
  const uriParts = appleVoiceUriParts(voice.voiceURI);
  if (uriParts) {
    return normalizeSystemVoiceSpeakerKey(uriParts.speaker);
  }
  return normalizeSystemVoiceSpeakerKey(formatSystemVoiceLabel(voice));
}

/** Whether a SpeechSynthesis voice is a legacy Eloquence or novelty voice. */
export function isLowPrioritySystemVoice(
  voice: Pick<SystemVoiceDescriptor, "name" | "voiceURI">,
): boolean {
  const uri = voice.voiceURI;
  if (
    uri &&
    LOW_PRIORITY_SYSTEM_URI_PREFIXES.some((prefix) => uri.startsWith(prefix))
  ) {
    return true;
  }
  return LOW_PRIORITY_SYSTEM_VOICE_NAMES.has(
    extractSystemVoiceBaseName(voice.name),
  );
}

function isMicrosoftNaturalVoice(voice: SystemVoiceDescriptor): boolean {
  const lower = voice.name.toLowerCase();
  return lower.startsWith("microsoft ") && /\bnatural\b/u.test(lower);
}

function isReliableOsVoice(voice: SystemVoiceDescriptor): boolean {
  return voice.localService !== false || isMicrosoftNaturalVoice(voice);
}

function voiceQualityRank(voice: SystemVoiceDescriptor): number {
  const uri = voice.voiceURI ?? "";
  const lowerName = voice.name.toLowerCase();
  if (
    uri.startsWith("com.apple.voice.premium.") ||
    /\bpremium\b/u.test(lowerName)
  ) {
    return 0;
  }
  if (
    uri.startsWith("com.apple.voice.enhanced.") ||
    /\benhanced\b/u.test(lowerName)
  ) {
    return 1;
  }
  if (isMicrosoftNaturalVoice(voice)) {
    return 2;
  }
  if (uri.startsWith("com.apple.voice.super-compact.")) {
    return 4;
  }
  if (voice.localService !== false) {
    return 3;
  }
  return 5;
}

function primaryLangSubtag(tag: string | undefined): string {
  if (!tag) return "";
  return tag.trim().toLowerCase().split(/[-_]/)[0] ?? "";
}

function normalizedLangTag(tag: string | undefined): string {
  return (tag ?? "").trim().toLowerCase().replace(/_/gu, "-");
}

function deduplicateSystemVoiceVariants<T extends SystemVoiceDescriptor>(
  voices: readonly T[],
): T[] {
  const bestBySpeaker = new Map<string, T>();
  for (const voice of voices) {
    const speakerKey = systemVoiceSpeakerKey(voice);
    const langKey = normalizedLangTag(voice.lang);
    const dedupeKey = speakerKey
      ? `${speakerKey}|${langKey}`
      : voice.voiceURI || voice.name;
    const existing = bestBySpeaker.get(dedupeKey);
    if (!existing) {
      bestBySpeaker.set(dedupeKey, voice);
      continue;
    }
    const qualityDiff = voiceQualityRank(voice) - voiceQualityRank(existing);
    if (
      qualityDiff < 0 ||
      (qualityDiff === 0 &&
        voice.localService !== false &&
        existing.localService === false)
    ) {
      bestBySpeaker.set(dedupeKey, voice);
    }
  }
  return [...bestBySpeaker.values()];
}

function compareRankedSystemVoices(
  left: SystemVoiceDescriptor,
  right: SystemVoiceDescriptor,
  langRank: (lang: string | undefined) => number,
): number {
  const leftLangRank = langRank(left.lang);
  const rightLangRank = langRank(right.lang);
  if (leftLangRank !== rightLangRank) {
    return leftLangRank < rightLangRank ? -1 : 1;
  }
  const qualityDiff = voiceQualityRank(left) - voiceQualityRank(right);
  if (qualityDiff !== 0) return qualityDiff;
  const localDiff =
    Number(right.localService !== false) - Number(left.localService !== false);
  if (localDiff !== 0) return localDiff;
  const defaultDiff =
    Number(Boolean(right.default)) - Number(Boolean(left.default));
  if (defaultDiff !== 0) return defaultDiff;
  const langDiff = normalizedLangTag(left.lang).localeCompare(
    normalizedLangTag(right.lang),
  );
  if (langDiff !== 0) return langDiff;
  return formatSystemVoiceLabel(left).localeCompare(
    formatSystemVoiceLabel(right),
  );
}

/**
 * The deduplicated, reliable non-novelty OS voices worth offering, and each
 * language's rank among the Human's preferred languages followed by the OS
 * default voice's language, with neutral locale/name ordering as fallback.
 */
function curatedSystemVoicePool<T extends SystemVoiceDescriptor>(
  voices: readonly T[],
  preferredLanguages?: readonly string[],
): {
  readonly activePool: T[];
  readonly langRank: (lang: string | undefined) => number;
  readonly unique: T[];
} {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const voice of voices) {
    const id = voice.voiceURI || voice.name;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(voice);
  }
  const modernVoices = unique.filter(
    (voice) => !isLowPrioritySystemVoice(voice),
  );
  const pool = deduplicateSystemVoiceVariants(
    modernVoices.length > 0 ? modernVoices : unique,
  );
  const reliablePool = pool.filter(isReliableOsVoice);
  const activePool = reliablePool.length > 0 ? reliablePool : pool;

  const preferredEntries: Array<{
    readonly full: string;
    readonly primary: string;
  }> = [];
  const seenFull = new Set<string>();
  const languages = [
    ...(preferredLanguages ?? []),
    ...unique.filter((voice) => voice.default).map((voice) => voice.lang),
  ];
  for (const lang of languages) {
    const full = normalizedLangTag(lang);
    const primary = primaryLangSubtag(lang);
    if (!primary || seenFull.has(full)) continue;
    seenFull.add(full);
    preferredEntries.push({ full, primary });
  }
  const langRank = (lang: string | undefined): number => {
    const full = normalizedLangTag(lang);
    const primary = primaryLangSubtag(lang);
    if (!primary) return Number.POSITIVE_INFINITY;
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < preferredEntries.length; i += 1) {
      const entry = preferredEntries[i]!;
      if (entry.full === full) {
        best = Math.min(best, i * 2);
      } else if (entry.primary === primary) {
        best = Math.min(best, i * 2 + 1);
      }
    }
    return best;
  };
  return { activePool, langRank, unique };
}

/**
 * The languages the Human reads in, most preferred first: the interface
 * language, then the browser's.
 */
export function preferredSystemVoiceLanguages(): string[] {
  const langs: string[] = [];
  if (typeof document !== "undefined" && document.documentElement.lang) {
    langs.push(document.documentElement.lang);
  }
  if (typeof navigator !== "undefined") {
    if (Array.isArray(navigator.languages)) {
      langs.push(...navigator.languages);
    }
    if (navigator.language) langs.push(navigator.language);
  }
  return langs;
}

/**
 * Selects the default browser SpeechSynthesis voice when no explicit voice is
 * configured: the highest-ranked reliable non-novelty OS voice for the Human's
 * preferred languages, falling back neutrally by quality, locale, and name.
 */
export function selectDefaultSystemVoice<T extends SystemVoiceDescriptor>(
  voices: readonly T[],
  preferredLanguages?: readonly string[],
): T | undefined {
  const { activePool, langRank } = curatedSystemVoicePool(
    voices,
    preferredLanguages,
  );
  const preferredMatches = activePool.filter((voice) =>
    Number.isFinite(langRank(voice.lang)),
  );
  const candidates =
    preferredMatches.length > 0 ? preferredMatches : activePool;
  return [...candidates].sort((left, right) =>
    compareRankedSystemVoices(left, right, langRank),
  )[0];
}

/**
 * Resolves a saved or requested browser SpeechSynthesis voice, honoring any
 * explicitly saved non-novelty OS voice before falling back to
 * `selectDefaultSystemVoice`.
 */
export function resolvePlayableSystemVoice<T extends SystemVoiceDescriptor>(
  voices: readonly T[],
  requestedVoiceId: string | undefined,
  preferredLanguages?: readonly string[],
): T | undefined {
  const trimmed = requestedVoiceId?.trim();
  if (trimmed) {
    const direct = voices.find(
      (candidate) =>
        (candidate.voiceURI === trimmed || candidate.name === trimmed) &&
        !isLowPrioritySystemVoice(candidate),
    );
    if (direct) return direct;
    const isLowPriorityRequest =
      LOW_PRIORITY_SYSTEM_URI_PREFIXES.some((prefix) =>
        trimmed.startsWith(prefix),
      ) ||
      LOW_PRIORITY_SYSTEM_VOICE_NAMES.has(extractSystemVoiceBaseName(trimmed));
    if (!isLowPriorityRequest) {
      const requestedKey = normalizeSystemVoiceSpeakerKey(trimmed);
      if (requestedKey) {
        const { activePool } = curatedSystemVoicePool(
          voices,
          preferredLanguages,
        );
        const bySpeaker = activePool.find(
          (candidate) => systemVoiceSpeakerKey(candidate) === requestedKey,
        );
        if (bySpeaker) return bySpeaker;
      }
    }
  }
  return selectDefaultSystemVoice(voices, preferredLanguages);
}

export function resolveSelectedTtsModel(
  models: readonly TeamHubLocalTtsModel[],
  configuredModelId: string | null | undefined,
): TeamHubLocalTtsModel | undefined {
  if (models.length === 0) return undefined;
  if (configuredModelId) {
    return models.find((item) => item.id === configuredModelId);
  }
  return (
    models.find((item) => item.active) ??
    models.find((item) => item.state === "loaded" || item.state === "idle") ??
    models[0]
  );
}
