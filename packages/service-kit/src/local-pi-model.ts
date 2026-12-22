const LEGACY_LOCAL_PI_PREFIX = "localmodels-library/";
const LOCAL_PI_PROVIDER_PREFIX = "localmodels-lib-";
const LEGACY_LOCAL_AGENT_PI_MODEL = "localmodels/localmodels-agent";
const LEGACY_BYOK_PI_MODEL = "localmodels/localmodels-byok";
const BYOK_PI_PROVIDER_PREFIX = "localmodels-byok/";
const LEGACY_BYOK_PI_PROVIDER = "localmodels-byok";

/** Minimal Runtime model entry accepted by `findRuntimeModelMatch`. */
export interface LocalPiRuntimeModelCandidate {
  readonly id: string;
  readonly isDefault?: boolean | undefined;
  readonly is_default?: boolean | undefined;
}

/**
 * Strips the pre-direct-Pi `localmodels-library/` prefix from local library
 * model selectors so legacy Pi Agents match `localmodels-lib-<slug>/<served>`.
 */
export function normalizeLocalPiModel(modelId: string): string;
export function normalizeLocalPiModel(
  modelId: string | null | undefined,
): string | undefined;
export function normalizeLocalPiModel(
  modelId: string | null | undefined,
): string | undefined {
  if (typeof modelId !== "string") return undefined;
  const trimmed = modelId.trim();
  if (
    trimmed.startsWith(LEGACY_LOCAL_PI_PREFIX) &&
    trimmed
      .slice(LEGACY_LOCAL_PI_PREFIX.length)
      .startsWith(LOCAL_PI_PROVIDER_PREFIX)
  ) {
    return trimmed.slice(LEGACY_LOCAL_PI_PREFIX.length);
  }
  return trimmed;
}

/** Reports whether two selectors name the same non-empty local Pi model. */
export function sameLocalPiModel(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const na = normalizeLocalPiModel(a);
  const nb = normalizeLocalPiModel(b);
  return Boolean(na && nb && na === nb);
}

/**
 * Identifies whether a Pi model selector explicitly targets a managed local
 * library model or a BYOK model (including pre-direct-Pi sentinels).
 */
export function managedPiModelSource(
  modelId: string | null | undefined,
): "local" | "byok" | undefined {
  const normalized = normalizeLocalPiModel(modelId);
  if (!normalized) return undefined;
  if (
    normalized === LEGACY_LOCAL_AGENT_PI_MODEL ||
    normalized.startsWith(LOCAL_PI_PROVIDER_PREFIX)
  ) {
    return "local";
  }
  if (
    normalized === LEGACY_BYOK_PI_MODEL ||
    normalized === LEGACY_BYOK_PI_PROVIDER ||
    normalized.startsWith(BYOK_PI_PROVIDER_PREFIX)
  ) {
    return "byok";
  }
  return undefined;
}

/**
 * Reports whether `modelId` identifies a Daemon-managed local or BYOK Pi model
 * (`localmodels/<id>`, `localmodels-library/<id>`, `localmodels-llm/<id>`,
 * `localmodels-lib-<slug>/<id>`, `localmodels-byok`, `localmodels-byok/<id>`,
 * `localmodels-byok-<slug>/<id>`). Kept aligned with `IsManagedLocalPiModel` in
 * `apps/computer/local-daemon/internal/provider/native/pi_skills.go`.
 */
export function isManagedLocalOrByokPiModel(
  modelId: string | null | undefined,
): boolean {
  const trimmed = typeof modelId === "string" ? modelId.trim() : "";
  if (!trimmed) return false;
  if (trimmed === LEGACY_BYOK_PI_PROVIDER) return true;
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return false;
  const provider = trimmed.slice(0, slash).trim();
  const rest = trimmed.slice(slash + 1).trim();
  if (!provider || !rest) return false;
  return (
    provider === "localmodels" ||
    provider === "localmodels-library" ||
    provider === "localmodels-llm" ||
    provider.startsWith(LOCAL_PI_PROVIDER_PREFIX) ||
    provider === LEGACY_BYOK_PI_PROVIDER ||
    provider.startsWith("localmodels-byok-")
  );
}

function pickPreferred<T extends LocalPiRuntimeModelCandidate>(
  models: readonly T[],
): T | undefined {
  return (
    models.find(
      ({ isDefault, is_default }) => isDefault === true || is_default === true,
    ) ?? models[0]
  );
}

/**
 * Resolves a configured model selector against a Runtime's discovered models,
 * handling `<runtimeType>-default` and pre-direct-Pi local/BYOK Pi selectors
 * (`localmodels-library/localmodels-lib-*`, `localmodels/localmodels-agent`,
 * `localmodels/localmodels-byok`, `localmodels-byok`).
 */
export function findRuntimeModelMatch<T extends LocalPiRuntimeModelCandidate>(
  models: readonly T[] | undefined,
  runtimeType: string,
  modelId: string,
): T | undefined {
  if (!models || models.length === 0) return undefined;
  const exact = models.find(({ id }) => id === modelId);
  if (exact) return exact;
  if (modelId === `${runtimeType}-default`) {
    return pickPreferred(models);
  }
  if (runtimeType !== "pi") {
    return undefined;
  }
  const normalized = normalizeLocalPiModel(modelId);
  if (!normalized) return undefined;
  const byNormalized = models.find(
    ({ id }) => normalizeLocalPiModel(id) === normalized,
  );
  if (byNormalized) return byNormalized;
  if (normalized === LEGACY_LOCAL_AGENT_PI_MODEL) {
    const localModels = models.filter(({ id }) =>
      normalizeLocalPiModel(id).startsWith(LOCAL_PI_PROVIDER_PREFIX),
    );
    return pickPreferred(localModels);
  }
  if (
    normalized === LEGACY_BYOK_PI_MODEL ||
    normalized === LEGACY_BYOK_PI_PROVIDER
  ) {
    const byokModels = models.filter(({ id }) =>
      id.startsWith(BYOK_PI_PROVIDER_PREFIX),
    );
    return pickPreferred(byokModels);
  }
  return undefined;
}
