import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  blockedStatusMessage,
  byokFailureCopy,
  memoryInsufficientRefusalCopy,
  modelErrorCopy,
  modelSourceFailureCopy,
  standbyMemoryShortfallCopy,
  unavailableCopy,
} from "./local-models-copy";
import { gb, localModel } from "./local-models-test-support";

afterEach(() => {
  resetLanguageForTest();
});

describe("local-models-copy model source failures", () => {
  it("preserves BYOK gateway detail and forwarded BYOK endpoint refusal messages", () => {
    expect(
      modelSourceFailureCopy(
        {
          code: "BYOK_GATEWAY_FAILED",
          details: [{ field: "gateway", reason: "  port 18100 in use  " }],
          message: "The Computer could not configure its local BYOK gateway",
        },
        translate,
      ),
    ).toBe(
      "The computer couldn't configure its BYOK profile: port 18100 in use",
    );
    expect(
      modelSourceFailureCopy(
        {
          code: "BYOK_AUTH_FAILED",
          message:
            "https://api.example.com/v1/chat/completions rejected the API key (HTTP 401).",
        },
        translate,
      ),
    ).toBe(
      "https://api.example.com/v1/chat/completions rejected the API key (HTTP 401).",
    );
  });

  it("uses localized client copy when refusal message is empty or code is not passthrough", async () => {
    expect(byokFailureCopy("BYOK_AUTH_FAILED", "", translate)).toBe(
      "The endpoint rejected the API key.",
    );
    expect(
      modelSourceFailureCopy(
        {
          code: "MODEL_SOURCE_FAILED",
          message: "raw server text",
        },
        translate,
      ),
    ).toBe("The computer couldn't switch. Try again.");
    expect(
      modelSourceFailureCopy(
        {
          code: "BYOK_INVALID_CONFIG",
          message: "raw server text",
        },
        translate,
      ),
    ).toBe(
      "The computer can't use this endpoint. An HTTPS endpoint needs an API key; plain HTTP works only on this computer or your local network.",
    );

    await setLanguage("zh-CN");
    expect(byokFailureCopy("BYOK_AUTH_FAILED", "", translate)).toBe(
      zhCN.localModels.sourceByokAuthFailed,
    );
    expect(
      modelSourceFailureCopy(
        {
          code: "MODEL_SOURCE_FAILED",
          message: "raw server text",
        },
        translate,
      ),
    ).toBe(zhCN.localModels.sourceSwitchFailed);
  });

  it("distinguishes BYOK probe timeout wording from model-source switch timeout wording", async () => {
    const switchTimeout = modelSourceFailureCopy(
      {
        code: "MODEL_SOURCE_UNCONFIRMED",
        message: "The Computer did not answer in time",
      },
      translate,
    );
    const probeTimeout = byokFailureCopy(
      "MODEL_SOURCE_UNCONFIRMED",
      "The Computer did not answer in time",
      translate,
    );

    expect(switchTimeout).toBe(
      "The computer didn't answer in time. It may still be switching; check again in a minute.",
    );
    expect(probeTimeout).toBe(
      "The computer didn't answer in time while checking the endpoint. Try again.",
    );
    expect(probeTimeout).not.toContain("switching");

    await setLanguage("zh-CN");
    expect(
      modelSourceFailureCopy({ code: "MODEL_SOURCE_UNCONFIRMED" }, translate),
    ).toBe(zhCN.localModels.sourceUnconfirmed);
    expect(byokFailureCopy("MODEL_SOURCE_UNCONFIRMED", "", translate)).toBe(
      zhCN.localModels.sourceByokProbeUnconfirmed,
    );
  });
});

