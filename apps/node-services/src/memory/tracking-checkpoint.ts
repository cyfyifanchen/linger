import { isNodeError, isRecord } from "@linger/service-kit";
import { sha256Hex } from "@linger/service-kit/node";
import { readJsonFile, writeAtomicJsonFile } from "./fs-utils.js";
import { memoryFilePath } from "./paths.js";
import { writeMemoryLog } from "./run-telemetry.js";
import { SESSION_PATH_PATTERN } from "./session-source.js";

interface TrackingSessionReceipt {
  schemaVersion: 1;
  path: string;
  contentSha256: string;
  evidenceVersion?: string;
  updatedAt: string;
}

/**
 * Records that a staged Session evidence file has already been reconciled into
 * Tracking Items at its exact content hash, so the midnight Daily run can skip
 * re-reading unchanged daytime meetings while still catching edited or failed ones.
 */
export async function recordSessionTrackingCompleted(
  memoryRoot: string,
  date: string,
  session: {
    memorySubjectKey: string;
    path: string;
    content: string;
    evidenceVersion?: string;
  },
): Promise<void> {
  const receiptPath = trackingReceiptPath(
    memoryRoot,
    session.memorySubjectKey,
    date,
    session.path,
  );
  if (!receiptPath) return;
  const receipt: TrackingSessionReceipt = {
    schemaVersion: 1,
    path: session.path,
    contentSha256: sha256Hex(session.content),
    evidenceVersion: session.evidenceVersion,
    updatedAt: new Date().toISOString(),
  };
  await writeAtomicJsonFile(receiptPath, receipt);
}

/**
 * Returns true when this exact Session file content was already reconciled into
 * Tracking Items during the day. Missing or unreadable receipts return false so
 * nightly Daily falls back to processing the file.
 */
export async function isSessionTrackingCompleted(
  memoryRoot: string,
  memorySubjectKey: string,
  date: string,
  session: { path: string; content: string; evidenceVersion?: string },
): Promise<boolean> {
  const receiptPath = trackingReceiptPath(
    memoryRoot,
    memorySubjectKey,
    date,
    session.path,
  );
  if (!receiptPath) return false;
  let value: unknown;
  try {
    value = await readJsonFile<unknown>(receiptPath);
  } catch (error) {
    // The receipt is an optional dedup cache: any local read failure (e.g.
    // EISDIR, EACCES, corrupt JSON) falls back to full nightly reconciliation
    // rather than blocking other sessions or nightly prune.
    if (!isNodeError(error, "ENOENT")) {
      writeMemoryLog(
        "memory.tracking_receipt_unreadable",
        {
          memory_subject_key: memorySubjectKey,
          date,
          path: session.path,
          receipt_path: receiptPath,
          error,
        },
        "ERROR",
      );
    }
    return false;
  }
  if (!isRecord(value)) return false;
  return (
    value.schemaVersion === 1 &&
    value.path === session.path &&
    (session.evidenceVersion && typeof value.evidenceVersion === "string"
      ? value.evidenceVersion === session.evidenceVersion
      : value.contentSha256 === sha256Hex(session.content))
  );
}

function trackingReceiptPath(
  memoryRoot: string,
  memorySubjectKey: string,
  date: string,
  logicalPath: string,
): string | undefined {
  const slash = logicalPath.indexOf("/");
  if (slash <= 0) return undefined;
  const relative = logicalPath.slice(slash + 1);
  const match = SESSION_PATH_PATTERN.exec(relative);
  if (!match || match[1] !== date) return undefined;
  const sessionTail = match[2]!;
  return memoryFilePath(
    memoryRoot,
    memorySubjectKey,
    "evidence",
    date,
    "sessions",
    ".tracking",
    `${sessionTail}.json`,
  );
}
