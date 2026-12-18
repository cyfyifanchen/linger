import { defineMessages } from "@/i18n/messages";

/** Messages for the one-time post-update anonymous setup telemetry opt-in modal. */
export const setupTelemetryMessages = defineMessages("setupTelemetry", {
  title: "Help make Linger faster on your device",
  body: "We want Linger to run smoothly on every machine. If you're okay with it, we'll anonymously send your OS, RAM, and app version—just this once, and we won't ask again.",
  privacyNote:
    "<strong>Never sent:</strong> chats, audio, transcripts, files, or any personal info.",
  dismiss: "No thanks",
  share: "Share once",
  sharedToast: "Thanks — anonymous setup shared",
});