describe("local-models-copy memory shortfall", () => {
  it("words standby shortfall and memory refusal messages in English and Simplified Chinese", async () => {
    const gb = (n: number) => Math.round(n * 1024 ** 3);
    const vramModel = {
      availability: {
        downloadable: true,
        reason: {
          code: "MEMORY_INSUFFICIENT" as const,
          have_bytes: gb(8),
          memory_kind: "vram" as const,
          need_bytes: gb(21.4),
        },
      },
      memory_bytes: gb(21.4),
    };
    const reasonlessModel = {
      availability: { downloadable: true },
      memory_bytes: gb(24),
    };

    expect(standbyMemoryShortfallCopy(vramModel, translate)).toBe(
      "Downloaded and not running — needs 21.4 GB of GPU memory (VRAM), 8 GB available. Free VRAM, then click Start.",
    );
    expect(standbyMemoryShortfallCopy(reasonlessModel, translate)).toBe(
      "Downloaded and not running — needs 24 GB of memory to start. Free memory, then click Start.",
    );
    expect(
      memoryInsufficientRefusalCopy(
        { freeBytes: gb(8), needBytes: gb(18.6), shortfallBytes: gb(10.6) },
        translate,
      ),
    ).toBe(
      "Needs 10.6 GB more free memory (8 GB free, 18.6 GB minimum required).",
    );
    expect(memoryInsufficientRefusalCopy(undefined, translate)).toBe(
      "The computer doesn't have enough memory for this model.",
    );
    expect(
      modelErrorCopy(
        {
          code: "MEMORY_INSUFFICIENT",
          free_bytes: gb(8),
          need_bytes: gb(18.6),
          shortfall_bytes: gb(10.6),
        },
        translate,
      ),
    ).toBe(
      "Needs 10.6 GB more free memory (8 GB free, 18.6 GB minimum required).",
    );
    expect(modelErrorCopy({ code: "MEMORY_INSUFFICIENT" }, translate)).toBe(
      "The computer doesn't have enough memory for it.",
    );

    await setLanguage("zh-CN");
    expect(standbyMemoryShortfallCopy(vramModel, translate)).toBe(
      zhCN.localModels.standbyShortfallVramSizes
        .replace("{need}", "21.4 GB")
        .replace("{have}", "8 GB"),
    );
  });

  it("distinguishes VRAM vs system RAM/unified status tags and reclaimable unavailable guidance in EN and ZH", async () => {
    const vramBlocked = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(4),
          memory_kind: "vram",
          need_bytes: gb(7.5),
        },
      },
      fit: "none",
      id: "inkling-2-mini:q4",
      name: "Inkling 2 Mini",
      pool: undefined,
    });
    const ramBlocked = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(18),
          memory_kind: "ram",
          need_bytes: gb(64),
        },
      },
      fit: "none",
      id: "llama-70b:q4",
      name: "Llama 70B",
      pool: undefined,
    });
    const unifiedBlocked = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(12),
          need_bytes: gb(20),
        },
      },
      fit: "none",
      id: "qwen-27b:q4",
      name: "Qwen 27B",
      pool: undefined,
    });

    expect(translate(blockedStatusMessage(vramBlocked, false))).toBe(
      "Too large for this GPU",
    );
    expect(translate(blockedStatusMessage(vramBlocked, true))).toBe(
      "Not enough GPU memory",
    );
    expect(translate(blockedStatusMessage(ramBlocked, false))).toBe(
      "Too large for this computer",
    );
    expect(translate(blockedStatusMessage(ramBlocked, true))).toBe(
      "Not enough memory",
    );
    expect(translate(blockedStatusMessage(unifiedBlocked, false))).toBe(
      "Too large for this computer",
    );

    const ramPermanentEn = unavailableCopy(
      ramBlocked.availability.reason,
      false,
      translate,
    );
    const ramReclaimableEn = unavailableCopy(
      ramBlocked.availability.reason,
      true,
      translate,
    );
    expect(ramPermanentEn).toBe(
      "Needs 64 GB of system memory (RAM); this computer has 18 GB available.",
    );
    expect(ramReclaimableEn).toBe(
      "Needs 64 GB of system memory (RAM); 18 GB is available right now. Close memory-heavy apps and recheck memory.",
    );

    await setLanguage("zh-CN");
    expect(translate(blockedStatusMessage(vramBlocked, false))).toBe(
      zhCN.localModels.blockedTooLargeVram,
    );
    expect(zhCN.localModels.blockedTooLargeVram).not.toBe(
      zhCN.localModels.blockedTooLarge,
    );
    expect(translate(blockedStatusMessage(vramBlocked, true))).toBe(
      zhCN.localModels.blockedNotEnoughVram,
    );
    expect(translate(blockedStatusMessage(ramBlocked, false))).toBe(
      zhCN.localModels.blockedTooLarge,
    );
    expect(translate(blockedStatusMessage(ramBlocked, true))).toBe(
      zhCN.localModels.statusNotEnoughMemory,
    );
    expect(translate(blockedStatusMessage(unifiedBlocked, false))).toBe(
      zhCN.localModels.blockedTooLarge,
    );
    expect(
      unavailableCopy(ramBlocked.availability.reason, true, translate),
    ).toBe(
      zhCN.localModels.unavailableSystemMemorySizesReclaimable
        .replace("{need}", "64 GB")
        .replace("{have}", "18 GB"),
    );
    expect(
      unavailableCopy(ramBlocked.availability.reason, false, translate),
    ).toBe(
      zhCN.localModels.unavailableSystemMemorySizes
        .replace("{need}", "64 GB")
        .replace("{have}", "18 GB"),
    );
  });
});
