import {
  readRuntimeProfile,
  runtimeProfileDirectory,
  saveRuntimeProfile,
} from "./runtime-profile.js";
import path from "node:path";
import { probeRuntimesWithDaemon } from "./daemon-runtime-probe.js";
import { BYOK_PROTOCOL_ENDPOINTS } from "@linger/service-kit/byok-endpoint";
import { checkByokEndpoint } from "./byok-source.js";
import {
  inspectRuntimeWithDaemon,
  runtimeBinding,
  runtimeEnvironmentFromDescriptors,
} from "./managed-runtimes.js";
import { readSetupChoice } from "./setup-selection.js";
import { validateModelConfig } from "./instance.js";
export interface RuntimeModel {
  baseUrl: string;
  model: string;
  apiKey: string;
}
export async function checkRuntimeModel(
  model: RuntimeModel,
  signal: AbortSignal,
  dependencies: { home: string; check?: typeof checkByokEndpoint },
) {
  validateModelConfig(model);
  signal.throwIfAborted();
  try {
    return await (dependencies.check ?? checkByokEndpoint)(
      dependencies.home,
      {
        baseUrl: model.baseUrl,
        path: "",
        protocol: "openai-responses",
        endpoint: BYOK_PROTOCOL_ENDPOINTS["openai-responses"],
        apiKey: model.apiKey,
        modelId: model.model,
      },
      signal,
    );
  } catch {
    signal.throwIfAborted();
    throw new Error(
      "Runtime model configuration failed. Check the provider settings and network, then retry.",
    );
  }
}

export async function configureManagedCodex(
  root: string,
  model: RuntimeModel,
  signal: AbortSignal,
  dependencies: { check?: typeof checkByokEndpoint } = {},
) {
  const home = path.resolve(root, "../..");
  const checked = await checkRuntimeModel(model, signal, {
    home,
    ...dependencies,
  });
  signal.throwIfAborted();
  const baseUrl = model.baseUrl.replace(/\/+$/u, "");
  const id = model.model;
  const catalog = path.join(
    runtimeProfileDirectory(home, "codex"),
    "models.json",
  );
  const q = JSON.stringify;
  await saveRuntimeProfile(home, "codex", {
    "auth.json": q({ OPENAI_API_KEY: model.apiKey }),
    "model.json": q({ baseUrl, model: id, keySaved: true }),
    "models.json": q({
      models: [
        {
          slug: id,
          display_name: id,
          description: "Owner configured Responses model",
          default_reasoning_level: "low",
          supported_reasoning_levels: [
            { effort: "low", description: "Default" },
          ],
          shell_type: "unified_exec",
          visibility: "list",
          supported_in_api: true,
          priority: 0,
          base_instructions:
            "You are a helpful coding agent. Use the available tools to complete the user's request.",
          support_verbosity: false,
          default_verbosity: "low",
          apply_patch_tool_type: "freeform",
          truncation_policy: { mode: "tokens", limit: 10000 },
          context_window: checked.contextWindow,
          effective_context_window_percent: 95,
          experimental_supported_tools: [],
          input_modalities: ["text"],
        },
      ],
    }),
    "config.toml": [
      "model = " + q(id),
      'model_provider = "localmodels"',
      'model_reasoning_effort = "low"',
      "model_catalog_json = " + q(catalog),
      'web_search = "disabled"',
      "[features]",
      "apps = false",
      "plugins = false",
      "[model_providers.localmodels]",
      'name = "Owner configured model gateway"',
      "base_url = " + q(baseUrl),
      'wire_api = "responses"',
      "requires_openai_auth = false",
      "supports_websockets = false",
      "experimental_bearer_token = " + q(model.apiKey),
      "",
    ].join("\n"),
  });
}

/** Read the legacy Codex display metadata without launching a harness on every setup screen. */
export async function readManagedModel(root: string) {
  try {
    const profile = await readRuntimeProfile(
      path.resolve(root, "../.."),
      "codex",
    );
    const raw = profile?.contents.get("model.json");
    if (!raw || profile?.modified) return undefined;
    const { baseUrl, model, keySaved } = JSON.parse(raw);
    if (
      typeof baseUrl === "string" &&
      typeof model === "string" &&
      typeof keySaved === "boolean"
    )
      return { baseUrl, model, keySaved };
  } catch {
    // Missing or invalid legacy metadata has no bearing on runtime availability.
  }
  return undefined;
}

export async function managedRuntimeEnvironment(
  home: string,
  root = home,
  dependencies: {
    probeRuntimes?: typeof probeRuntimesWithDaemon;
    daemonExecutable?: string;
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<NodeJS.ProcessEnv> {
  const choice = await readSetupChoice({ root });
  if (!choice || choice === "local-models") return {};
  const seen = await inspectRuntimeWithDaemon(
    choice,
    { home, platform: dependencies.platform, env: dependencies.env },
    dependencies,
  );
  return runtimeEnvironmentFromDescriptors([
    seen?.descriptor ??
      (await runtimeBinding(
        home,
        choice,
        dependencies.platform,
        dependencies.env,
      )),
  ]);
}
