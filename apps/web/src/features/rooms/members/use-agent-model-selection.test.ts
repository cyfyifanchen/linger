import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  localModelEngineBadges,
  stripEngineSuffix,
} from "@/features/local-models/local-model-engine";
import type { LocalModelsView } from "@/features/local-models/local-models-queries";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";

import { type LocalComputer, resolveModelOnRuntime } from "./agent-move-target";
import { localPiModelMap } from "./runtime-setting-rows";
import {
  normalizeLocalPiModel,
  reasoningEffortLabel,
} from "./use-agent-model-selection";

afterEach(() => resetLanguageForTest());

describe("reasoningEffortLabel", () => {
  it("translates known reasoning efforts including minimal and off", async () => {
    expect(reasoningEffortLabel("off")).toBe("Off");
    expect(reasoningEffortLabel("minimal")).toBe("Minimal");
    expect(reasoningEffortLabel("xhigh")).toBe("Extra");

    await setLanguage("zh-CN");
    expect(reasoningEffortLabel("off", translate)).toBe(
      zhCN.composer.effortOff,
    );
    expect(reasoningEffortLabel("minimal", translate)).toBe(
      zhCN.composer.effortMinimal,
    );
    expect(reasoningEffortLabel("xhigh", translate)).toBe(
      zhCN.composer.effortExtraHigh,
    );
  });

  it("formats unknown future effort tokens cleanly without throwing", () => {
    expect(reasoningEffortLabel("super_high")).toBe("Super high");
    expect(reasoningEffortLabel("tier-2")).toBe("Tier 2");
    expect(reasoningEffortLabel("toString")).toBe("ToString");
  });
});

describe("normalizeLocalPiModel", () => {
  it("strips the legacy localmodels-library prefix only for localmodels-lib models", () => {
    expect(
      normalizeLocalPiModel(
        "localmodels-library/localmodels-lib-qwen3-coder-30b/Qwen3-Coder-30B",
      ),
    ).toBe("localmodels-lib-qwen3-coder-30b/Qwen3-Coder-30B");
    expect(
      normalizeLocalPiModel("localmodels-lib-qwen3-coder-30b/Qwen3-Coder-30B"),
    ).toBe("localmodels-lib-qwen3-coder-30b/Qwen3-Coder-30B");
    expect(normalizeLocalPiModel("localmodels-library/qwen3-coder-30b")).toBe(
      "localmodels-library/qwen3-coder-30b",
    );
    expect(normalizeLocalPiModel(undefined)).toBeUndefined();
  });

  it("normalizes localPiModelMap keys across legacy and direct-Pi prefixes", () => {
    const view = {
      available: true,
      models: [
        {
          model: {
            pi_model: "localmodels-library/localmodels-lib-qwen3-4b/Qwen3-4B",
            state: "idle",
          },
        },
        {
          model: {
            pi_model: "localmodels-lib-loaded/Loaded",
            state: "loaded",
          },
        },
      ],
    } as unknown as LocalModelsView;
    const byId = localPiModelMap(view);
    expect(byId.get("localmodels-lib-qwen3-4b/Qwen3-4B")?.state).toBe("idle");
    expect(
      byId.get(
        normalizeLocalPiModel(
          "localmodels-library/localmodels-lib-qwen3-4b/Qwen3-4B",
        ),
      )?.state,
    ).toBe("idle");
    expect(byId.get("localmodels-lib-loaded/Loaded")?.state).toBe("loaded");
  });

  it("derives localModelEngineBadges only for multi-engine or accelerated hosts", () => {
    const singleLlama = {
      available: true,
      models: [
        {
          model: {
            engine: "llama.cpp",
            engine_label: "llama.cpp b12588 · Metal",
            pi_model: "localmodels-lib-inkling-2-mini/Inkling-2-Mini",
          },
        },
      ],
    } as unknown as LocalModelsView;
    expect(localModelEngineBadges(singleLlama).size).toBe(0);

    const dualMac = {
      available: true,
      models: [
        {
          model: {
            engine: "llama.cpp",
            engine_label: "llama.cpp b12588 · Metal",
            pi_model:
              "localmodels-library/localmodels-lib-inkling-2-mini/Inkling-2-Mini",
          },
        },
        {
          model: {
            engine: "polystrata",
            engine_label: "PolyStrata 0.2.20-poly.9 · Metal",
            pi_model: "localmodels-lib-inkling-2-mini-q4-poly/Inkling-2-Mini",
          },
        },
      ],
    } as unknown as LocalModelsView;
    const badges = localModelEngineBadges(dualMac);
    expect(badges.get("localmodels-lib-inkling-2-mini/Inkling-2-Mini")).toEqual(
      {
        engine: "llama.cpp",
        label: "llama.cpp",
        title: "llama.cpp b12588 · Metal",
      },
    );
    expect(
      badges.get("localmodels-lib-inkling-2-mini-q4-poly/Inkling-2-Mini"),
    ).toEqual({
      engine: "polystrata",
      label: "PolyStrata",
      title: "PolyStrata 0.2.20-poly.9 · Metal",
    });

    const withMlxDisplayName = {
      available: true,
      models: [
        ...dualMac.models,
        {
          model: {
            engine_display_name: "MLX",
            engine_label: "MLX 0.24 · Metal",
            pi_model: "localmodels-lib-inkling-2-mini-mlx/Inkling-2-Mini",
          },
        },
      ],
    } as unknown as LocalModelsView;
    expect(
      localModelEngineBadges(withMlxDisplayName).get(
        "localmodels-lib-inkling-2-mini-mlx/Inkling-2-Mini",
      ),
    ).toEqual({
      label: "MLX",
      title: "MLX 0.24 · Metal",
    });
    expect(
      stripEngineSuffix("Inkling 2 Mini (4-bit) · MLX", {
        engine: undefined,
        engine_display_name: "MLX",
      }),
    ).toBe("Inkling 2 Mini (4-bit)");
  });
});

