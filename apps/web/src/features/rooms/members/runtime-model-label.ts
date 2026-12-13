import { getLanguage, SOURCE_LANGUAGE, type Translate } from "@/i18n/language";

import { agentRuntimeMessages } from "./agent-runtime.messages";
import { runtimeModelMessages } from "./runtime-model.messages";

// TeamHub's stand-in ids and the short app names its labels use, from
// defaultLocalRuntimeModels: "Claude default", not "Claude Code default".
const hostDefaults: Readonly<Record<string, string>> = {
  "claude-default": "Claude",
  "codex-default": "Codex",
  "pi-default": "Pi",
  "antigravity-default": "Antigravity",
  "acp-default": "ACP",
};

const DEFAULT_PREFIX_RE = /^default(?:\s*\(recommended\))?\s*[·•]\s*(.+)$/i;
const ALIAS_SLUG_RE = /^([^·]+?)\s*·\s*([a-z0-9][a-z0-9._/:[\]@-]*)$/;
const LOCAL_LIB_PREFIX_RE = /^(?:localmodels-library\/)?localmodels-lib-/i;
const LOCAL_LIBRARY_PREFIX_RE = /^localmodels-library\//i;
const PROVIDER_PREFIX_RE =
  /^(?:anthropic|openai|google|gemini|xai|deepseek|meta-llama|meta|mistralai|mistral|qwen|cohere|openrouter|bedrock|vertex|localmodels-byok)\//i;
const TRAILING_QUANT_RE =
  /(?:^|[-_:])((?:ud[-_])?(?:iq[1-4]|q[2-8])(?:[-_](?:k(?:[-_](?:xs|s|m|l|xl))?|xs|s|m|l|xl|0|1|[0-9]+))?|nvfp4|mxfp4|fp8|fp16|bf16|4bit|8bit)$/i;
const CONTEXT_TAG_RE = /\[(\d+[km])\]$/i;
const TRAILING_RELEASE_TAG_RE =
  /(?:-(?:preview(?:-\d{4,8})?|latest|\d{8}|\d{4}-\d{2}(?:-\d{2})?))+$/i;

const KNOWN_TOKENS: Readonly<Record<string, string>> = {
  ai: "AI",
  bf16: "BF16",
  claude: "Claude",
  codex: "Codex",
  deepseek: "DeepSeek",
  fp8: "FP8",
  fp16: "FP16",
  gemini: "Gemini",
  gemma: "Gemma",
  glm: "GLM",
  gpt: "GPT",
  haiku: "Haiku",
  kimi: "Kimi",
  llama: "Llama",
  minimax: "MiniMax",
  mistral: "Mistral",
  mxfp4: "MXFP4",
  nvfp4: "NVFP4",
  o1: "o1",
  o3: "o3",
  o4: "o4",
  opus: "Opus",
  qwen: "Qwen",
  sonnet: "Sonnet",
};

const FAMILY_VERSION_RE = /^(qwen|llama|gemma|deepseek)(\d+(?:\.\d+)?)$/i;
const PARAM_SIZE_RE = /^(?:a?\d+(?:\.\d+)?)[bm]$/i;
const LOCAL_NOISE_TOKENS = new Set(["chat", "instruct", "it"]);

export interface RuntimeModelInput {
  readonly id: string;
  readonly is_default?: boolean;
  readonly label: string;
}

export interface FormattedRuntimeModel {
  readonly isDefault: boolean;
  readonly isHostDefault: boolean;
  readonly isLocalSlug: boolean;
  readonly name: string;
  readonly quant?: string;
  readonly quantBadge?: string;
  readonly rawId: string;
  readonly subtitle?: string;
}

/**
 * Compact quantization badge shown beside a model name (for example `Q4_K_M` -> `Q4`).
 */
export function compactQuantBadge(quant: string): string {
  const upper = quant
    .trim()
    .toUpperCase()
    .replace(/^UD[-_]/, "");
  const match = /^(IQ\d|Q\d|FP\d+|BF16|NVFP4|MXFP4|\dBIT)/.exec(upper);
  return match?.[1] ?? upper;
}

function normalizeQuantToken(rawQuant: string): string {
  const upper = rawQuant.trim().toUpperCase();
  if (/^UD[-_]/.test(upper)) {
    return `UD-${upper.slice(3).replace(/-/g, "_")}`;
  }
  return upper.replace(/-/g, "_");
}

function isRawModelSlug(value: string): boolean {
  if (!value || /\s/.test(value)) return false;
  if (
    LOCAL_LIB_PREFIX_RE.test(value) ||
    LOCAL_LIBRARY_PREFIX_RE.test(value) ||
    PROVIDER_PREFIX_RE.test(value)
  ) {
    return true;
  }
  return /[a-z]/.test(value) && !/[A-Z]/.test(value) && /[-_/]/.test(value);
}

