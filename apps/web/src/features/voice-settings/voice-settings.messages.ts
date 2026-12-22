import { defineMessages } from "@/i18n/messages";

export const voiceSettingsMessages = defineMessages("voiceSettings", {
  title: "Voice",
  voiceModeLabel: "Voice mode",
  sourceCloud: "Cloud",
  sourceLocal: "Local",
  liveVoiceHeading: "Live voice calls",
  openaiHeading: "GPT-Live 1.1",
  liveProvider: "Live voice on this device",
  meetingRecordingHeading: "Meeting recording",
  listeningHeading: "Speech to text",
  speakingHeading: "Text to speech",
  keyStatusReady: "Ready",
  keyStatusServer: "Set by your server",
  keyStatusMissing: "Not set",
  sonioxDetailFromEnvironment:
    "Speech to text for meetings, Pocket Notes, and chat. Set with SONIOX_API_KEY on the server.",
  speechModelHeading: "Speech-to-text",
  tabLocal: "On this computer",
  voiceSettingsLink: "Voice settings",
  openVoiceSettings: "More voice settings",
  runtimeError: "Runtime error",

  fallbackInsufficientVram:
    "Running on CPU because available GPU memory (VRAM) is not enough for this speech model.",
  fallbackInsufficientUnifiedMemory:
    "Running on CPU because available unified memory is not enough for GPU acceleration.",
  fallbackMemoryPressureWarn:
    "Running on CPU to reduce system memory pressure.",
  fallbackMemoryPressureCritical:
    "Running on CPU because system memory pressure is critical.",
  fallbackDriverUpdateRequired:
    "Running on CPU because the GPU driver needs an update for speech acceleration.",
  fallbackVulkanUnavailable:
    "Running on CPU because Vulkan GPU support is unavailable on this computer.",
  fallbackGpuEngineUnavailable:
    "Running on CPU because the GPU speech engine is not installed on this computer.",
  fallbackGpuUnsupportedPlatform:
    "Running on CPU because GPU acceleration is not supported on this platform.",
  fallbackCpuOptimalForInt8:
    "Running on CPU — this INT8 speech model is optimized for fast CPU execution with zero GPU memory.",
  fallbackGpuInitFailed:
    "GPU initialization failed, so speech recognition automatically fell back to CPU.",
  fallbackRuntimeOomFallback:
    "GPU ran out of memory during transcription and automatically fell back to CPU.",
  fallbackYieldedToLlm:
    "Speech recognition yielded GPU memory to the active local LLM and is running on CPU.",
  fallbackNoSupportedGpu:
    "No supported GPU was detected on this computer; running on CPU automatically.",

  capabilityAccurate: "Accurate",
  capabilityLegacy: "Legacy",
  capabilityMultilingual: "Multilingual",
  capabilityTiny: "Tiny",
  capabilityStandard: "Standard",
  capabilityHigherQuality: "{label} · Higher quality",
  capabilityBestQuality: "{label} · Best quality",
  modelSummary: "{count} languages · {size}",
  modelSummaryNamed: "{languages} · {size}",
  languagePair: "{first} and {second}",
  sizeKb: "{kb} KB",
  sizeMb: "{mb} MB",
  sizeGb: "{gb} GB",
  downloadProgressLabel: "{name} download progress",

  statusLoading: "Loading…",
  statusInUse: "In use",
  statusFailed: "Failed",
  statusLoadFailed: "Failed to load",
  endingCancel: "Cancelling…",
  endingRemove: "Deleting…",

  actionDownload: "Download",
  actionCancel: "Cancel",
  actionRetry: "Retry",
  actionRefresh: "Refresh",
  actionSwitchToCloud: "Switch to Cloud",
  actionUseInstead: "Use {name} instead",

  runtimeFailedTitle: "The {name} model failed to load",
  runtimeFailedTitleUnnamed: "The speech model failed to load",
  runtimeFailedBody:
    "Voice input on this computer will not work until the model loads. Try again, use another speech model or cloud speech, or save diagnostics for support.",
  runtimeFailedDetails: "Technical details",

  deleteDialogTitle: "Delete speech-to-text model?",
  deleteDialogBody:
    "Remove {name} from this computer to free {size} of disk space. You can download it again later.",
  deleteDialogConfirm: "Delete",

  unavailableNoComputerTitle: "No local Computer connected",
  unavailableNoComputerBody:
    "Connect a Computer in <link>Settings → Computers</link> to run speech recognition on your own machine, or switch to Cloud.",
  unavailableOfflineTitle: "{name} is offline",
  unavailableOfflineBody:
    "Reconnect {name} in <link>Settings → Computers</link> to download or manage local speech models, or switch to Cloud.",
  unavailableToolNotInstalled:
    "Choose Set up local models in <link>Settings → Models</link> on this Computer, or switch to Cloud.",
  unavailableSpeechUnsupported:
    "This Computer's local models tool does not support local speech yet. Update it in <link>Settings → Computers</link> or switch to Cloud.",
  unavailableToolFailed:
    "The local speech runtime reported an error on this Computer. Try refreshing or switch to Cloud.",
  unavailableNotReported:
    "Waiting for this Computer to report its local speech status. Try refreshing or switch to Cloud.",
  unavailableReadOnly:
    "Only this Computer's owner can download or remove local speech models.",
  loadFailedTitle: "Could not load local speech models",

  errorComputerOffline: "This Computer is offline. Reconnect it and try again.",
  errorForbidden:
    "Only this Computer's owner can change its local speech models.",
  errorUnavailable: "Local speech is currently unavailable on this Computer.",
  errorModelUnknown: "This Computer does not recognize that speech model.",
  errorInvalidState:
    "That action is not available in the model's current state.",
  errorJobRunning:
    "Another speech model task is already running on this Computer.",
  errorDiskInsufficient:
    "Not enough free disk space on this Computer to download this model.",
  errorMemoryInsufficient:
    "Not enough free memory on this Computer to load this model.",
  errorPlatformUnsupported:
    "This speech model is not supported on this Computer's platform.",
  errorActionFailed:
    "The Computer could not complete that speech model action.",
  errorActionUnconfirmed:
    "The Computer did not confirm the action in time. Try again.",
  errorServiceUnavailable:
    "Local speech management is temporarily unavailable. Try again.",
  errorSettingsSave: "Could not save voice settings. Try again.",

  languageLabel: "Language",
  languageAuto: "Auto-detect",
  languageZh: "Chinese",
  languageEn: "English",
  languageJa: "Japanese",
  languageKo: "Korean",
  languageYue: "Cantonese",
  languageEs: "Spanish",
  languageFr: "French",
  languageDe: "German",
  languagePt: "Portuguese",
  languageRu: "Russian",
  languageAr: "Arabic",
  languageHi: "Hindi",

  inputLabel: "Input",
  inputSystemDefault: "System default",
  inputGrantAccess: "Grant microphone access",

  quickSetupLocalSubtitle:
    "Free & private — runs speech recognition locally on your Computer with no API key.",
  quickSetupLocalLiveSubtitle:
    "Download a listening and speaking model on your Computer, or switch to Cloud.",
  quickSetupStartDictation: "Start dictation",
  quickSetupUseModel: "Use model",
  quickSetupEnabling: "Enabling…",
  quickSetupNoOnlineComputer:
    "No online Computer with local speech was found. You can still use Cloud transcription.",

  ttsModelLabel: "TTS model",
  ttsModelActionDownload: "Download",
  ttsModelActionCancel: "Cancel",
  ttsModelActionRetry: "Retry",
  ttsModelDeleteTitle: "Delete text-to-speech model?",
  ttsModelDeleteBody:
    "Remove {name} from this computer to free {size} of disk space. You can download it again later.",
  ttsUnavailableDeploymentTitle: "Local models are not enabled here",
  ttsUnavailableDeploymentBody: "This server does not run local speech models.",
  ttsUnavailableNoComputerTitle: "No local Computer connected",
  ttsUnavailableNoComputerBody:
    "Connect a Computer in <link>Settings → Computers</link> to use local TTS models.",
  ttsUnavailableOfflineTitle: "Local TTS unavailable ({name} offline)",
  ttsUnavailableOfflineBody:
    "Reconnect {name} in <link>Settings → Computers</link> to manage or play local TTS models.",
  ttsUnavailableUnsupportedTitle: "Local TTS requires a newer kit",
  ttsUnavailableUnsupportedBody:
    "This Computer's local models tool does not include local TTS yet. Update it in <link>Settings → Computers</link>.",
  ttsUnavailableToolNotInstalled:
    "Choose Set up local models in <link>Settings → Models</link> on this Computer.",
  ttsUnavailableToolFailed:
    "The local TTS runtime reported an error on this Computer. Try refreshing.",
  ttsUnavailableNotReported:
    "Waiting for this Computer to report its local TTS catalog. Try refreshing.",
  ttsUnavailableReadOnly:
    "Only this Computer's owner can download or remove local TTS models.",
  ttsFallbackYieldedToStt:
    "Text-to-speech yielded GPU memory to active speech recognition and is running on CPU.",
  ttsVoiceLabel: "Voice",
  ttsVoiceModelDefault: "Model default voice",
  ttsVoiceUnavailable: "No voices reported yet",
  ttsCloneComplianceTitle: "Voice cloning compliance notice (GB 45438-2025)",
  ttsCloneComplianceBody:
    "Before using a cloned voice, obtain explicit authorization from the speaker and ensure AI-synthesized audio (AIGC) is clearly labeled.",
  ttsPreviewAction: "Preview",
  ttsPreviewStop: "Stop",
  ttsPreviewLoading: "Synthesizing…",
  ttsPreviewPlaying: "Playing sample…",
  ttsPreviewPlayingDevice: "Playing sample ({device})…",
  ttsPreviewSample: "Hello! This is a voice preview from Linger.",
  ttsPreviewNeedsDownload: "Download the selected TTS model first.",
  ttsPreviewNeedsOnlineComputer:
    "Reconnect your Computer to preview local TTS.",
  ttsPreviewFailed: "Could not preview this voice right now. Try again.",
  ttsErrorVoiceUnknown: "This Computer does not recognize the selected voice.",
  ttsErrorUnsupported:
    "This Computer's local models tool does not support local TTS yet.",
  ttsErrorUnavailable: "Local TTS is currently unavailable on this Computer.",
  ttsErrorActionFailed: "The Computer could not complete that TTS action.",
  ttsErrorSynthesizeFailed: "Local TTS synthesis failed on this Computer.",
  ttsErrorServiceUnavailable:
    "Local TTS management is temporarily unavailable. Try again.",
  ttsErrorJobRunning:
    "Another TTS model task is already running on this Computer.",
  ttsErrorModelUnknown: "This Computer does not recognize that TTS model.",
  ttsErrorPlatformUnsupported:
    "This TTS model is not supported on this Computer's platform.",
  ttsErrorForbidden:
    "Only this Computer's owner can change its local TTS models.",
});
