import path from "node:path";
import { validateModelConfig } from "./instance.js";
import {
  BYOK_PROTOCOL_ENDPOINTS,
  DEFAULT_BYOK_PATH,
} from "@linger/service-kit/byok-endpoint";
import { checkByokEndpoint, listByokModels } from "./byok-source.js";
import { saveRuntimeProfile } from "./runtime-profile.js";
import { type NativeRuntime } from "./managed-runtimes.js";
export type ApiKeyProvider = "openai" | "anthropic" | "openai-compatible";
export interface CompatibleModel {
  baseUrl: string;
  model: string;
}
/** Legacy native login uses the same endpoint checks as the model source UI. */
export async function saveRuntimeApiKey(
  root: string,
  runtime: NativeRuntime,
  provider: ApiKeyProvider,
  apiKey: string,
  model?: CompatibleModel,
  dependencies: {
    check?: typeof checkByokEndpoint;
    list?: typeof listByokModels;
  } = {},
) {
  if (
    runtime === "antigravity" ||
    !apiKey ||
    apiKey.length > 4096 ||
    [...apiKey].some(
      (character) =>
        character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127,
    ) ||
    !["openai", "anthropic", "openai-compatible"].includes(provider) ||
    (runtime === "codex" && provider !== "openai") ||
    (runtime === "claude" && provider !== "anthropic")
  )
    throw new Error("Invalid runtime credentials");
  if (provider === "openai-compatible") {
    if (runtime !== "pi" || !model)
      throw new Error("Invalid runtime credentials");
    validateModelConfig({ ...model, apiKey });
  } else if (model) throw new Error("Invalid runtime credentials");
  const home = path.resolve(root, "../..");
  try {
    const signal = AbortSignal.timeout(120000);
    const piKey =
      (apiKey.startsWith("!") ? "$" : "") + apiKey.replaceAll("$", () => "$$");
    if (model) {
      const baseUrl = model.baseUrl.replace(/\/+$/u, "");
      const { contextWindow } = await (dependencies.check ?? checkByokEndpoint)(
        home,
        {
          baseUrl,
          path: "",
          endpoint: BYOK_PROTOCOL_ENDPOINTS["openai-chat"],
          protocol: "openai-chat",
          apiKey,
          modelId: model.model,
        },
        signal,
      );
      await saveRuntimeProfile(home, "pi", {
        "models.json": JSON.stringify({
          providers: {
            localmodels: {
              baseUrl,
              api: "openai-completions",
              apiKey: piKey,
              models: [
                {
                  id: model.model,
                  name: model.model,
                  reasoning: false,
                  input: ["text"],
                  contextWindow,
                  maxTokens: 4096,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                },
              ],
            },
          },
        }),
        "settings.json": JSON.stringify({
          defaultProvider: "localmodels",
          defaultModel: model.model,
        }),
      });
      return;
    }
    const protocol =
      provider === "anthropic" ? "anthropic" : "openai-responses";
    await (dependencies.list ?? listByokModels)(
      home,
      {
        baseUrl:
          provider === "anthropic"
            ? "https://api.anthropic.com"
            : "https://api.openai.com",
        path: DEFAULT_BYOK_PATH,
        endpoint: BYOK_PROTOCOL_ENDPOINTS[protocol],
        protocol,
        apiKey,
      },
      signal,
    );
    const native =
      runtime === "claude"
        ? { env: { ANTHROPIC_API_KEY: apiKey } }
        : runtime === "codex"
          ? { OPENAI_API_KEY: apiKey }
          : { [provider]: { type: "api_key", key: piKey } };
    await saveRuntimeProfile(home, runtime, {
      [runtime === "claude" ? "settings.json" : "auth.json"]:
        JSON.stringify(native),
    });
  } catch {
    throw new Error(
      "Runtime credential configuration failed. Check the provider settings and network, then retry.",
    );
  }
}
