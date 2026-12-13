import { defineMessages } from "@/i18n/messages";

export const pluginsMessages = defineMessages("plugins", {
  title: "Plugins",
  sharedAccess:
    "All Agents on this Computer can use enabled connectors and Skills. Review the plugin before enabling it.",
  upgrade: "Update Linger on this Computer before managing plugins.",
  connectorIssue: "{name} ({status})",
  importPlugin: "Import plugin",
  importingPlugin: "Importing…",
  computerLabel: "Computer",
  installedSection: "Installed",
  emptyTitle: "No plugins installed yet",
  emptyDescription:
    "Import a plugin .zip bundle in Linger Desktop to add local plugins, MCP connectors, or Skills on this Computer.",
  desktopOnlyHint:
    "Open Linger Desktop on {computer} to import a local .zip plugin bundle.",
  offlineHint:
    "{computer} is offline. Connect it to import, configure, or toggle local plugins.",
  noComputersTitle: "Connect a Computer first",
  noComputersDescription:
    "Local plugins run on your own Computer. Connect a Computer in Settings › Computers to manage plugins.",
  openComputers: "Open Computers",
  localPluginBadge: "Local Plugin",
  connectorBadge: "Connector",
  skillBadge: "Skill",
  statusEnabled: "Enabled",
  statusDisabled: "Disabled",
  statusApiKeyRequired: "API key required",
  statusNotInstalled: "CLI not installed",
  statusNeedsAttention: "Needs attention",
  modelsLine: "Models: {models}",
  connectorsLine: "Connectors: {connectors}",
  connectorWithTools: {
    one: "{name} ({count} tool)",
    other: "{name} ({count} tools)",
  },
  skillsLine: "Skills: {skills}",
  installCommandLine: "Install CLI: {command}",
  configureButton: "Configure",
  uninstallAria: "Uninstall {name}",
  enableAria: "Enable {name}",
  localExecutionSection: "Local plugin execution",
  allowUnverifiedTitle: "Allow unverified local plugins",
  allowUnverifiedDescription:
    "Allow community plugins to launch local ACP runtimes or stdio MCP servers on your Computer.",
  allowUnverifiedActiveNote:
    "Enabled local plugins can run child processes on your Computer.",
  importFailedFallback: "Could not import plugin bundle.",
});
