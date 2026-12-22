import { defineMessages } from "@/i18n/messages";

/** An Agent's Runtime settings, and what moving it to another Computer does. */
export const agentRuntimeMessages = defineMessages("agentRuntime", {
  title: "Runtime settings",
  textOnly: "Text only",
  visionScope:
    "Saving changes {agent}’s model across all Rooms and may reset the current session. Send your draft or ask for a fresh read after switching.",
  visionFollowers:
    "Idle linked Agents on the same Computer and workspace will also switch to this model.",
  visionStale:
    "The model list is out of date. Wait for the Computer to refresh it before switching.",
  imageTextOnly:
    "{agent} is using {model}, a text-only model. You can share images in this Room, but {agent} can’t inspect them.",
  imageUnknown:
    "Image support for {agent}’s model, {model}, is unverified. Check the model before asking it to inspect images.",
  switchVision: "Switch to {model}",
  chooseVision: "Choose image-capable model",
  sendFile: "Send as file",
  askCreator: "Ask {agent}’s creator to switch models, or describe the image.",
  waitToSwitch: "Wait for {agent} to finish before switching models.",
  describeImage: "Describe the image or paste its text.",
  visionOffline: "The Computer is offline.",
  visionLoading: "An image-capable model is still loading or downloading.",
  visionMemory:
    "There isn’t enough free memory to load an image-capable model.",
  visionFailed: "An image-capable model failed to load or download.",
  visionChanged:
    "The Agent or model is no longer available for this change. Close the dialog and check again.",
  moveAgent: "Move Agent",
  saveRuntime: "Save Runtime",
  computer: "Computer",
  computerLabel: "Agent computer",
  chooseComputer: "Choose a computer",
  online: "Online",
  offline: "Offline",
  onlineUpgrade: "Online · Upgrade required",
  offlineUpgrade: "Offline · Upgrade required",
  runtime: "Runtime",
  runtimeLabel: "Agent runtime",
  chooseRuntime: "Choose a runtime",
  model: "Model",
  modelLabel: "Agent model",
  defaultModelBadge: "Default",
  localModelSource: "Local",
  modelContextKiloTokens: "{thousands}K",
  quantFidelityNearLossless: "Near-lossless",
  quantFidelityHighFidelityCompact: "High-fidelity compact",
  quantFidelityBalanced: "Balanced",
  quantFidelityCompact: "Compact",
  quantFidelityUltraCompact: "Ultra-compact",
  noModels: "No models available",
  unavailableOption: "{name} · Unavailable",
  reasoning: "Thinking",
  reasoningLabel: "Agent thinking depth",
  thinkingTooltip: "Thinking: {effort}",
  waitForAgent: "Wait for this Agent to finish before saving changes.",
  moveHint: "Local files stay on the old computer.",
  workspaceRebindHint:
    "The saved workspace is unavailable. Saving will use {workspace}.",
  noWritableWorkspace:
    "This computer has no writable workspace. Choose another computer.",
  noWritableWorkspaceLocked:
    "This computer has no writable workspace. Add a writable folder in <link>Settings › Computers</link>.",
  currentModelUnavailable:
    "The current model is unavailable. Choose another model.",
  noRuntimeModels: "No models are available for this runtime.",
  optionsUnavailable: "Runtime options are unavailable.",
  installAndSignIn:
    "Install and sign in to this runtime on the computer, then wait for it to become ready.",
  missingDefault:
    "{runtime} isn't ready on {computer}. Choose another Runtime.",
  missingDefaultAnywhere:
    "{runtime} isn't ready on any other computer. Choose another Runtime.",
  targetKeeps: "Keeps {summary}.",
  targetUses: "Uses {summary}.",
  targetUsesModelMissing: "Uses {summary}. {model} isn't available there.",
  targetUsesReasoningWas: "Uses {summary}. Reasoning was {effort}.",
});
