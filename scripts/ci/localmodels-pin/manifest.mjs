import { createPublicKey, verify } from "node:crypto";

import { KitManifestError, isKitCompatibilityError } from "./kit-parse.mjs";
import {
  DEFAULT_MAX_CATALOG_MODELS,
  validateLocalmodelsManifestCompatibility,
} from "./manifest-compat.mjs";
import { parseManifestStructure } from "./manifest-parse.mjs";
import { isPlainObject } from "./version.mjs";

export {
  DEFAULT_MAX_CATALOG_MODELS,
  KitManifestError,
  isKitCompatibilityError,
  validateLocalmodelsManifestCompatibility,
};

export const KIT_MANIFEST_SCHEMA_VERSION = 2;
export const DEFAULT_KIT_PUBLIC_KEY_ID = "localmodels-ed25519-2026-01";
export const DEFAULT_KIT_PUBLIC_KEY_SPKI_BASE64 =
  "MCowBQYDK2VwAyEAF3D5zQZrI3Z+v4QTiYWS6pEne+x1EGjudhSLQjExpq0=";
export const MAX_KIT_MANIFEST_BYTES = 256 * 1024;

const KEY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function stripAsciiWhitespace(raw) {
  return raw.replace(/[ \t\r\n]+/g, "");
}

export function parseEd25519SpkiBase64(encoded) {
  let cleaned = encoded.trim();
  if (cleaned.startsWith("-----BEGIN PUBLIC KEY-----")) {
    cleaned = cleaned.slice("-----BEGIN PUBLIC KEY-----".length);
  }
  if (cleaned.endsWith("-----END PUBLIC KEY-----")) {
    cleaned = cleaned.slice(0, -"-----END PUBLIC KEY-----".length);
  }
  cleaned = stripAsciiWhitespace(cleaned);
  if (!cleaned || cleaned.length % 4 !== 0 || !STRICT_BASE64_RE.test(cleaned)) {
    throw new Error("Invalid SPKI base64 encoding");
  }
  const key = createPublicKey({
    key: Buffer.from(cleaned, "base64"),
    format: "der",
    type: "spki",
  });
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("Public key is not Ed25519");
  }
  return key;
}

const PRODUCTION_PUBLIC_KEYS = Object.freeze({
  [DEFAULT_KIT_PUBLIC_KEY_ID]: parseEd25519SpkiBase64(
    DEFAULT_KIT_PUBLIC_KEY_SPKI_BASE64,
  ),
});

function resolvePublicKey(keyId, override) {
  const registry = override ?? PRODUCTION_PUBLIC_KEYS;
  const entry = Object.prototype.hasOwnProperty.call(registry, keyId)
    ? registry[keyId]
    : undefined;
  if (!entry) {
    throw new KitManifestError(
      "unknown_key_id",
      `unknown signing keyId "${keyId}"`,
    );
  }
  if (typeof entry === "string") {
    try {
      return parseEd25519SpkiBase64(entry);
    } catch {
      throw new KitManifestError(
        "unknown_key_id",
        `invalid key configured for "${keyId}"`,
      );
    }
  }
  if (entry.asymmetricKeyType !== "ed25519") {
    throw new KitManifestError(
      "unknown_key_id",
      `keyId "${keyId}" is not Ed25519`,
    );
  }
  return entry;
}

function decodeEd25519Signature(encoded) {
  if (typeof encoded !== "string") {
    throw new KitManifestError(
      "invalid_signature",
      "signature must be a base64 string",
    );
  }
  const cleaned = stripAsciiWhitespace(encoded);
  if (!cleaned || cleaned.length % 4 !== 0 || !STRICT_BASE64_RE.test(cleaned)) {
    throw new KitManifestError(
      "invalid_signature",
      "signature is not valid base64",
    );
  }
  const sig = Buffer.from(cleaned, "base64");
  if (sig.length !== 64) {
    throw new KitManifestError(
      "invalid_signature",
      "signature must decode to 64 bytes",
    );
  }
  return sig;
}

export function verifyLocalmodelsManifestV2(rawInput, signature, options = {}) {
  const rawBytes =
    typeof rawInput === "string"
      ? Buffer.from(rawInput, "utf8")
      : Buffer.from(rawInput.buffer, rawInput.byteOffset, rawInput.byteLength);
  if (rawBytes.length === 0 || rawBytes.length > MAX_KIT_MANIFEST_BYTES) {
    throw new KitManifestError(
      "manifest_too_large",
      `manifest size out of range (1..${MAX_KIT_MANIFEST_BYTES})`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(utf8Decoder.decode(rawBytes));
  } catch {
    throw new KitManifestError(
      "invalid_json",
      "manifest is not valid UTF-8 JSON",
    );
  }
  if (!isPlainObject(parsed)) {
    throw new KitManifestError("invalid_json", "manifest is not a JSON object");
  }
  if (typeof parsed.keyId !== "string" || !KEY_ID_RE.test(parsed.keyId)) {
    throw new KitManifestError(
      "unknown_key_id",
      "manifest keyId is missing or invalid",
    );
  }
  const pubKey = resolvePublicKey(parsed.keyId, options.publicKeys);
  if (!verify(null, rawBytes, pubKey, decodeEd25519Signature(signature))) {
    throw new KitManifestError(
      "invalid_signature",
      "Ed25519 signature verification failed",
    );
  }
  if (parsed.schema !== KIT_MANIFEST_SCHEMA_VERSION) {
    throw new KitManifestError(
      "unsupported_schema",
      `unsupported schema ${String(parsed.schema)}`,
    );
  }
  return parseManifestStructure(parsed);
}

export function verifyAndValidateLocalmodelsManifest(
  rawInput,
  signature,
  options = {},
) {
  const manifest = verifyLocalmodelsManifestV2(rawInput, signature, options);
  const kit = validateLocalmodelsManifestCompatibility(manifest, options);
  return { manifest, kit };
}
