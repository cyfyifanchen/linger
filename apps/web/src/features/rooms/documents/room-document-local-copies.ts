// An editor keeps its unsaved Document edits in one IndexedDB database per
// actor and Document; a reopened session saves them under its new connection
// token. A copy is deleted when access to the Document is lost and at logout.
// Sessions open on a Document close before its copies are deleted: in this tab
// through the registry below, in other tabs when the deletion reaches their
// database. This module also exposes per-document durability generations from
// real collaboration sessions so callers (such as mail-canvas Send) can bind
// downstream refreshes to an exact saved version without duplicating session
// state. This module stays free of editor and mail dependencies.

export const ROOM_DOCUMENT_UNSAVED_LOCAL_CHANGES_KEY =
  "linger:unsaved_local_changes";

export interface DocumentPersistenceSnapshot {
  /** Canonical sorted actorIds key last checked by the IndexedDB probe. */
  readonly checkedActorKey: string | undefined;
  /** Whether a writable session closed with unpersisted local edits. */
  readonly closedWithUnsavedChanges: boolean;
  /** Latest generation marked dirty by an unsaved edit or early close. */
  readonly dirtyGeneration: number;
  /** Monotonic epoch bumped when local copies are deleted for this document. */
  readonly epoch: number;
  /** Whether an open writable session currently has unsaved local edits. */
  readonly hasOpenUnsavedChanges: boolean;
  /** Whether IndexedDB local copies for this document have been checked in this epoch. */
  readonly persistedCopyChecked: boolean;
  /** Latest generation confirmed durably saved after an edit or sequence advance. */
  readonly savedGeneration: number;
  /** Actor ID of the writable session that hydrated this document in this epoch. */
  readonly sessionActorId: string | undefined;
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
  checkedActorKey: string | undefined;
  closedWithUnsavedChanges: boolean;
  dirtyGeneration: number;
  epoch: number;
  inFlightProbe: Promise<boolean> | undefined;
  inFlightProbeKey: string | undefined;
  lastDurableSequence: number | undefined;
  persistedCopyChecked: boolean;
  revision: number;
  savedGeneration: number;
  sessionActorId: string | undefined;
  snapshot: DocumentPersistenceSnapshot;
}

const CLEAN_CHECKED_SNAPSHOT: DocumentPersistenceSnapshot = Object.freeze({
  checkedActorKey: undefined,
  closedWithUnsavedChanges: false,
  dirtyGeneration: 0,
  epoch: 0,
  hasOpenUnsavedChanges: false,
  persistedCopyChecked: true,
  savedGeneration: 0,
  sessionActorId: undefined,
});

const CLEAN_UNCHECKED_SNAPSHOT: DocumentPersistenceSnapshot = Object.freeze({
  checkedActorKey: undefined,
  closedWithUnsavedChanges: false,
  dirtyGeneration: 0,
  epoch: 0,
  hasOpenUnsavedChanges: false,
  persistedCopyChecked: false,
  savedGeneration: 0,
  sessionActorId: undefined,
});

function hasIndexedDbSupport(): boolean {
  return typeof indexedDB !== "undefined";
}

function canonicalActorKey(actorIds: readonly string[]): string {
  return [...new Set(actorIds)].sort().join(",");
}

/**
 * Whether the snapshot's IndexedDB check covers the given signed-in actor IDs.
 * After an in-tab account switch (e.g. session expiry), an older account's
 * check result never counts for the new account while re-probing.
 */
