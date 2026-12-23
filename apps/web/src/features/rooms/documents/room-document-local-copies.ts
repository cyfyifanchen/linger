// An editor keeps its unsaved Document edits in one IndexedDB database per
// actor and Document; a reopened session saves them under its new connection
// token. A copy is deleted when access to the Document is lost and at logout.
// Sessions open on a Document close before its copies are deleted: in this tab
// through the registry below, in other tabs when the deletion reaches their
// database. This module also exposes per-document durability generations from
// real collaboration sessions so callers (such as mail-canvas Send) can bind
// downstream refreshes to an exact saved version without duplicating session
// state. This module stays free of editor and mail dependencies.

export const ROOM_DOCUMENT_LOCAL_ACK_KEY = "linger:local_ack";

export interface DocumentPersistenceSnapshot {
  /** The actors covered by the current IndexedDB check. */
  readonly checkedActors: ReadonlySet<string> | undefined;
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
  readonly checkFailed: boolean;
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
  copyName?: string;
  captureEdits?(previous?: Uint8Array): Uint8Array;
  restoreEdits?(update: Uint8Array): void;
  readOnly?: boolean;
}

interface DocumentPersistenceRecord {
  snapshot: DocumentPersistenceSnapshot;
  probe?: Promise<boolean>;
  lastDurableSequence?: number;
  // A clean disk read cannot acknowledge an edit that failed to reach disk.
  recovery?: {
    copyName?: string;
    editor?: OpenDocumentSession;
    update?: Uint8Array;
  };
}

const initialSnapshot: DocumentPersistenceSnapshot = {
  checkedActors: undefined,
  closedWithUnsavedChanges: false,
  dirtyGeneration: 0,
  epoch: 0,
  hasOpenUnsavedChanges: false,
  persistedCopyChecked: false,
  checkFailed: false,
  savedGeneration: 0,
  sessionActorId: undefined,
};

function hasIndexedDbSupport(): boolean {
  return typeof indexedDB !== "undefined";
}

function matchesActors(actors: ReadonlySet<string>, ids: readonly string[]) {
  return actors.size === ids.length && ids.every((id) => actors.has(id));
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
  if (snapshot.checkedActors)
    return matchesActors(snapshot.checkedActors, actorIds);
  // A hydrated session belongs to one of the account's workspace actors.
  return (
    snapshot.sessionActorId !== undefined &&
    actorIds.includes(snapshot.sessionActorId)
  );
}

const openSessions = new Set<OpenDocumentSession>();
const persistenceRecords = new Map<string, DocumentPersistenceRecord>();
const persistenceListeners = new Map<string, Set<() => void>>();

function recordFor(documentId: string): DocumentPersistenceRecord {
  let record = persistenceRecords.get(documentId);
  if (!record) {
    record = {
      snapshot: {
        ...initialSnapshot,
        persistedCopyChecked: !hasIndexedDbSupport(),
      },
    };
    persistenceRecords.set(documentId, record);
  }
  return record;
}

function publish(
  documentId: string,
  patch: Partial<DocumentPersistenceSnapshot> = {},
) {
  const record = recordFor(documentId);
  const previous = record.snapshot;
  const next = { ...previous, ...patch };
  next.hasOpenUnsavedChanges = [...openSessions].some(
    (session) =>
      session.documentId === documentId &&
      !session.readOnly &&
      (!next.sessionActorId || session.actorId === next.sessionActorId) &&
      (!next.checkedActors || next.checkedActors.has(session.actorId)) &&
      session.hasUnsavedChanges(),
  );
  if (
    (Object.keys(next) as (keyof DocumentPersistenceSnapshot)[]).every(
      (key) => next[key] === previous[key],
    )
  )
    return;
  record.snapshot = next;
  for (const listener of persistenceListeners.get(documentId) ?? []) listener();
}

// Replacing the record also invalidates outstanding probes for the old scope.
function resetDocumentPersistence(documentId: string) {
  const previous = recordFor(documentId).snapshot;
  persistenceRecords.delete(documentId);
  publish(documentId, { epoch: previous.epoch + 1 });
}

// Closed editors no longer receive IndexedDB versionchange. Only a successful
// deletion retires the matching in-memory copy in the other tabs.
let deletions: BroadcastChannel | undefined;
function copyDeletions() {
  if (deletions || typeof BroadcastChannel === "undefined") return deletions;
  try {
    deletions = new BroadcastChannel("linger:room-document-deleted");
  } catch {
    // A restricted browser must still capture unsaved edits and allow logout.
    return undefined;
  }
  deletions.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (typeof data !== "string") return;
    const copy = parseLocalCopyName(data);
    if (
      copy &&
      persistenceRecords.get(copy.documentId)?.recovery?.copyName === data
    )
      resetDocumentPersistence(copy.documentId);
  };
  return deletions;
}

