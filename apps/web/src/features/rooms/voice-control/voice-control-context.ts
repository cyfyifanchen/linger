import { createContext, useContext } from "react";

import type {
  TeamHubVoiceCapture,
  TeamHubVoiceMediaPolicy,
} from "@/features/teamhub/teamhub-types";

import type { VoiceMicrophoneDevice } from "./microphone-devices";
import type { VoiceAsrFailure } from "./voice-asr-failure";

export type { VoiceAsrFailure } from "./voice-asr-failure";
export type VoiceConnectingPhase = "microphone" | "speech_recognition";

export type VoiceListenerStatus =
  | "disabled"
  | "device_disconnected"
  | "enabling"
  | "listening"
  | "standby"
  | "transcribing"
  | "composer_recording"
  | "error";
export type VoiceTranscriptStatus = "idle" | "live" | "recovering";
export type VoiceCaptureSyncStatus = "idle" | "live" | "recovering";

export type VoiceCaptureState =
  | { status: "idle" }
  | {
      capture: TeamHubVoiceCapture;
      status: "starting" | "recording" | "finalizing";
    }
  | { capture: TeamHubVoiceCapture; status: "completed" }
  | { capture?: TeamHubVoiceCapture; reason: unknown; status: "failed" };

export interface VoiceTranscriptItem {
  updatedAt?: string;
  captureId?: string;
  createdAtMs: number;
  endOffsetMs?: number;
  id: string;
  startOffsetMs?: number;
  speakerLabel?: string;
  text: string;
}

export interface VoiceControlContextValue {
  acquireComposerMicrophone(options?: {
    resumeListening?: boolean;
  }): Promise<() => Promise<void>>;
  /** Binds the microphone a voice input actually opened. */
  adoptMicrophone?(deviceId: string | undefined): Promise<void>;
  /** Live ASR failure reported by the Voice Runtime for the active session. */
  asrFailure?: VoiceAsrFailure;
  /** True while the local speech engine is loading its model for this session. */
  asrLoading?: boolean;
  boundDevice?: VoiceMicrophoneDevice;
  captureSyncStatus: VoiceCaptureSyncStatus;
  captureState: VoiceCaptureState;
  composerMicrophoneActive: boolean;
  /** Which startup phase is running while `listenerStatus === "enabling"`. */
  connectingPhase?: VoiceConnectingPhase;
  /** Clears the remembered microphone binding without tearing down active sessions or captures. */
  clearDeviceBinding?(): Promise<void>;
  connectDevice(deviceId: string): Promise<void>;
  devices: VoiceMicrophoneDevice[];
  discoverDevices(): Promise<VoiceMicrophoneDevice[]>;
  disconnectDevice(): Promise<void>;
  disable(): Promise<void>;
  enable(): Promise<void>;
  leavePage?(): Promise<void>;
  listenerError?: string;
  listenerStatus: VoiceListenerStatus;
  microphoneMuted: boolean;
  /** True while active capture stays strictly at digital zero. */
  microphoneSilent?: boolean;
  partialTranscript?: string;
  /** Present once Stop gave up with the Capture still recording; tries again. */
  retryStop?(): Promise<void>;
  selectedDeviceId: string;
  setMicrophoneMuted(muted: boolean): Promise<void>;
  selectDevice(deviceId: string, options?: { manual?: boolean }): Promise<void>;
  selectTargetRoom?(roomId: string): Promise<void>;
  startCapture(): Promise<unknown>;
  startNewCapture(): Promise<void>;
  stopCapture(): Promise<unknown>;
  targetAgentName?: string;
  targetRoomId?: string;
  tenantId?: string;
  transcriptItems: VoiceTranscriptItem[];
  transcriptStatus: VoiceTranscriptStatus;
}

// What the deployment offers. Undefined while the workspace reads its voice
// policy or loads the LiveKit engine; outside a workspace everything is offered.
export interface VoiceCapabilities {
  /** Soniox transcription works now. */
  voiceMedia: boolean;
  /** The deployment can run voice, so its entries show even without a key. */
  voiceAvailable: boolean;
  /** The workspace's policy, for the key dialog's statuses. */
  policy?: TeamHubVoiceMediaPolicy;
}
export const VoiceCapabilitiesContext = createContext<
  VoiceCapabilities | undefined
>({ voiceAvailable: true, voiceMedia: true });

// Present only once the voice backend stopped retrying on its own; calling it
// tries again.
export const VoiceConnectionRetryContext = createContext<
  (() => void) | undefined
>(undefined);

export const VoiceControlContext =
  createContext<VoiceControlContextValue | null>(null);

export function useVoiceControl() {
  const value = useContext(VoiceControlContext);
  if (!value) throw new Error("Voice Control Provider is unavailable");
  return value;
}

export function useOptionalVoiceControl() {
  return useContext(VoiceControlContext);
}