function formatSlugToken(token: string): string {
  const lower = token.toLowerCase();
  if (Object.hasOwn(KNOWN_TOKENS, lower)) {
    return KNOWN_TOKENS[lower]!;
  }
  const familyVersion = FAMILY_VERSION_RE.exec(lower);
  if (familyVersion) {
    const family = familyVersion[1]!;
    const version = familyVersion[2]!;
    const brand = Object.hasOwn(KNOWN_TOKENS, family)
      ? KNOWN_TOKENS[family]!
      : family.charAt(0).toUpperCase() + family.slice(1);
    return `${brand} ${version}`;
  }
  if (PARAM_SIZE_RE.test(lower)) {
    return lower.toUpperCase();
  }
  if (/^[a-z]\d+$/.test(lower)) {
    return lower.toUpperCase();
  }
  if (/^\d/.test(lower)) {
    return token;
  }
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

function humanizeCoreSlug(core: string, isLocalSlug: boolean): string {
  let working = core;
  let contextSuffix = "";
  const ctx = CONTEXT_TAG_RE.exec(working);
  if (ctx) {
    contextSuffix = ` (${ctx[1]!.toUpperCase()})`;
    working = working.slice(0, ctx.index);
  }

  let rawTokens = working.split(/[-_]+/).filter(Boolean);
  if (isLocalSlug) {
    rawTokens = rawTokens.filter((token, index) => {
      const lower = token.toLowerCase();
      if (LOCAL_NOISE_TOKENS.has(lower)) return false;
      // Drop 4-digit YYMM release stamps like "2507" when they follow model tokens.
      if (index > 0 && /^2[3-9](?:0[1-9]|1[0-2])$/.test(lower)) return false;
      return true;
    });
  }

  const formatted: string[] = [];
  for (let i = 0; i < rawTokens.length; i += 1) {
    const current = rawTokens[i]!;
    const next = rawTokens[i + 1];
    const lower = current.toLowerCase();

    // Join `gpt` + version token with a hyphen: `gpt-5.4` -> `GPT-5.4`.
    if (lower === "gpt" && next && /^\d+(?:\.\d+)?[a-z]?$/i.test(next)) {
      formatted.push(`GPT-${next}`);
      i += 1;
      continue;
    }

    // Join consecutive single-part version numbers after a word: `5` + `5` -> `5.5`.
    if (
      formatted.length > 0 &&
      /^\d{1,2}$/.test(current) &&
      next &&
      /^\d{1,2}$/.test(next) &&
      !PARAM_SIZE_RE.test(next)
    ) {
      formatted.push(`${current}.${next}`);
      i += 1;
      continue;
    }

    formatted.push(formatSlugToken(current));
  }

  const result = formatted.join(" ").trim();
  return result ? `${result}${contextSuffix}` : core;
}

interface ParsedSlug {
  readonly isLocalSlug: boolean;
  readonly name: string;
  readonly quant?: string;
  readonly quantBadge?: string;
  readonly rawIdentifier: string;
}

function parseModelSlug(rawSlug: string): ParsedSlug {
  const trimmed = rawSlug.trim();
  const isLocalSlug =
    LOCAL_LIB_PREFIX_RE.test(trimmed) || LOCAL_LIBRARY_PREFIX_RE.test(trimmed);

  let withoutPrefix = trimmed;
  let servedTail: string | undefined;
  if (LOCAL_LIB_PREFIX_RE.test(withoutPrefix)) {
    withoutPrefix = withoutPrefix.replace(LOCAL_LIB_PREFIX_RE, "");
    const slashIndex = withoutPrefix.indexOf("/");
    if (slashIndex > 0) {
      servedTail = withoutPrefix.slice(slashIndex + 1);
      withoutPrefix = withoutPrefix.slice(0, slashIndex);
    }
  } else if (LOCAL_LIBRARY_PREFIX_RE.test(withoutPrefix)) {
    withoutPrefix = withoutPrefix.replace(LOCAL_LIBRARY_PREFIX_RE, "");
  } else {
    while (PROVIDER_PREFIX_RE.test(withoutPrefix)) {
      withoutPrefix = withoutPrefix.replace(PROVIDER_PREFIX_RE, "");
    }
  }

  let quant: string | undefined;
  let quantBadge: string | undefined;
  let coreForName = withoutPrefix;
  if (isLocalSlug) {
    const quantMatch = TRAILING_QUANT_RE.exec(coreForName);
    if (quantMatch) {
      quant = normalizeQuantToken(quantMatch[1]!);
      quantBadge = compactQuantBadge(quant);
      coreForName = coreForName.slice(0, quantMatch.index);
    } else if (servedTail) {
      const tailQuant = TRAILING_QUANT_RE.exec(servedTail);
      if (tailQuant) {
        quant = normalizeQuantToken(tailQuant[1]!);
        quantBadge = compactQuantBadge(quant);
      }
    }
  }

  const nameSource =
    coreForName.replace(TRAILING_RELEASE_TAG_RE, "") || coreForName;
  const name = humanizeCoreSlug(nameSource, isLocalSlug);

  // Preserve distinguishing provider prefixes and dated/release suffixes on the
  // line-2 identifier so distinct snapshots or multi-provider routes never collide.
  const rawIdentifier = trimmed.replace(/^localmodels-byok\//i, "");

  return {
    isLocalSlug,
    name,
    quant,
    quantBadge,
    rawIdentifier,
  };
}

/**
 * Formats a Runtime model entry into a structured display record so triggers
 * and option rows render clean human names, quiet Default/quant pills, and a
 * disambiguating monospace raw identifier without concatenated long strings.
 */
export function formatRuntimeModel(
  model: RuntimeModelInput,
  t: Translate,
): FormattedRuntimeModel {
  const app = Object.hasOwn(hostDefaults, model.id)
    ? hostDefaults[model.id]
    : undefined;
  if (app) {
    return {
      isDefault: false,
      isHostDefault: true,
      isLocalSlug: false,
      name:
        getLanguage() === SOURCE_LANGUAGE
          ? model.label
          : t(runtimeModelMessages.hostDefault, { app }),
      rawId: model.id,
    };
  }

  const modelId = model.id.trim();
  const trimmedLabel = model.label.trim() || modelId;

  // Case 1: "Default (recommended) · <slug>" -> clean name + Default badge + slug subtitle.
  const defaultMatch = DEFAULT_PREFIX_RE.exec(trimmedLabel);
  if (defaultMatch) {
    const slug = defaultMatch[1]!.trim();
    const parsed = parseModelSlug(slug);
    return {
      isDefault: true,
      isHostDefault: false,
      isLocalSlug: parsed.isLocalSlug,
      name: parsed.name,
      quant: parsed.quant,
      quantBadge: parsed.quantBadge,
      rawId: modelId || slug,
      subtitle:
        parsed.isLocalSlug && parsed.quant
          ? `${t(agentRuntimeMessages.localModelSource)} · ${parsed.quant}`
          : parsed.rawIdentifier,
    };
  }

  // Case 2: "<Alias> · <slug>" (for example "Opus · claude-opus-5-5").
  // Preserve `model.id` when it differs from `slug` so floating aliases (`opus`)
  // remain distinct from pinned concrete entries (`claude-opus-5-5`).
  const aliasMatch = ALIAS_SLUG_RE.exec(trimmedLabel);
  if (
    aliasMatch &&
    /[-/.]/.test(aliasMatch[2]!) &&
    !/[A-Z]/.test(aliasMatch[2]!)
  ) {
    const alias = aliasMatch[1]!.trim();
    const slug = aliasMatch[2]!.trim();
    const parsed = parseModelSlug(slug);
    const name = parsed.name.toLowerCase().includes(alias.toLowerCase())
      ? parsed.name
      : alias;
    const subtitle =
      parsed.isLocalSlug && parsed.quant
        ? `${t(agentRuntimeMessages.localModelSource)} · ${parsed.quant}`
        : modelId && modelId !== slug && modelId !== "default"
          ? `${modelId} · ${parsed.rawIdentifier}`
          : parsed.rawIdentifier;
    return {
      isDefault: Boolean(model.is_default),
      isHostDefault: false,
      isLocalSlug: parsed.isLocalSlug,
      name,
      quant: parsed.quant,
      quantBadge: parsed.quantBadge,
      rawId: modelId || slug,
      subtitle,
    };
  }

  // Case 3: Raw provider-prefixed or machine slug with no friendly display_name.
  if (isRawModelSlug(trimmedLabel)) {
    const parsed = parseModelSlug(trimmedLabel);
    const rawId = modelId || trimmedLabel;
    const rawIdForSub = modelId
      ? modelId.replace(/^localmodels-byok\//i, "")
      : parsed.rawIdentifier;
    return {
      isDefault: Boolean(model.is_default),
      isHostDefault: false,
      isLocalSlug: parsed.isLocalSlug,
      name: parsed.name,
      quant: parsed.quant,
      quantBadge: parsed.quantBadge,
      rawId,
      subtitle:
        parsed.isLocalSlug && parsed.quant
          ? `${t(agentRuntimeMessages.localModelSource)} · ${parsed.quant}`
          : rawIdForSub,
    };
  }

  // Case 4: Friendly display label already supplied by Runtime.
  const idParsed = modelId ? parseModelSlug(modelId) : undefined;
  const labelSaysDefault = /^default\b/i.test(trimmedLabel);
  return {
    isDefault: Boolean(model.is_default) && !labelSaysDefault,
    isHostDefault: false,
    isLocalSlug: Boolean(idParsed?.isLocalSlug),
    name: trimmedLabel,
    rawId: modelId,
    subtitle:
      modelId && modelId !== trimmedLabel && modelId !== "default"
        ? (idParsed?.rawIdentifier ?? modelId)
        : undefined,
  };
}

/**
 * A Runtime model's primary display name. TeamHub's stand-in for "the app's
 * own default model" is localized by id, while `Default (recommended) · slug`
 * and provider-prefixed raw slugs resolve to clean human-readable names.
 */
export function runtimeModelLabel(
  model: RuntimeModelInput,
  t: Translate,
): string {
  return formatRuntimeModel(model, t).name;
}
