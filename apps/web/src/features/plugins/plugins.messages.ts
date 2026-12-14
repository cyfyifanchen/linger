import { defineMessages } from "@/i18n/messages";

export const pluginsMessages = defineMessages("plugins", {
  title: "Plugins",
  subtitle: "Manage runtimes, MCP servers and skills",
  all: "All",
  search: "Search plugins",
  noResults: "No matching plugins",
  about: "About",
  category: "Category",
  version: "Version",
  source: "Source",
  local: "Local import",
  builtin: "Built-in",
  connectorSection: "MCP servers",
  skillsSection: "Skills",
  runtimeVersion: "Runtime version",
  upgrade: "Update Linger on this Computer before managing plugins.",
  importPlugin: "Import plugin",
  importingPlugin: "Importing…",
  computerLabel: "Computer",
  emptyTitle: "No plugins installed yet",
  emptyDescription: "Import a ZIP in Linger Desktop.",
  desktopOnlyHint:
    "Open Linger Desktop on {computer} to import a local .zip plugin bundle.",
  offlineHint:
    "{computer} is offline. Connect it to import, configure, or toggle local plugins.",
  noComputersTitle: "Connect a Computer first",
  noComputersDescription:
    "Local plugins run on your own Computer. Connect a Computer in Settings › Computers to manage plugins.",
  openComputers: "Open Computers",
  runtime: "Runtime",
  connector: "MCP",
  skill: "Skill",
  statusSignInRequired: "Sign-in required",
  statusApiKeyRequired: "API key required",
  statusNotInstalled: "CLI not installed",
  statusNeedsAttention: "Needs attention",
  configureButton: "Configure",
  uninstall: "Uninstall",
  uninstallNotice:
    "Removes the plugin, settings and credentials. Data stored inside its installation folder will be lost. Separate plugin data is kept.",
  unavailable:
    "This Agent’s runtime plugin is unavailable. Enable it or choose another runtime.",
  manage: "Manage plugins",
  uninstallAria: "Uninstall {name}",
  enableAria: "Enable {name}",
  allowUnverifiedTitle: "Allow unverified local plugins",
  allowUnverifiedDescription:
    "These plugins can run programs on this Computer.",
  importFailedFallback: "Could not import plugin bundle.",
});
