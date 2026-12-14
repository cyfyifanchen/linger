import type {
  TeamHubPluginCapability,
  TeamHubLocalComputer,
  TeamHubLocalComputerPlugin,
} from "@/features/teamhub/teamhub-types";

export function splitPluginModelId(
  modelId: string | undefined | null,
): { readonly pluginId: string; readonly rawModel: string } | undefined {
  if (!modelId) return undefined;
  const trimmed = modelId.trim();
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0 || slashIndex >= trimmed.length - 1) return undefined;
  return {
    pluginId: trimmed.slice(0, slashIndex),
    rawModel: trimmed.slice(slashIndex + 1),
  };
}

export function pluginModelName(id: string): string {
  const route = splitPluginModelId(id);
  if (!route) return id;
  try {
    const tuple: unknown = JSON.parse(route.rawModel);
    if (
      Array.isArray(tuple) &&
      tuple.length === 2 &&
      typeof tuple[1] === "string"
    )
      return tuple[1];
  } catch {
    // ACP also permits plain, provider-defined model IDs.
  }
  return route.rawModel;
}

export function stripPluginPrefixFromModelLabel(
  label: string,
  harnessName: string,
): string {
  const trimmedName = harnessName.trim();
  if (!trimmedName) return label;
  for (const separator of [" \u00b7 ", " - ", ": "]) {
    const prefix = `${trimmedName}${separator}`;
    if (label.startsWith(prefix)) {
      return label.slice(prefix.length).trim() || label;
    }
  }
  return label;
}

export function resolvePluginCapabilities(
  plugin: Pick<TeamHubLocalComputerPlugin, "capabilities">,
): readonly TeamHubPluginCapability[] {
  return plugin.capabilities && plugin.capabilities.length > 0
    ? plugin.capabilities
    : ["runtime"];
}

export function hasAcpRuntimeCapability(
  plugin: Pick<TeamHubLocalComputerPlugin, "capabilities">,
): boolean {
  return resolvePluginCapabilities(plugin).includes("runtime");
}

export function isStandaloneRuntime(
  plugin: TeamHubLocalComputerPlugin,
): boolean {
  const capabilities = resolvePluginCapabilities(plugin);
  return capabilities.length === 1 && capabilities[0] === "runtime";
}

// A composite package may still provide Markdown skills or HTTP connectors.
export function runtimeBlockedByPolicy(
  computer: Pick<TeamHubLocalComputer, "allow_unverified_plugins">,
  plugin: TeamHubLocalComputerPlugin,
): boolean {
  return (
    plugin.source === "local" &&
    computer.allow_unverified_plugins === false &&
    isStandaloneRuntime(plugin)
  );
}

export function needsRuntimeSetup(plugin: TeamHubLocalComputerPlugin): boolean {
  if (!isStandaloneRuntime(plugin)) return false;
  // A running CLI can authenticate through its own login without a saved key.
  return (
    plugin.status === "authentication_required" ||
    (!plugin.enabled &&
      plugin.allowed_env.some(
        (field) =>
          field.required && !plugin.configured_env_keys.includes(field.key),
      ))
  );
}

export function resolveAgentPlugin(
  computer: Pick<TeamHubLocalComputer, "local_plugins"> | undefined,
  runtimeType: string | undefined,
  modelId: string | undefined | null,
): TeamHubLocalComputerPlugin | undefined {
  if (runtimeType !== "acp") return undefined;
  const plugins = (computer?.local_plugins ?? []).filter(
    hasAcpRuntimeCapability,
  );
  if (plugins.length === 0) return undefined;
  const parsed = splitPluginModelId(modelId);
  if (parsed) {
    return plugins.find((item) => item.id === parsed.pluginId);
  }
  return (
    plugins.find((item) => item.enabled && item.status === "ready") ??
    plugins.find((item) => item.enabled) ??
    plugins[0]
  );
}

export function pluginChoice(
  plugin: Pick<TeamHubLocalComputerPlugin, "id">,
): string {
  return `acp:${plugin.id}`;
}

export function pluginRuntimeSelection<Model extends { readonly id: string }>({
  computer,
  runtimeType,
  pluginId,
  modelId,
  models,
}: {
  computer: Pick<TeamHubLocalComputer, "local_plugins"> | undefined;
  runtimeType: string | undefined;
  pluginId: string;
  modelId: string | undefined;
  models: readonly Model[];
}) {
  const enabledPlugins = (computer?.local_plugins ?? []).filter(
    (plugin) => plugin.enabled && hasAcpRuntimeCapability(plugin),
  );
  const activePlugin =
    runtimeType === "acp"
      ? (enabledPlugins.find((plugin) => plugin.id === pluginId) ??
        resolveAgentPlugin(computer, runtimeType, modelId) ??
        enabledPlugins[0])
      : undefined;
  const matchesModel = (id: string) =>
    !activePlugin || splitPluginModelId(id)?.pluginId === activePlugin.id;
  return {
    enabledPlugins,
    activePlugin,
    matchesModel,
    modelOptions: activePlugin
      ? models.filter((item) => matchesModel(item.id))
      : models,
    pluginForChoice: (value: string) =>
      enabledPlugins.find((plugin) => pluginChoice(plugin) === value),
  };
}
