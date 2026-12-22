import {
  BYOK_PROTOCOL_ENDPOINTS,
  DEFAULT_BYOK_PATH,
  normalizeByokBaseUrl,
  normalizeByokPath,
  validByokPath,
} from "@linger/service-kit/byok-endpoint";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type { Translate } from "@/i18n/language";

import { localModelsMessages as m } from "./local-models.messages";
import { contextThousands } from "./local-models-rules";
import type {
  ModelSourceRuntime,
  ModelSourceStatus,
} from "./model-source-queries";

type Schemas = components["schemas"];
type ByokProtocol = Schemas["ByokProtocol"];

const protocolEntries: readonly (readonly [ByokProtocol, string])[] = [
  ["openai-chat", BYOK_PROTOCOL_ENDPOINTS["openai-chat"]],
  ["openai-responses", BYOK_PROTOCOL_ENDPOINTS["openai-responses"]],
  ["anthropic", BYOK_PROTOCOL_ENDPOINTS.anthropic],
];

export interface ByokParsedUrl {
  readonly baseUrl: string;
  readonly endpoint: string;
  readonly explicitEndpoint: boolean;
  readonly origin: string;
  readonly path: string;
  readonly protocol: ByokProtocol;
  readonly runtime: ModelSourceRuntime;
}

/** Trims surrounding whitespace and trailing slashes from a full BYOK URL. */
export function normalizeByokFullUrl(value: string): string {
  return value.trim().replace(/\/+$/u, "");
}

/** Joins a saved BYOK base URL, path, and endpoint into one full URL string. */
export function formatByokFullUrl(
  saved: Pick<ModelSourceStatus["byok"], "base_url" | "endpoint" | "path">,
): string {
  const base = normalizeByokBaseUrl(saved.base_url ?? "");
  if (!base) return "";
  const path = normalizeByokPath(saved.path ?? "");
  const endpoint = normalizeByokPath(saved.endpoint ?? "");
  return `${base}${path}${endpoint}`;
}

function isAnthropicHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "anthropic.com" || lower.endsWith(".anthropic.com");
}

/**
 * Splits a single user-entered BYOK URL into the wire fields TeamHub and
 * Linger's built-in Pi runtime expect (`base_url`, `path`, `endpoint`,
 * `protocol`). BYOK always runs directly on Pi regardless of API protocol.
 * Returns null when the input is not a clean http(s) URL without query,
 * hash, or embedded credentials.
 */
export function parseByokFullUrl(
  rawUrl: string,
  saved?: Pick<
    ModelSourceStatus["byok"],
    "base_url" | "path" | "endpoint" | "protocol"
  >,
): ByokParsedUrl | null {
  const normalized = normalizeByokFullUrl(rawUrl);
  if (!normalized || /[\s?#\\]/u.test(normalized)) return null;

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname || parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash) return null;

  const rawPathname = parsed.pathname.replace(/\/+$/u, "");
  const matchedSuffix = protocolEntries.find(([, suffix]) =>
    rawPathname.endsWith(suffix),
  );

  let path: string;
  let endpoint: string;
  let protocol: ByokProtocol;
  let explicitEndpoint: boolean;

  // A custom endpoint need not end with its protocol's standard suffix.
  // Match the saved route before inferring anything from an edited URL.
  const unchanged = saved && normalized === formatByokFullUrl(saved);
  if (unchanged) {
    path = normalizeByokPath(saved.path ?? "");
    endpoint = normalizeByokPath(saved.endpoint ?? "");
    protocol =
      saved.protocol ??
      matchedSuffix?.[0] ??
      (isAnthropicHostname(parsed.hostname) ? "anthropic" : "openai-chat");
    explicitEndpoint = true;
  } else if (matchedSuffix) {
    [protocol, endpoint] = matchedSuffix;
    path = rawPathname.slice(0, -endpoint.length);
    explicitEndpoint = true;
  } else {
    path = rawPathname || DEFAULT_BYOK_PATH;
    protocol = isAnthropicHostname(parsed.hostname)
      ? "anthropic"
      : "openai-chat";
    endpoint = BYOK_PROTOCOL_ENDPOINTS[protocol];
    explicitEndpoint = false;
  }

  if (!validByokPath(path) || !validByokPath(endpoint)) return null;

  return {
    baseUrl: unchanged && saved.base_url ? saved.base_url : parsed.origin,
    endpoint,
    explicitEndpoint,
    origin: parsed.origin,
    path,
    protocol,
    runtime: "pi",
  };
}

/** A context window as the BYOK form shows it. */
export function byokContextLabel(tokens: number, t: Translate) {
  const thousands = contextThousands(tokens);
  return thousands === undefined
    ? t(m.byokContextTokens, { tokens })
    : t(m.byokContextKilo, { thousands });
}