function nextGeneration(snapshot: DocumentPersistenceSnapshot) {
  return Math.max(snapshot.dirtyGeneration, snapshot.savedGeneration) + 1;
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

/** Bind save reports and close to the same editor that owns the changes. */
export function registerOpenDocumentSession(session: OpenDocumentSession) {
  const { documentId, actorId } = session;
  openSessions.add(session);
  if (!session.readOnly) {
    const { checkedActors, sessionActorId } = recordFor(documentId).snapshot;
    if (
      (checkedActors && !checkedActors.has(actorId)) ||
      (sessionActorId && sessionActorId !== actorId)
    )
      resetDocumentPersistence(documentId);
    const record = recordFor(documentId);
    record.probe = undefined;
    // Only an editor opened after an unsaved close can attest to those edits.
    if (record.snapshot.closedWithUnsavedChanges) {
      const recovery = (record.recovery ??= { copyName: session.copyName });
      if (recovery.copyName === session.copyName) {
        if (recovery.update) session.restoreEdits?.(recovery.update);
        recovery.editor = session;
      }
    }
    publish(documentId, {
      sessionActorId: actorId,
      checkedActors: undefined,
      persistedCopyChecked: true,
      checkFailed: false,
      ...(session.hasUnsavedChanges()
        ? { dirtyGeneration: nextGeneration(record.snapshot) }
        : {}),
    });
  }
  function unregister({ deleting = false } = {}) {
    if (!openSessions.delete(session)) return;
    const record = persistenceRecords.get(documentId);
    if (
      !record ||
      session.readOnly ||
      record.snapshot.sessionActorId !== actorId
    )
      return;
    if (deleting) {
      resetDocumentPersistence(documentId);
      return;
    }
    if (record.recovery?.editor === session) record.recovery.editor = undefined;
    if (session.hasUnsavedChanges()) {
      if (session.copyName) copyDeletions();
      const previous = record.recovery;
      record.recovery = {
        copyName: session.copyName,
        update: session.captureEdits?.(
          previous?.copyName === session.copyName
            ? previous?.update
            : undefined,
        ),
      };
      publish(documentId, {
        closedWithUnsavedChanges: true,
        dirtyGeneration: nextGeneration(record.snapshot),
      });
    } else {
      publish(documentId);
    }
  }
  function reportSaveState(input: {
    durableSequence?: number;
    saved: boolean;
  }) {
    const record = persistenceRecords.get(documentId);
    if (
      !record ||
      session.readOnly ||
      !openSessions.has(session) ||
      record.snapshot.sessionActorId !== actorId
    )
      return;
    const previous = record.snapshot;
    if (session.hasUnsavedChanges()) {
      publish(documentId, { dirtyGeneration: nextGeneration(previous) });
      return;
    }
    if (
      !input.saved ||
      (previous.closedWithUnsavedChanges && session !== record.recovery?.editor)
    ) {
      publish(documentId);
      return;
    }
    const advanced =
      input.durableSequence !== undefined &&
      record.lastDurableSequence !== undefined &&
      input.durableSequence > record.lastDurableSequence;
    if (input.durableSequence !== undefined) {
      record.lastDurableSequence = Math.max(
        record.lastDurableSequence ?? 0,
        input.durableSequence,
      );
    }
    if (
      previous.closedWithUnsavedChanges ||
      previous.dirtyGeneration > previous.savedGeneration ||
      advanced
    ) {
      record.recovery = undefined;
      publish(documentId, {
        closedWithUnsavedChanges: false,
        savedGeneration: nextGeneration(previous),
      });
    } else publish(documentId);
  }

  return { reportSaveState, unregister };
}

export function getDocumentPersistenceSnapshot(
  documentId: string,
): DocumentPersistenceSnapshot {
  return recordFor(documentId).snapshot;
}

async function hasUnconfirmedCopies(
  actors: ReadonlySet<string>,
  documentId?: string,
) {
  if (!hasIndexedDbSupport()) return false;
  for (const { name } of await indexedDB.databases()) {
    if (!name) continue;
    const copy = parseLocalCopyName(name);
    if (
      !copy ||
      (documentId !== undefined && copy.documentId !== documentId) ||
      !actors.has(copy.actorId)
    )
      continue;
    const record = persistenceRecords.get(copy.documentId);
    const recovery = record?.recovery;
    const update = recovery?.copyName === name ? recovery.update : undefined;
    if (await readUnconfirmedCopy(name, update)) return true;
    // A peer can finish saving the exact edit we closed. Never retire a
    // different edit captured while this read was in flight.
    if (update && record && record.recovery === recovery && !recovery?.editor) {
      record.recovery = undefined;
    }
  }
  return false;
}

/** Deduplicate initial reads. Focus and Send must also see edits made in other tabs. */
export async function probePersistedDocumentUnsavedChanges(input: {
  actorIds: readonly string[];
  documentId: string;
  fresh?: boolean;
}): Promise<boolean> {
  const { actorIds, documentId, fresh } = input;
  if (!hasIndexedDbSupport()) return false;
  if (!actorIds.length) return true;
  const { checkedActors, sessionActorId } = recordFor(documentId).snapshot;
  // Workspace membership changes invalidate the scan, not the editor's copy.
  const scopeChanged =
    checkedActors !== undefined && !matchesActors(checkedActors, actorIds);
  if (sessionActorId ? !actorIds.includes(sessionActorId) : scopeChanged)
    resetDocumentPersistence(documentId);
  const record = recordFor(documentId);
  const before = record.snapshot;
  if (!fresh && !scopeChanged) {
    if (record.probe) return record.probe;
    if (isPersistedCopyCheckedForActors(before, actorIds))
      return before.closedWithUnsavedChanges;
  }
  const actors =
    scopeChanged || !before.checkedActors
      ? new Set(actorIds)
      : before.checkedActors;
  const probe = hasUnconfirmedCopies(actors, documentId);
  record.probe = probe;
  publish(documentId, {
    checkedActors: actors,
    checkFailed: false,
    persistedCopyChecked: !scopeChanged && before.persistedCopyChecked,
  });
  try {
    const dirty = (await probe) || record.recovery !== undefined;
    if (record !== persistenceRecords.get(documentId) || record.probe !== probe)
      return true;
    const current = record.snapshot;
    if (
      current.hasOpenUnsavedChanges ||
      current.dirtyGeneration !== before.dirtyGeneration ||
      current.savedGeneration !== before.savedGeneration
    ) {
      // The scan covered this account, but the live editor owns newer changes.
      publish(documentId, { persistedCopyChecked: true });
      return true;
    }
    publish(documentId, {
      persistedCopyChecked: true,
      closedWithUnsavedChanges: dirty,
      ...(dirty && !current.closedWithUnsavedChanges
        ? { dirtyGeneration: nextGeneration(current) }
        : {}),
      ...(!dirty && current.closedWithUnsavedChanges
        ? { savedGeneration: nextGeneration(current) }
        : {}),
    });
    return dirty;
  } catch (error) {
    if (
      record === persistenceRecords.get(documentId) &&
      record.probe === probe
    ) {
      publish(documentId, { checkFailed: true, persistedCopyChecked: false });
    }
    throw error;
  } finally {
    if (record.probe === probe) record.probe = undefined;
  }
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
export function hasUnsavedRoomDocumentChanges(
  actors?: ReadonlySet<string>,
): boolean {
  return [...openSessions].some(
    (session) =>
      (!actors || actors.has(session.actorId)) && session.hasUnsavedChanges(),
  );
}

/** Include closed and cold-start copies belonging to the account being signed out. */
export async function hasUnsavedAccountDocuments(actorIds: readonly string[]) {
  const actors = new Set(actorIds);
  // An editor may change or close while we read the persisted copies.
  if (await hasUnconfirmedCopies(actors)) return true;
  if (hasUnsavedRoomDocumentChanges(actors)) return true;
  for (const { snapshot, recovery } of persistenceRecords.values()) {
    if (
      recovery &&
      snapshot.sessionActorId &&
      actors.has(snapshot.sessionActorId)
    )
      return true;
  }
  return false;
}

/** Deletes the actors' Document copies: every copy, or one Document's. */
export async function deleteRoomDocumentLocalCopies(input: {
  actorIds: readonly string[];
  documentId?: string;
}): Promise<void> {
  const actors = new Set(input.actorIds);
  const selected = (copy: { actorId: string; documentId: string }) =>
    actors.has(copy.actorId) &&
    (input.documentId === undefined || copy.documentId === input.documentId);
  await Promise.all(
    [...openSessions].filter(selected).map((session) => session.close()),
  );
  if (hasIndexedDbSupport()) {
    const databases = await indexedDB.databases();
    await Promise.all(
      databases.flatMap(({ name }) => {
        const copy = name && parseLocalCopyName(name);
        return name && copy && selected(copy) ? [deleteDatabase(name)] : [];
      }),
    );
  }
  for (const [documentId, { snapshot }] of [...persistenceRecords]) {
    if (input.documentId !== undefined && documentId !== input.documentId)
      continue;
    if (snapshot.sessionActorId && !actors.has(snapshot.sessionActorId))
      continue;
    if (
      snapshot.checkedActors &&
      ![...snapshot.checkedActors].some((id) => actors.has(id))
    )
      continue;
    resetDocumentPersistence(documentId);
  }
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
    request.onsuccess = () => {
      copyDeletions()?.postMessage(name);
      resolve();
    };
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB deletion failed"));
  });
}

function readUnconfirmedCopy(
  name: string,
  recovery?: Uint8Array,
): Promise<boolean> {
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
      // Read the log and its checkpoint in a single read-only transaction.
      // Keep Yjs off the startup graph and out of logout when no copy exists.
      try {
        const tx = db.transaction(["custom", "updates"], "readonly");
        const stamp = tx.objectStore("custom").get(ROOM_DOCUMENT_LOCAL_ACK_KEY);
        const updates = tx.objectStore("updates").getAll();
        tx.oncomplete = () => {
          resolve(
            import("./room-document-save-tracker").then(
              ({ hasUnconfirmedUpdates }) =>
                hasUnconfirmedUpdates(updates.result, stamp.result, recovery),
            ),
          );
        };
        tx.onabort = () =>
          reject(tx.error ?? new Error("Local copy check aborted"));
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}
