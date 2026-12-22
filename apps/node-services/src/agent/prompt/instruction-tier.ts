import { isManagedLocalOrByokPiModel } from "@linger/service-kit/local-pi-model";

/**
 * Prompt sizing tier for the Runtime's placed model context window:
 * - "minimal": up to 32K tokens (or up to 64K tokens for managed local / BYOK
 *   models), preserving identity, delivery, core teamhub signatures, and strict rules
 * - "compact": up to 128K tokens, condensing prose while keeping detail
 * - "full": above 128K tokens or unknown context window
 */
export type InstructionTier = "full" | "compact" | "minimal";

// Must stay equal to piMinimalSkillsMaxContextWindow and
// piLocalMinimalSkillsMaxContextWindow in
// apps/computer/local-daemon/internal/provider/native/pi_skills.go so the
// minimal prompt tier and minimal Pi skill index switch at the same windows.
export const MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW = 32 * 1024;
export const LOCAL_MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW = 64 * 1024;
export const COMPACT_INSTRUCTIONS_MAX_CONTEXT_WINDOW = 128 * 1024;

export interface InstructionTierOptions {
  readonly modelId?: string | undefined;
}

export { isManagedLocalOrByokPiModel as isManagedLocalOrByokModelId };

export function instructionTierForContextWindow(
  contextWindow: number | undefined,
  options?: InstructionTierOptions,
): InstructionTier {
  if (contextWindow === undefined) return "full";
  const minimalLimit = isManagedLocalOrByokPiModel(options?.modelId)
    ? LOCAL_MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW
    : MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW;
  if (contextWindow <= minimalLimit) {
    return "minimal";
  }
  if (contextWindow <= COMPACT_INSTRUCTIONS_MAX_CONTEXT_WINDOW) {
    return "compact";
  }
  return "full";
}
