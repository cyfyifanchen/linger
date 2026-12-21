const generatedRecordingId =
  /^(?:recording\s+)?(?:capture|recording)_[A-Za-z0-9_-]+$/iu;

/** Legacy Session titles may contain just the capture identifier. */
export function isRecordingIdTitle(title: string, sessionId: unknown): boolean {
  const text = title.trim();
  return text === sessionId || generatedRecordingId.test(text);
}
