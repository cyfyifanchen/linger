// An editor keeps its unsaved Document edits in one IndexedDB database per
// actor and Document; a reopened session saves them under its new connection
// token. A copy is deleted when access to the Document is lost and at logout.
// Sessions open on a Document close before its copies are deleted: in this tab
// through the registry below, in other tabs when the deletion reaches their
// database. This module also exposes per-document durability generations from
// real collaboration sessions so callers (such as mail-canvas Send) can bind
// downstream refreshes to an exact saved version without duplicating session
// state. This module stays free of editor and mail dependencies.

export interface DocumentPersistenceSnapshot {
  /** Whether a writable session closed with unpersisted local edits. */
  readonly closedWithUnsavedChanges: boolean;
  /** Latest generation marked dirty by an unsaved edit or early close. */
  readonly dirtyGeneration: number;
  /** Monotonic epoch bumped when local copies are deleted for this document. */
  readonly epoch: number;
  /** Whether an open writable session currently has unsaved local edits. */
  readonly hasOpenUnsavedChanges: boolean;
  /** Latest generation confirmed durably saved after an edit or sequence advance. */
  readonly savedGeneration: number;
}

interface OpenDocumentSession {
  actorId: string;
  /** Closes the session; its owner reopens it from TeamHub. */
  close(): Promise<void>;
  documentId: string;
  hasUnsavedChanges(): boolean;
  readOnly?: boolean;
}

interface DocumentPersistenceRecord {
  closedWithUnsavedChanges: boolean;
  dirtyGeneration: number;
  epoch: number;
  lastDurableSequence: number | undefined;
  revision: number;
  savedGeneration: number;
  snapshot: DocumentPersistenceSnapshot;
}

const CLEAN_SNAPSHOT: DocumentPersistenceSnapshot = Object.freeze({
  closedWithUnsavedChanges: false,
  dirtyGeneration: 0,
  epoch: 0,
  hasOpenUnsavedChanges: false,
  savedGeneration: 0,
});

const openSessions = new Set<OpenDocumentSession>();
const persistenceRecords = new Map<string, DocumentPersistenceRecord>();
const persistenceListeners = new Map<string, Set<() => void>>();

function hasOpenUnsavedForDocument(documentId: string): boolean {
  for (const session of openSessions) {
    if (session.documentId !== documentId || session.readOnly) continue;
    if (session.hasUnsavedChanges()) return true;
  }
  return false;
}

function getOrCreateRecord(documentId: string): DocumentPersistenceRecord {
  let record = persistenceRecords.get(documentId);
  if (!record) {
    record = {
      closedWithUnsavedChanges: false,
      dirtyGeneration: 0,
      epoch: 0,
      lastDurableSequence: undefined,
      revision: 0,
      savedGeneration: 0,
      snapshot: CLEAN_SNAPSHOT,
    };
    persistenceRecords.set(documentId, record);
  }
  return record;
}

function syncRecordSnapshot(
  documentId: string,
  record: DocumentPersistenceRecord,
): boolean {
  const hasOpenUnsavedChanges = hasOpenUnsavedForDocument(documentId);
  const prev = record.snapshot;
  if (
    prev.closedWithUnsavedChanges === record.closedWithUnsavedChanges &&
    prev.dirtyGeneration === record.dirtyGeneration &&
    prev.epoch === record.epoch &&
    prev.hasOpenUnsavedChanges === hasOpenUnsavedChanges &&
    prev.savedGeneration === record.savedGeneration
  ) {
    return false;
  }
  record.snapshot = Object.freeze({
    closedWithUnsavedChanges: record.closedWithUnsavedChanges,
    dirtyGeneration: record.dirtyGeneration,
    epoch: record.epoch,
    hasOpenUnsavedChanges,
    savedGeneration: record.savedGeneration,
  });
  return true;
}

