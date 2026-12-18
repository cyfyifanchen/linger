import { defineMessages } from "@/i18n/messages";

/** The Recording window of a meeting, and the microphone behind it. */
export const recordingMessages = defineMessages("recording", {
  // The window and its title bar.
  window: "Recording window",
  resizeWindow: "Resize recording window",
  meeting: "Meeting",
  minimize: "Minimize recording",
  minimizeHint: "Minimize; recording continues",
  open: "Open recording",

  // The row with the live duration and the controls.
  surface: "Hardware voice focus",
  duration: "Recording duration",
  recording: "Recording",
  recordingPaused: "Recording paused",
  pauseRecording: "Pause recording",
  resumeRecording: "Resume recording",
  pause: "Pause",
  resume: "Resume",
  stopRecording: "Stop recording",
  closeRecording: "Close recording",
  stop: "Stop",
  confirmStopTitle: "Stop recording?",
  confirmStopBody:
    "The recording is saved and summarized. You can find it in Meetings.",
  stopAndSave: "Stop & save",
  keepRecording: "Keep recording",

  // The views under the row.
  views: "Recording views",
  transcriptTab: "Transcript",
  askTab: "Ask",
  transcript: "Voice focus transcript",
  transcriptScrollArea: "Transcript scroll area",
  followLatest: "Follow latest transcript",
  transcriptPlaceholder:
    "This recording’s transcript will appear here. View previous transcripts in the chat.",
  noTranscript: "No transcript is available yet.",
  listening: "Listening…",
  startNewRecording: "Start new recording",
  startRecording: "Start recording",
  speaker: "Speaker {number}",
  reconnectMicrophone: "Reconnect microphone",
  inputMissed: {
    one: "Input missed once ({seconds}s not recorded)",
    other: "Input missed {count} times ({seconds}s not recorded)",
  },

  // What the recording is doing, as the window's title.
  titleStopFailed: "Recording not stopped",
  titleInputInterrupted: "Recording input was interrupted",
  titleOtherTab: "Recording is continuing in another tab",
  titleListening: "I’m listening to the meeting...",
  titleSaveFailed: "Recording save failed",
  titleSaving: "Saving recording...",
  titleStarting: "Starting recording…",
  titleNotStarted: "Recording did not start",
  titleReady: "Ready to start recording",

  // The line under the title.
  subtitleInputInterrupted: "Recorded content can still be saved.",
  subtitleSaveFailed: "Received transcript segments remain available here.",
  subtitleSaving: "Finishing the transcript and audio file.",
  subtitleAllowMicrophone: "Allow microphone access in the browser to begin.",
  subtitleConnecting: "Connecting the microphone…",
  subtitleStartingRecognition: "Starting speech recognition…",
  subtitleNotStarted: "Check the error below, then start recording again.",
  subtitleReady: "Start recording to capture this meeting.",

  // Progress notes while the recording runs or saves.
  statusReconnectingMicrophone:
    "Reconnecting microphone; audio delivery is not yet confirmed",
  statusReconnectingTranscript:
    "Reconnecting transcript updates; saved text will sync after reconnection",
  statusReconnectingRecording:
    "Reconnecting recording status; waiting for server confirmation",
  statusLoadingSpeechModel: "Loading speech model…",
  statusAudioNotSaved:
    "Audio is not being saved yet; only the transcript is. Retrying the recording.",
  statusMicrophoneMuted:
    "Microphone muted. Your voice is not recorded until you resume.",
  statusSilentMicrophoneMac:
    "No microphone audio detected. Check macOS Microphone permission or restart Linger.",
  statusSilentMicrophone:
    "No microphone audio detected. Check your microphone connection, mute switch, or permission settings.",
  openMicrophoneSettings: "Microphone Settings",
  restartLinger: "Restart Linger",
  statusUnconfirmedAfterStop: "Some transcript segments are unconfirmed.",
  statusUnconfirmed:
    "Some transcript segments are unconfirmed. Recording continues.",
  statusGeneratingFiles: "Generating recording and transcript files",

  stopFailed:
    "Stop didn't reach the server after 3 tries, so the recording isn't saved yet. Retry to stop and save it.",
  retryStop: "Retry",

  // Ask: questions about the recording and requests for Another Me.
  askLabel: "Ask about this recording",
  askPlaceholder: "Ask something or ask to do something",
  sendQuestion: "Send question",
  answers: "Answers about this recording",
  askEmpty:
    "Ask what was said, decided, or left open, or ask Another Me to do something, like drafting a follow-up email.",
  basedOnRecording: "Based on the recording up to {time}",
  answerFailed: "The answer could not be generated.",
  answering: "Answering…",
  sendingToAnotherMe: "Sending to Another Me…",
  notSent: "Not sent",
  sentToAnotherMe: "Sent to Another Me",

  // Why the recording or the microphone did not work.
  saveFailed: "The recording could not be saved.",
  microphoneBlocked:
    "Microphone access was blocked. Allow it in the browser, then start recording again.",
  noMicrophone:
    "No microphone is available. Connect one, then start recording again.",
  microphoneBusy: "The microphone is in use by another application.",
  microphoneDenied: "Microphone permission was denied",
  microphoneBlockedOnMac:
    "Linger can't use the microphone. Allow Linger in System Settings › Privacy & Security › Microphone, then try again.",
  microphoneInterrupted: "Microphone connection was interrupted",
  microphoneUnavailable: "Microphone access is unavailable",
  noAudioInput: "No audio input device is available",
  microphoneTimedOut: "Microphone connection timed out",
  connectMicrophone: "Connect a microphone before enabling voice",
  selectedMicrophoneUnavailable: "The selected microphone is unavailable",
  hardwareVoiceOtherTab: "Hardware voice is active in another tab",
  composerUsesMicrophone: "Composer is using the microphone",
  stopBeforeDisconnect:
    "Stop the recording before disconnecting the microphone",
  accessExpired:
    "Voice session access has expired. Sign in again or check your access to the target Agent.",
  inputNotReady:
    "Speech recognition did not become ready in time. Check that the voice service is running, then try again.",
  connectionTimedOut:
    "Voice connection timed out. Check your network and try again.",
  requestTimedOut: "Voice request timed out.",
  asrBalanceExhausted:
    "Your Soniox balance or usage limit is used up. Add credits in the Soniox Console, then try again.",
  asrKeyRejected:
    "Soniox rejected the API key. Replace it in Settings › Voice, then try again.",
  asrKeyNotPermitted:
    "This Soniox API key cannot use real-time transcription. Replace it in Settings › Voice with one that can, then try again.",
  asrUnreachable:
    "Cannot reach the speech service. Check your network or proxy, then try again.",
  asrLocalComputerOffline:
    "This computer is offline, so on-device speech recognition is unavailable. Reconnect it, or switch to cloud speech in Settings › Voice.",
  asrLocalModelFailed:
    "The speech model on this computer failed to load. Try again, or choose another speech model or cloud speech in Settings › Voice. If it keeps failing, save diagnostics from the Linger menu bar or system tray.",
  asrLocalSpeechUnavailable:
    "Speech recognition on this computer is not responding. Try again; if it keeps failing, switch to cloud speech in Settings › Voice.",
  asrFailedWithCode:
    "Live speech recognition failed ({code}). Check your speech provider settings, then try again.",
  asrStopped:
    "Live speech recognition stopped. Check your speech provider settings, then try again.",
  asrFailureRecordingContinues:
    "Live transcription stopped, but meeting audio is still being recorded.",
  asrFailureRetryingRecordingContinues:
    "Retrying live transcription. Meeting audio is still being recorded.",
  asrFailureRetrying: "Retrying speech recognition…",
  runtimeUnavailable:
    "Voice service is unavailable ({code}). Check the voice service and try again.",
  selectTargetAgain:
    "Select the recording target again in the Agent direct chat",
  anotherMeNotReady: "Your AnotherMe is not ready for recording",
  switchingTarget: "Switching recording target. Please wait",
  stopBeforeSwitching: "Stop the current recording before switching targets",
  startInDirectChat: "Start recording in the Agent direct chat",
});
