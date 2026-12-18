import {
  Loading03Icon,
  AiTranscribeAudioIcon,
} from "@hugeicons/core-free-icons";
import { use, useEffect, useEffectEvent, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { roomListMessages } from "../room-list.messages";
import { useOptionalVoiceModeSession } from "../chat/voice-mode/voice-mode-session";
import { voiceModeMessages } from "../chat/voice-mode/voice-mode.messages";
import { LazyVoiceKeyDialog } from "./lazy-voice-key-dialog";
import { openRecordingWindow } from "./recording-window-store";
import { useTranscriptionClick } from "./use-transcription-click";
import {
  useOptionalVoiceControl,
  VoiceCapabilitiesContext,
  VoiceConnectionRetryContext,
} from "./voice-control-context";

/**
 * The sidebar's Meeting tool. Every recording is kept with Another Me, so
 * its audio and transcript arrive in that chat when it finishes. Clicking it
 * opens the Recording window and starts recording when none is running.
 */
export function RecordingEntry({
  anotherMeRoomId,
  tenantId,
}: {
  anotherMeRoomId?: string;
  tenantId: string;
}) {
  const t = useT();
  const livekit = useOptionalVoiceControl();
  const voice = livekit;
  const voiceMode = useOptionalVoiceModeSession();
  const voiceInputBusy = voice?.composerMicrophoneActive && !voiceMode?.session;
  // Recording transcribes with Soniox; xAI alone does not offer it.
  const capabilities = use(VoiceCapabilitiesContext);
  const retryConnection = use(VoiceConnectionRetryContext);
  const connectionFailed = Boolean(retryConnection);
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const [keyDialogOpen, setKeyDialogOpen] = useState(false);
  // Each request starts one recording once the voice engine is here.
  const [startRequest, setStartRequest] = useState(0);
  const startedRequest = useRef(0);
  const { resolve, waitingForLocal } = useTranscriptionClick(tenantId, {
    onReady: () => setStartRequest((request) => request + 1),
    onKeyNeeded: () => setKeyDialogOpen(true),
  });
  const status = voice?.captureState?.status;
  const recording = status === "recording" || status === "starting";
  const saving = status === "finalizing";
  // Stop gave up with the recording still running; the window offers Retry.
  const stopFailed = Boolean(voice?.retryStop);
  // Without transcription the entry asks for a Soniox key, then starts once
  // voice runs. Right after Linger starts it can instead mean the Computer
  // has not reported its local speech yet, so the click first waits for it.
  // A Meeting already under way returns to its window instead: the engine
  // keeps recording when its Computer drops mid-meeting.
  const needsKey =
    capabilities?.voiceMedia === false && !recording && !saving && !stopFailed;
  // A healthy recording circles the button; trouble keeps the corner dot.
  const orbiting = recording && !connectionFailed && !stopFailed;
  const switchFromLive = Boolean(voiceMode?.session);
  const standby = voice?.listenerStatus === "standby";
  // Until voice connects, including while it reconnects, the icon spins.
  const connecting =
    waitingForLocal || (!voice && !connectionFailed && !needsKey);
  const label = t(
    recording
      ? roomListMessages.returnToRecording
      : saving && switchFromLive
        ? roomListMessages.startNewMeeting
        : saving
          ? roomListMessages.viewSaveProgress
          : connectionFailed
            ? roomListMessages.retryVoiceConnection
            : roomListMessages.meetings,
  );
  const hint =
    error ??
    (waitingForLocal
      ? t(voiceModeMessages.waitingForLocalSpeech)
      : connectionFailed
        ? t(roomListMessages.voiceUnavailable)
        : needsKey
          ? label
          : !voice || !anotherMeRoomId
            ? t(roomListMessages.meetingLoading)
            : voiceInputBusy
              ? t(roomListMessages.finishVoiceInput)
              : standby
                ? t(roomListMessages.recordingElsewhere)
                : stopFailed
                  ? t(roomListMessages.stopFailedHint)
                  : label);

  function start() {
    // A click waiting for local speech starts the recording itself once
    // speech is ready; a second click would start a second recording.
    if (waitingForLocal) return;
    if (retryConnection) {
      retryConnection();
      return;
    }
    if (needsKey) {
      setError(undefined);
      resolve();
      return;
    }
    if (!voice || !anotherMeRoomId || pending || voiceInputBusy) return;
    setPending(true);
    setError(undefined);
    // Keep the desktop window open request attached to the initiating click.
    const startRecording = async () => {
      const pip = import("../chat/voice-mode/voice-pip");
      // A new Meeting opens expanded in the desktop app's own window.
      const opened = pip.then(({ openVoicePip }) => openVoicePip("recording"));
      try {
        await voice.selectTargetRoom?.(anotherMeRoomId);
        await opened;
        openRecordingWindow({ autoStart: !saving || switchFromLive });
      } catch (cause) {
        await opened;
        const { closeVoicePip } = await pip;
        closeVoicePip("recording");
        throw cause;
      }
    };
    void (voiceMode ? voiceMode.startMeeting(startRecording) : startRecording())
      .catch((cause: unknown) => {
        setError(
          cause instanceof Error
            ? cause.message
            : t(roomListMessages.recordingFailed),
        );
      })
      .finally(() => setPending(false));
  }

  // The engine for a just-turned-on voice loads after its policy arrives; the
  // recording the Human asked for starts once it is here.
  const startRequested = useEffectEvent(() => start());
  const engineReady = Boolean(voice && anotherMeRoomId) && !needsKey;
  useEffect(() => {
    if (!engineReady || startRequest === startedRequest.current) return;
    startedRequest.current = startRequest;
    startRequested();
  }, [engineReady, startRequest]);

  if (capabilities?.voiceAvailable === false) return null;

  return (
    <>
      {/* eslint-disable-next-line jsx-a11y/role-supports-aria-props -- aria-description is a valid ARIA global attribute missing from the rule data. */}
      <button
        aria-description={hint === label ? undefined : hint}
        aria-label={label}
        className={`xs-nav-btn relative${orbiting ? " is-recording" : ""}`}
        disabled={
          !connectionFailed &&
          !needsKey &&
          (pending || !voice || !anotherMeRoomId || voiceInputBusy)
        }
        onClick={start}
        title={hint}
        type="button"
      >
        {(status === "finalizing" && !stopFailed && !switchFromLive) ||
        connecting ? (
          <Icon icon={Loading03Icon} className="animate-spin" size={16} />
        ) : (
          <Icon icon={AiTranscribeAudioIcon} size={16} />
        )}
        <span className="xs-nav-btn-label">
          {saving && switchFromLive
            ? t(roomListMessages.newMeeting)
            : t(roomListMessages.meetings)}
        </span>
        {!orbiting && (recording || connectionFailed || stopFailed) ? (
          <span
            aria-hidden="true"
            className={`absolute top-1 right-1 size-2 rounded-full ring-2 ring-app-sidebar ${recording || stopFailed ? "bg-app-danger" : "bg-app-warning"}`}
          />
        ) : null}
        {error ? (
          <span className="sr-only" role="alert">
            {error}
          </span>
        ) : null}
      </button>
      {keyDialogOpen ? (
        <LazyVoiceKeyDialog
          onClose={() => setKeyDialogOpen(false)}
          onReady={() => {
            setKeyDialogOpen(false);
            setStartRequest((request) => request + 1);
          }}
          policy={capabilities?.policy}
          providers={["soniox"]}
          tenantId={tenantId}
        />
      ) : null}
    </>
  );
}