function notifyDocumentPersistence(documentId: string) {
  const listeners = persistenceListeners.get(documentId);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

function resetDocumentPersistence(documentId: string) {
  const record = persistenceRecords.get(documentId);
  if (!record) return;
  record.epoch += 1;
  record.revision = 0;
  record.dirtyGeneration = 0;
  record.savedGeneration = 0;
  record.lastDurableSequence = undefined;
  record.closedWithUnsavedChanges = false;
  if (syncRecordSnapshot(documentId, record)) {
    notifyDocumentPersistence(documentId);
  }
}

export function roomDocumentLocalCopyName(input: {
  actorId: string;
  documentId: string;
  schemaVersion: number;
  stateHashVersion: number;
}): string {
  return [
    "room-document",
    encodeURIComponent(input.actorId),
    encodeURIComponent(input.documentId),
    `schema-${input.schemaVersion}`,
    `hash-${input.stateHashVersion}`,
  ].join(":");
}

/**
 * Registers an open session; the returned function unregisters it. Passing
 * `closedWithUnsavedChanges: true` keeps the document marked unpersisted even
 * after the editor unmounts, until a later session saves durably or local
 * copies are deleted.
 */
export function registerOpenDocumentSession(
  session: OpenDocumentSession,
): (options?: {
  closedWithUnsavedChanges?: boolean;
  deletedLocalCopies?: boolean;
}) => void {
  openSessions.add(session);
  const existing = persistenceRecords.get(session.documentId);
  if (existing && syncRecordSnapshot(session.documentId, existing)) {
    notifyDocumentPersistence(session.documentId);
  } else if (!session.readOnly && session.hasUnsavedChanges()) {
    const record = getOrCreateRecord(session.documentId);
    record.dirtyGeneration = ++record.revision;
    if (syncRecordSnapshot(session.documentId, record)) {
      notifyDocumentPersistence(session.documentId);
    }
  }
  return (options) => {
    openSessions.delete(session);
    if (options?.deletedLocalCopies) {
      resetDocumentPersistence(session.documentId);
      return;
    }
    if (options?.closedWithUnsavedChanges) {
      const record = getOrCreateRecord(session.documentId);
      record.closedWithUnsavedChanges = true;
      record.dirtyGeneration = ++record.revision;
      if (syncRecordSnapshot(session.documentId, record)) {
        notifyDocumentPersistence(session.documentId);
      }
      return;
    }
    const record = persistenceRecords.get(session.documentId);
    if (record && syncRecordSnapshot(session.documentId, record)) {
      notifyDocumentPersistence(session.documentId);
    }
  };
}

/**
 * Updates the collaboration layer when an open writable session transitions
 * between unsaved edits and durable saves. Opening a document offline without
 * local edits does not mark it dirty.
 */
export function reportOpenDocumentSaveState(
  documentId: string,
  input: {
    durableSequence?: number;
    hasUnsavedChanges: boolean;
    saved: boolean;
  },
): void {
  if (input.hasUnsavedChanges) {
    const record = getOrCreateRecord(documentId);
    record.dirtyGeneration = ++record.revision;
    if (syncRecordSnapshot(documentId, record)) {
      notifyDocumentPersistence(documentId);
    }
    return;
  }
  if (input.saved) {
    const existing = persistenceRecords.get(documentId);
    if (!existing) {
      if (input.durableSequence === undefined) return;
      const record = getOrCreateRecord(documentId);
      record.lastDurableSequence = input.durableSequence;
      syncRecordSnapshot(documentId, record);
      return;
    }
    const sequenceAdvanced =
      input.durableSequence !== undefined &&
      existing.lastDurableSequence !== undefined &&
      input.durableSequence !== existing.lastDurableSequence;
    if (input.durableSequence !== undefined) {
      existing.lastDurableSequence = input.durableSequence;
    }
    if (
      existing.closedWithUnsavedChanges ||
      existing.dirtyGeneration > existing.savedGeneration ||
      sequenceAdvanced
    ) {
      existing.closedWithUnsavedChanges = false;
      existing.savedGeneration = ++existing.revision;
    }
    if (syncRecordSnapshot(documentId, existing)) {
      notifyDocumentPersistence(documentId);
    }
    return;
  }
  const existing = persistenceRecords.get(documentId);
  if (existing && syncRecordSnapshot(documentId, existing)) {
    notifyDocumentPersistence(documentId);
  }
}

/** Returns the current durability snapshot for one document in this tab. */
export function getDocumentPersistenceSnapshot(
  documentId: string,
): DocumentPersistenceSnapshot {
  const record = persistenceRecords.get(documentId);
  if (!record) return CLEAN_SNAPSHOT;
  syncRecordSnapshot(documentId, record);
  return record.snapshot;
}

/** Subscribes to durability state changes for one document. */
export function subscribeDocumentPersistence(
  documentId: string,
  listener: () => void,
): () => void {
  let listeners = persistenceListeners.get(documentId);
  if (!listeners) {
    listeners = new Set();
    persistenceListeners.set(documentId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = persistenceListeners.get(documentId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) persistenceListeners.delete(documentId);
  };
}

/** Whether a session in this tab has edits the Document Runtime has not saved. */
export function hasUnsavedRoomDocumentChanges(): boolean {
  return [...openSessions].some((session) => session.hasUnsavedChanges());
}

/** Deletes the actors' Document copies: every copy, or one Document's. */
export async function deleteRoomDocumentLocalCopies(input: {
  actorIds: readonly string[];
  documentId?: string;
}): Promise<void> {
  const selected = (copy: { actorId: string; documentId: string }) =>
    input.actorIds.includes(copy.actorId) &&
    (input.documentId === undefined || copy.documentId === input.documentId);
  await Promise.all(
    [...openSessions].filter(selected).map((session) => session.close()),
  );
  if (input.documentId !== undefined) {
    resetDocumentPersistence(input.documentId);
  } else {
    for (const id of [...persistenceRecords.keys()]) {
      resetDocumentPersistence(id);
    }
  }
  if (typeof indexedDB === "undefined") return;
  const databases = await indexedDB.databases();
  await Promise.all(
    databases.flatMap(({ name }) => {
      const copy = name === undefined ? undefined : parseLocalCopyName(name);
      return copy !== undefined && selected(copy)
        ? [deleteDatabase(name!)]
        : [];
    }),
  );
}

function parseLocalCopyName(name: string) {
  const [prefix, actor, document] = name.split(":");
  if (
    prefix !== "room-document" ||
    actor === undefined ||
    document === undefined
  )
    return undefined;
  try {
    return {
      actorId: decodeURIComponent(actor),
      documentId: decodeURIComponent(document),
    };
  } catch {
    return undefined;
  }
}

// Sessions in other tabs close their copy on versionchange, so a deletion
// completes instead of waiting on them.
function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB deletion failed"));
  });
}
