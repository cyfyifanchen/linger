import type { AnotherMeActor } from "./runtime-model-call.js";

/** The exact recording and Human a Session page belongs to. */
export interface MeetingSource {
  generator: AnotherMeActor;
  representedHumanActorId: string;
  date: string;
  roomId: string;
  sessionId: string;
  transcriptDocumentId: string;
  transcriptDocumentVersionId: string;
}

export type GenerateMeetingSummary = (
  input: MeetingSource & {
    representedHumanDisplayName: string;
    title: string;
    transcript: string;
    outputLanguage?: "en" | "zh-CN";
    previous?: string;
  },
) => Promise<string>;

export type ReadMeetingSummary = (
  source: MeetingSource,
  rawSha256: string,
) => Promise<string | undefined>;
