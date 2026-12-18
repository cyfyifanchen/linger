import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import type { RuntimeExecutionFailure } from "./runtime-presentation-events";
import { runtimeStatusMessages as m } from "./runtime-status.messages";

const messages: Record<RuntimeExecutionFailure["code"], Message<string>> = {
  session_not_found: m.failureSessionNotFound,
  protocol_incompatible: m.failureProtocolIncompatible,
  authentication_required: m.failureAuthenticationRequired,
  byok_authentication_failed: m.failureByokAuthenticationFailed,
  network_error: m.failureNetworkError,
  rate_limited: m.failureRateLimited,
  model_unavailable: m.failureModelUnavailable,
  model_not_offered: m.failureModelNotOffered,
  local_model_unavailable: m.failureLocalModelUnavailable,
  model_gateway_unavailable: m.failureModelGatewayUnavailable,
  context_too_long: m.failureContextTooLong,
  model_service_error: m.failureModelServiceError,
  timeout: m.failureTimeout,
  execution_failed: m.failureExecutionFailed,
  execution_outcome_unknown: m.failureExecutionOutcomeUnknown,
  reply_undelivered: m.failureReplyUndelivered,
  reply_not_sent: m.failureReplyNotSent,
  interrupted: m.failureInterrupted,
  computer_unavailable: m.failureComputerUnavailable,
  cleanup_unconfirmed: m.failureCleanupUnconfirmed,
  response_too_large: m.failureResponseTooLarge,
  unclassified: m.failureUnclassified,
};

/**
 * An interrupted Run was stopped from outside, by a restart such as the one
 * macOS asks for after a permission grant, or by stopping the Agent. Nothing
 * failed, so the Room shows it as a stop, not as an error.
 */
export function isRunInterruption(failure?: RuntimeExecutionFailure): boolean {
  return failure?.code === "interrupted";
}

/** Why a Run failed, or "Couldn't finish" alone when its cause is not known. */
export function runtimeFailureMessage(
  t: Translate,
  failure?: RuntimeExecutionFailure,
): string {
  return runtimeFailureReason(t, failure) ?? t(m.runFailed);
}

/** The cause of a failed Run in words, when the client knows its code. The
 * Runtime, its version and its raw error stay out of it: the reader acts on
 * the cause, and the Activity panel keeps the raw error for diagnosis. */
export function runtimeFailureReason(
  t: Translate,
  failure?: RuntimeExecutionFailure,
): string | undefined {
  if (!failure || !Object.hasOwn(messages, failure.code)) return undefined;
  return t(messages[failure.code]);
}

/**
 * The machine identifiers behind a failure, such as
 * `codex 0.170.0 · execution_failed`, for someone diagnosing it. They are not
 * translated: support and logs use the same words.
 */
export function runtimeFailureDiagnostic(
  failure?: RuntimeExecutionFailure,
): string | undefined {
  if (!failure) return undefined;
  const runtime = [failure.runtime_type, failure.runtime_version]
    .filter(Boolean)
    .join(" ");
  return [runtime, failure.code].filter(Boolean).join(" \u00b7 ");
}