describe("resolveModelOnRuntime", () => {
  const agentWithModel = (model: string, runtimeType: "acp" | "pi" = "pi") =>
    ({
      runtime: {
        model,
        placement: {
          computer_id: "computer-old",
          runtime_type: runtimeType,
          type: "local",
          workspace_grant_id: "grant-workspace",
        },
      },
    }) as unknown as TeamHubTenantAgent;

  const piRuntime = (
    models: LocalComputer["runtimes"][number]["models"],
  ): LocalComputer["runtimes"][number] => ({
    models,
    status: "ready",
    type: "pi",
  });

  const byokModel = {
    id: "localmodels-byok/gpt-5.4",
    label: "GPT-5.4",
    is_default: true,
  };
  const localModel = {
    id: "localmodels-lib-qwen3-4b/Qwen3-4B",
    label: "Qwen3 4B",
    is_default: false,
  };

  it("keeps ACP moves on the original plugin even when a different one is ready first", () => {
    const agent = agentWithModel("second/old", "acp");
    const first = { id: "first/basic", label: "Basic" };
    const second = { id: "second/new", label: "New" };
    const runtime = { type: "acp", status: "ready" } as const;
    expect(
      resolveModelOnRuntime(agent, { ...runtime, models: [first, second] })
        .model,
    ).toBe(second.id);
    expect(
      resolveModelOnRuntime(agent, { ...runtime, models: [first] }).model,
    ).toBe("");
  });

  it("preserves local and BYOK source categories for legacy sentinels regardless of catalog order", () => {
    expect(
      resolveModelOnRuntime(
        agentWithModel("localmodels/localmodels-agent"),
        piRuntime([byokModel, localModel]),
      ).model,
    ).toBe(localModel.id);

    expect(
      resolveModelOnRuntime(
        agentWithModel("localmodels/localmodels-byok"),
        piRuntime([
          { ...localModel, is_default: true },
          { ...byokModel, is_default: false },
        ]),
      ).model,
    ).toBe(byokModel.id);

    expect(
      resolveModelOnRuntime(
        agentWithModel("localmodels-byok"),
        piRuntime([localModel, byokModel]),
      ).model,
    ).toBe(byokModel.id);
  });

  it("leaves the model empty instead of crossing local and BYOK when the target lacks that source", () => {
    expect(
      resolveModelOnRuntime(
        agentWithModel("localmodels/localmodels-agent"),
        piRuntime([byokModel]),
      ).model,
    ).toBe("");

    expect(
      resolveModelOnRuntime(
        agentWithModel("localmodels/localmodels-byok"),
        piRuntime([localModel]),
      ).model,
    ).toBe("");
  });

  it("prefers the default model within the same Pi source category over an earlier standby model", () => {
    const standbyLocal = {
      id: "localmodels-lib-gemma3-4b/Gemma-3-4B",
      label: "Gemma 3 4B",
      is_default: false,
    };
    const defaultLocal = {
      ...localModel,
      is_default: true,
    };
    expect(
      resolveModelOnRuntime(
        agentWithModel("localmodels-lib-old/Old-Local"),
        piRuntime([byokModel, standbyLocal, defaultLocal]),
      ).model,
    ).toBe(defaultLocal.id);
  });
});
