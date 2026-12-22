import { describe, expect, it } from "vitest";
import {
  findRuntimeModelMatch,
  isManagedLocalOrByokPiModel,
  managedPiModelSource,
  normalizeLocalPiModel,
  sameLocalPiModel,
} from "./local-pi-model.js";

describe("normalizeLocalPiModel", () => {
  it("strips the legacy localmodels-library/ prefix only for localmodels-lib-* models", () => {
    expect(
      normalizeLocalPiModel(
        "  localmodels-library/localmodels-lib-qwen3-4b/Qwen3-4B  ",
      ),
    ).toBe("localmodels-lib-qwen3-4b/Qwen3-4B");
    expect(normalizeLocalPiModel("localmodels-lib-qwen3-4b/Qwen3-4B")).toBe(
      "localmodels-lib-qwen3-4b/Qwen3-4B",
    );
    expect(normalizeLocalPiModel("localmodels-library/qwen3-coder-30b")).toBe(
      "localmodels-library/qwen3-coder-30b",
    );
    expect(normalizeLocalPiModel("localmodels-byok/gpt-5")).toBe(
      "localmodels-byok/gpt-5",
    );
    expect(normalizeLocalPiModel(undefined)).toBeUndefined();
    expect(normalizeLocalPiModel(null)).toBeUndefined();
  });
});

describe("sameLocalPiModel", () => {
  it("never treats missing or blank selectors as equal", () => {
    expect(sameLocalPiModel(undefined, undefined)).toBe(false);
    expect(sameLocalPiModel(null, undefined)).toBe(false);
    expect(sameLocalPiModel("", "")).toBe(false);
    expect(sameLocalPiModel("   ", "   ")).toBe(false);
    expect(
      sameLocalPiModel(undefined, "localmodels-lib-qwen3-4b/Qwen3-4B"),
    ).toBe(false);
  });

  it("matches normalized legacy and direct-Pi local selectors", () => {
    expect(
      sameLocalPiModel(
        "localmodels-library/localmodels-lib-qwen3-4b/Qwen3-4B",
        "localmodels-lib-qwen3-4b/Qwen3-4B",
      ),
    ).toBe(true);
    expect(
      sameLocalPiModel(
        "localmodels-lib-qwen3-4b/Qwen3-4B",
        "localmodels-lib-qwen3-8b/Qwen3-8B",
      ),
    ).toBe(false);
  });
});

describe("findRuntimeModelMatch", () => {
  const mixedPiCatalog = [
    { id: "localmodels-byok/claude-sonnet-4", isDefault: true },
    { id: "localmodels-lib-qwen3-4b/Qwen3-4B", isDefault: false },
    { id: "localmodels-lib-llama3-8b/Llama3-8B", isDefault: false },
  ] as const;

  it("matches legacy localmodels-library/ selectors without falling back to BYOK default", () => {
    expect(
      findRuntimeModelMatch(
        mixedPiCatalog,
        "pi",
        "localmodels-library/localmodels-lib-llama3-8b/Llama3-8B",
      )?.id,
    ).toBe("localmodels-lib-llama3-8b/Llama3-8B");
  });

  it("matches legacy localmodels/localmodels-agent to a local library model even when BYOK is default", () => {
    expect(
      findRuntimeModelMatch(
        mixedPiCatalog,
        "pi",
        "localmodels/localmodels-agent",
      )?.id,
    ).toBe("localmodels-lib-qwen3-4b/Qwen3-4B");
  });

  it("matches legacy BYOK sentinels to localmodels-byok/* even when a local model is default", () => {
    const localDefaultCatalog = [
      { id: "localmodels-lib-qwen3-4b/Qwen3-4B", isDefault: true },
      { id: "localmodels-byok/gpt-5", isDefault: false },
    ] as const;
    expect(
      findRuntimeModelMatch(
        localDefaultCatalog,
        "pi",
        "localmodels/localmodels-byok",
      )?.id,
    ).toBe("localmodels-byok/gpt-5");
    expect(
      findRuntimeModelMatch(localDefaultCatalog, "pi", "localmodels-byok")?.id,
    ).toBe("localmodels-byok/gpt-5");
  });

  it("handles <runtime>-default and keeps non-Pi matching strict", () => {
    expect(findRuntimeModelMatch(mixedPiCatalog, "pi", "pi-default")?.id).toBe(
      "localmodels-byok/claude-sonnet-4",
    );
    expect(
      findRuntimeModelMatch(
        [{ id: "claude-sonnet-4", isDefault: true }],
        "claude",
        "localmodels-library/localmodels-lib-qwen3-4b/Qwen3-4B",
      ),
    ).toBeUndefined();
  });

  it("honors snake_case is_default from API catalog entries and classifies managed sources", () => {
    const apiCatalog = [
      { id: "localmodels-lib-a/A", is_default: false },
      { id: "localmodels-lib-b/B", is_default: true },
      { id: "localmodels-byok/gpt-5", is_default: false },
    ] as const;
    expect(
      findRuntimeModelMatch(apiCatalog, "pi", "localmodels/localmodels-agent")
        ?.id,
    ).toBe("localmodels-lib-b/B");
    expect(managedPiModelSource("localmodels/localmodels-agent")).toBe("local");
    expect(
      managedPiModelSource("localmodels-library/localmodels-lib-a/A"),
    ).toBe("local");
    expect(managedPiModelSource("localmodels/localmodels-byok")).toBe("byok");
    expect(managedPiModelSource("localmodels-byok/gpt-5")).toBe("byok");
    expect(managedPiModelSource("anthropic/claude-sonnet-4")).toBeUndefined();
  });
});

describe("isManagedLocalOrByokPiModel", () => {
  it.each([
    ["localmodels/qwen4", true],
    ["localmodels-library/qwen3-4b", true],
    ["localmodels-llm/qwen4", true],
    ["localmodels-lib-qwen4/Qwen4", true],
    ["localmodels-byok", true],
    ["  localmodels-byok  ", true],
    ["localmodels-byok/Qwen4-35B-A3B", true],
    ["localmodels-byok-custom/Qwen4", true],
    ["localmodels/", false],
    ["localmodels/   ", false],
    ["/qwen4", false],
    ["localmodels", false],
    ["localmodels-lib-", false],
    ["localmodels-lib-/qwen", true],
    ["anthropic/claude-sonnet-4", false],
    ["openai/gpt-5", false],
    ["claude-sonnet-4", false],
    ["", false],
    ["   ", false],
    [undefined, false],
    [null, false],
  ] as const)("classifies %j -> %s", (modelId, expected) => {
    expect(isManagedLocalOrByokPiModel(modelId)).toBe(expected);
  });
});