export function isPersistedCopyCheckedForActors(
  snapshot: DocumentPersistenceSnapshot,
  actorIds?: readonly string[],
): boolean {
  if (!snapshot.persistedCopyChecked) return false;
  if (!hasIndexedDbSupport() || actorIds === undefined) return true;
  const actorKey = canonicalActorKey(actorIds);
  if (actorKey === "") return false;
  if (snapshot.checkedActorKey === actorKey) return true;
  return (
    snapshot.sessionActorId !== undefined &&
    actorIds.includes(snapshot.sessionActorId)
  );
}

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
    const initialSnapshot = hasIndexedDbSupport()
      ? CLEAN_UNCHECKED_SNAPSHOT
      : CLEAN_CHECKED_SNAPSHOT;
    record = {
      checkedActorKey: undefined,
      closedWithUnsavedChanges: false,
      dirtyGeneration: 0,
      epoch: 0,
      inFlightProbe: undefined,
      inFlightProbeKey: undefined,
      lastDurableSequence: undefined,
      persistedCopyChecked: false,
      revision: 0,
      savedGeneration: 0,
      sessionActorId: undefined,
      snapshot: initialSnapshot,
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
  const persistedCopyChecked =
    record.persistedCopyChecked || !hasIndexedDbSupport();
  const prev = record.snapshot;
  if (
    prev.checkedActorKey === record.checkedActorKey &&
    prev.closedWithUnsavedChanges === record.closedWithUnsavedChanges &&
    prev.dirtyGeneration === record.dirtyGeneration &&
    prev.epoch === record.epoch &&
    prev.hasOpenUnsavedChanges === hasOpenUnsavedChanges &&
    prev.persistedCopyChecked === persistedCopyChecked &&
    prev.savedGeneration === record.savedGeneration &&
    prev.sessionActorId === record.sessionActorId
  ) {
    return false;
  }
  record.snapshot = Object.freeze({
    checkedActorKey: record.checkedActorKey,
    closedWithUnsavedChanges: record.closedWithUnsavedChanges,
    dirtyGeneration: record.dirtyGeneration,
    epoch: record.epoch,
    hasOpenUnsavedChanges,
    persistedCopyChecked,
    savedGeneration: record.savedGeneration,
    sessionActorId: record.sessionActorId,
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
  record.checkedActorKey = undefined;
  record.sessionActorId = undefined;
  record.inFlightProbeKey = undefined;
  record.inFlightProbe = undefined;
  record.persistedCopyChecked = false;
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
  if (!session.readOnly) {
    // A writable session hydrates from IndexedDB before registering, so it
    // supersedes any cold-start IndexedDB probe for this epoch.
    const record = getOrCreateRecord(session.documentId);
    const belongsToDifferentAccount =
      (record.checkedActorKey !== undefined &&
        !record.checkedActorKey.split(",").includes(session.actorId)) ||
      (record.sessionActorId !== undefined &&
        record.sessionActorId !== session.actorId);
    if (belongsToDifferentAccount) {
      record.epoch += 1;
      record.revision = 0;
      record.dirtyGeneration = 0;
      record.savedGeneration = 0;
      record.lastDurableSequence = undefined;
      record.closedWithUnsavedChanges = false;
      record.inFlightProbeKey = undefined;
      record.inFlightProbe = undefined;
    }
    record.persistedCopyChecked = true;
    record.checkedActorKey = undefined;
    record.sessionActorId = session.actorId;
    if (session.hasUnsavedChanges()) {
      record.dirtyGeneration = ++record.revision;
    }
    if (syncRecordSnapshot(session.documentId, record)) {
      notifyDocumentPersistence(session.documentId);
    }
  } else {
    const existing = persistenceRecords.get(session.documentId);
    if (existing && syncRecordSnapshot(session.documentId, existing)) {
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
  if (!record) {
    return hasIndexedDbSupport()
      ? CLEAN_UNCHECKED_SNAPSHOT
      : CLEAN_CHECKED_SNAPSHOT;
  }
  syncRecordSnapshot(documentId, record);
  return record.snapshot;
}

/**
 * Checks whether IndexedDB holds an unsaved-local-changes marker written by an
 * earlier session for this document (without opening the collaborative editor
 * or creating new IndexedDB databases). Callers keep Send disabled until this
 * check finishes for the current epoch.
 */
export async function probePersistedDocumentUnsavedChanges(input: {
  actorIds: readonly string[];
  documentId: string;
}): Promise<boolean> {
  const { actorIds, documentId } = input;
  if (!hasIndexedDbSupport()) {
    const record = persistenceRecords.get(documentId);
    if (record && !record.persistedCopyChecked) {
      record.persistedCopyChecked = true;
      if (syncRecordSnapshot(documentId, record)) {
        notifyDocumentPersistence(documentId);
      }
    }
    return false;
  }
  const actorKey = canonicalActorKey(actorIds);
  if (actorKey === "") {
    return false;
  }
  const record = getOrCreateRecord(documentId);
  syncRecordSnapshot(documentId, record);
  if (isPersistedCopyCheckedForActors(record.snapshot, actorIds)) {
    return record.closedWithUnsavedChanges;
  }
  // Switching accounts without a full logout/reload must clear the previous
  // account's cached result immediately before awaiting IndexedDB so Send
  // cannot reuse the prior account's status during verification.
  const hadDifferentAccountResult =
    (record.checkedActorKey !== undefined &&
      record.checkedActorKey !== actorKey) ||
    (record.sessionActorId !== undefined &&
      !actorIds.includes(record.sessionActorId));
  if (hadDifferentAccountResult) {
    record.epoch += 1;
    record.revision = 0;
    record.dirtyGeneration = 0;
    record.savedGeneration = 0;
    record.lastDurableSequence = undefined;
    record.closedWithUnsavedChanges = false;
    record.checkedActorKey = undefined;
    record.sessionActorId = undefined;
    record.inFlightProbeKey = undefined;
    record.inFlightProbe = undefined;
    record.persistedCopyChecked = false;
    if (syncRecordSnapshot(documentId, record)) {
      notifyDocumentPersistence(documentId);
    }
  }
  const probeKey = `${record.epoch}:${actorKey}`;
  if (record.inFlightProbeKey === probeKey && record.inFlightProbe) {
    return record.inFlightProbe;
  }
  const startEpoch = record.epoch;
  const startSavedGeneration = record.savedGeneration;
  const startDirtyGeneration = record.dirtyGeneration;
  record.inFlightProbeKey = probeKey;
  const probePromise = (async () => {
    const databases = await indexedDB.databases();
    const matchingNames = databases.flatMap(({ name }) => {
      if (name === undefined) return [];
      const copy = parseLocalCopyName(name);
      if (
        copy === undefined ||
        copy.documentId !== documentId ||
        !actorIds.includes(copy.actorId)
      ) {
        return [];
      }
      return [name];
    });
    let hasUnsaved = false;
    for (const dbName of matchingNames) {
      if (await readUnsavedMarkerFromDatabase(dbName)) {
        hasUnsaved = true;
        break;
      }
    }
    const latest = persistenceRecords.get(documentId);
    if (!latest || latest.epoch !== startEpoch) {
      return hasUnsaved;
    }
    if (latest.inFlightProbeKey === probeKey) {
      latest.inFlightProbeKey = undefined;
      latest.inFlightProbe = undefined;
    }
    if (
      latest.savedGeneration > startSavedGeneration ||
      latest.dirtyGeneration > startDirtyGeneration ||
      (latest.persistedCopyChecked && latest.sessionActorId !== undefined)
    ) {
      return latest.closedWithUnsavedChanges;
    }
    latest.persistedCopyChecked = true;
    latest.checkedActorKey = actorKey;
    latest.sessionActorId = undefined;
    if (hasUnsaved) {
      latest.closedWithUnsavedChanges = true;
      latest.dirtyGeneration = ++latest.revision;
    }
    if (syncRecordSnapshot(documentId, latest)) {
      notifyDocumentPersistence(documentId);
    }
    return hasUnsaved;
  })().catch((error: unknown) => {
    const latest = persistenceRecords.get(documentId);
    if (latest && latest.inFlightProbeKey === probeKey) {
      latest.inFlightProbeKey = undefined;
      latest.inFlightProbe = undefined;
    }
    throw error;
  });
  record.inFlightProbe = probePromise;
  return probePromise;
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

function readUnsavedMarkerFromDatabase(name: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    let createdFresh = false;
    request.onupgradeneeded = () => {
      // Do not create an empty database if another tab deleted it between
      // indexedDB.databases() and open().
      createdFresh = true;
      request.transaction?.abort();
    };
    request.onerror = () => {
      if (createdFresh) {
        resolve(false);
        return;
      }
      reject(request.error ?? new Error("Failed to open local document copy"));
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      if (!db.objectStoreNames.contains("custom")) {
        db.close();
        resolve(false);
        return;
      }
      let settled = false;
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        db.close();
        callback();
      };
      try {
        const transaction = db.transaction(["custom"], "readonly");
        const store = transaction.objectStore("custom");
        const getRequest = store.get(ROOM_DOCUMENT_UNSAVED_LOCAL_CHANGES_KEY);
        getRequest.onsuccess = () =>
          finish(() => resolve(getRequest.result === "1"));
        getRequest.onerror = () =>
          finish(() =>
            reject(
              getRequest.error ??
                new Error("Failed to read local document unsaved marker"),
            ),
          );
        transaction.onabort = () =>
          finish(() =>
            reject(
              transaction.error ??
                new Error("Local document unsaved marker read aborted"),
            ),
          );
      } catch (error) {
        finish(() => reject(error));
      }
    };
  });
}
