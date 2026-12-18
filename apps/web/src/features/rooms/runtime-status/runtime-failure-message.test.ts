import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  runtimeFailureDiagnostic,
  runtimeFailureMessage,
  runtimeFailureReason,
} from "./runtime-failure-message";
import { runtimeStatusMessages as m } from "./runtime-status.messages";

afterEach(() => {
  resetLanguageForTest();
});

describe("Runtime failure messages", () => {
  it.each(["claude", "codex"] as const)(
    "describes the classified outcome for %s without infrastructure details",
    (runtime_type) => {
      const message = runtimeFailureMessage(translate, {
        code: "execution_outcome_unknown",
        runtime_type,
      });
      expect(message).toBe(translate(m.failureExecutionOutcomeUnknown));
      expect(message).not.toMatch(
        /Pod|container|Kubernetes|token|network error/i,
      );
    },
  );

  it.each([
    ["byok_authentication_failed", m.failureByokAuthenticationFailed],
    ["model_unavailable", m.failureModelUnavailable],
    ["model_not_offered", m.failureModelNotOffered],
    ["local_model_unavailable", m.failureLocalModelUnavailable],
    ["model_gateway_unavailable", m.failureModelGatewayUnavailable],
    ["reply_undelivered", m.failureReplyUndelivered],
    ["reply_not_sent", m.failureReplyNotSent],
    ["context_too_long", m.failureContextTooLong],
    ["model_service_error", m.failureModelServiceError],
    ["timeout", m.failureTimeout],
    ["response_too_large", m.failureResponseTooLarge],
    ["cleanup_unconfirmed", m.failureCleanupUnconfirmed],
    ["unclassified", m.failureUnclassified],
  ] as const)("gives %s its own cause", (code, message) => {
    expect(
      runtimeFailureMessage(translate, { code, runtime_type: "codex" }),
    ).toBe(translate(message));
  });

  it("leaves the Runtime and its version out of the cause", () => {
    const message = runtimeFailureMessage(translate, {
      code: "model_unavailable",
      runtime_type: "codex",
      runtime_version: "0.153.4",
    });
    expect(message).not.toContain("Codex");
    expect(message).not.toContain("0.153.4");
  });

  it("names a failure the Agent Service observed without a Runtime", () => {
    expect(runtimeFailureMessage(translate, { code: "interrupted" })).toBe(
      translate(m.failureInterrupted),
    );
    expect(
      runtimeFailureMessage(translate, { code: "computer_unavailable" }),
    ).toBe(translate(m.failureComputerUnavailable));
  });

  it("gives every classified code a distinct cause", () => {
    const codes = [
      "protocol_incompatible",
      "authentication_required",
      "byok_authentication_failed",
      "network_error",
      "rate_limited",
      "execution_failed",
    ] as const;
    const texts = codes.map((code) =>
      runtimeFailureMessage(translate, { code, runtime_type: "codex" }),
    );
    expect(new Set(texts).size).toBe(codes.length);
  });

  it("distinguishes BYOK API key rejection from interactive app sign-in expiration", async () => {
    const byokFailure = {
      code: "byok_authentication_failed" as const,
      runtime_type: "pi" as const,
      runtime_version: "1.5.2",
      detail:
        '401: {"type":"authentication_error","message":"missing or wrong API key"}',
    };
    const oauthFailure = {
      code: "authentication_required" as const,
      runtime_type: "codex" as const,
      runtime_version: "0.170.0",
    };

    const byokMessage = runtimeFailureMessage(translate, byokFailure);
    expect(byokMessage).toBe(translate(m.failureByokAuthenticationFailed));
    expect(byokMessage).not.toBe(translate(m.failureAuthenticationRequired));
    expect(runtimeFailureReason(translate, byokFailure)).toBe(byokMessage);
    expect(runtimeFailureDiagnostic(byokFailure)).toBe(
      "pi 1.5.2 \u00b7 byok_authentication_failed",
    );

    const oauthMessage = runtimeFailureMessage(translate, oauthFailure);
    expect(oauthMessage).toBe(translate(m.failureAuthenticationRequired));
    expect(runtimeFailureReason(translate, oauthFailure)).toBe(oauthMessage);

    await setLanguage("zh-CN");
    expect(runtimeFailureMessage(translate, byokFailure)).toBe(
      zhCN.runtimeStatus.failureByokAuthenticationFailed,
    );
    expect(runtimeFailureMessage(translate, oauthFailure)).toBe(
      zhCN.runtimeStatus.failureAuthenticationRequired,
    );
  });

  it("does not render raw version data and falls back for unknown causes", () => {
    expect(
      runtimeFailureMessage(translate, {
        code: "execution_failed",
        runtime_type: "codex",
        runtime_version: "/private/token",
      }),
    ).not.toContain("private");
    expect(runtimeFailureMessage(translate)).toBe(translate(m.runFailed));
  });
});

describe("runtimeFailureDiagnostic", () => {
  it.each([
    [
      {
        code: "execution_failed",
        runtime_type: "codex",
        runtime_version: "0.170.0",
      },
      "codex 0.170.0 \u00b7 execution_failed",
    ],
    [{ code: "timeout", runtime_type: "claude" }, "claude \u00b7 timeout"],
    [{ code: "reply_not_sent" }, "reply_not_sent"],
  ] as const)("names %j as %s", (failure, expected) => {
    expect(runtimeFailureDiagnostic(failure)).toBe(expected);
  });

  it("names nothing without a failure", () => {
    expect(runtimeFailureDiagnostic()).toBeUndefined();
  });
});

describe("runtimeFailureReason", () => {
  const rejected =
    "400 Model grok-4.20-0309-reasoning does not support parameter reasoningEffort.";

  it.each(["execution_failed", "unclassified"] as const)(
    "keeps the Runtime's raw error out of %s's reason",
    (code) => {
      const reason = runtimeFailureReason(translate, {
        code,
        runtime_type: "pi",
        detail: rejected,
      });
      expect(reason).toBe(
        translate(
          code === "execution_failed"
            ? m.failureExecutionFailed
            : m.failureUnclassified,
        ),
      );
      expect(reason).not.toContain("reasoningEffort");
    },
  );

  it("names a specific cause and nothing without a failure", () => {
    expect(
      runtimeFailureReason(translate, {
        code: "rate_limited",
        detail: "429 Too Many Requests",
      }),
    ).toBe(translate(m.failureRateLimited));
    expect(runtimeFailureReason(translate)).toBeUndefined();
  });
});
