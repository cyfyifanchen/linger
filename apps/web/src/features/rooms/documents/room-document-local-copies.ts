// An editor keeps its unsaved Document edits in one IndexedDB database per
// actor and Document; a reopened session saves them under its new connection
// token. A copy is deleted when access to the Document is lost and at logout.
// Sessions open on a Document close before its copies are deleted: in this tab
// through the registry below, in other tabs when the deletion reaches their
// database. This module also owns per-document persistence state so callers
// like mail-canvas Send never treat an unmounted editor with unsaved local
// edits as durably saved. This module stays free of editor dependencies.

export type DocumentPersistenceStatus = "saved" | "saving" | "unsaved_closed";

interface OpenDocumentSession {
  actorId: string;
  /** Closes the session; its owner reopens it from TeamHub. */
  close(): Promise<void>;
  documentId: string;
  hasUnsavedChanges(): boolean;
  isSaved?(): boolean;
  readOnly?: boolean;
}

const openSessions = new Set<OpenDocumentSession>();
const unpersistedClosedDocuments = new Set<string>();
const documentsNeedingDigestRefresh = new Set<string>();
const pendingDigestRefreshes = new Map<string, number>();
const persistenceListeners = new Map<string, Set<() => void>>();

function notifyDocumentPersistence(documentId: string) {
  const listeners = persistenceListeners.get(documentId);
  if (!listeners) return;
  for (const listener of listeners) listener();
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
  notifyDocumentPersistence(session.documentId);
  return (options) => {
    openSessions.delete(session);
    if (options?.deletedLocalCopies) {
      unpersistedClosedDocuments.delete(session.documentId);
      documentsNeedingDigestRefresh.delete(session.documentId);
      pendingDigestRefreshes.delete(session.documentId);
    } else if (options?.closedWithUnsavedChanges) {
      unpersistedClosedDocuments.add(session.documentId);
      documentsNeedingDigestRefresh.add(session.documentId);
    }
    notifyDocumentPersistence(session.documentId);
  };
}

/**
 * Updates the collaboration layer when an open writable session transitions
 * between unsaved and durably saved.
 */
export function reportOpenDocumentSaveState(
  documentId: string,
  input: { hasUnsavedChanges: boolean; saved: boolean },
): void {
  if (!input.saved || input.hasUnsavedChanges) {
    documentsNeedingDigestRefresh.add(documentId);
  } else {
    unpersistedClosedDocuments.delete(documentId);
  }
  notifyDocumentPersistence(documentId);
}

/**
 * Whether edits were made since the last confirmed summary/digest refresh for
 * this document.
 */
export function documentNeedsDigestRefresh(documentId: string): boolean {
  return documentsNeedingDigestRefresh.has(documentId);
}

/**
 * Holds a document in the `"saving"` state while a post-save summary/digest
 * refresh is in flight, even if the editor unmounts before the fetch settles.
 */
export function beginDocumentDigestRefresh(
  documentId: string,
): (succeeded?: boolean) => void {
  pendingDigestRefreshes.set(
    documentId,
    (pendingDigestRefreshes.get(documentId) ?? 0) + 1,
  );
  notifyDocumentPersistence(documentId);
  let finished = false;
  return (succeeded = true) => {
    if (finished) return;
    finished = true;
    const next = (pendingDigestRefreshes.get(documentId) ?? 1) - 1;
    if (next <= 0) pendingDigestRefreshes.delete(documentId);
    else pendingDigestRefreshes.set(documentId, next);
    if (succeeded) {
      documentsNeedingDigestRefresh.delete(documentId);
      unpersistedClosedDocuments.delete(documentId);
    } else {
      documentsNeedingDigestRefresh.add(documentId);
      unpersistedClosedDocuments.add(documentId);
    }
    notifyDocumentPersistence(documentId);
  };
}

/** Returns the current durability state for one document in this tab. */
export function getDocumentPersistenceStatus(
  documentId: string,
): DocumentPersistenceStatus {
  for (const session of openSessions) {
    if (session.documentId !== documentId || session.readOnly) continue;
    if (session.hasUnsavedChanges() || session.isSaved?.() === false) {
      return "saving";
    }
  }
  if ((pendingDigestRefreshes.get(documentId) ?? 0) > 0) {
    return "saving";
  }
  if (unpersistedClosedDocuments.has(documentId)) {
    return "unsaved_closed";
  }
  if (documentsNeedingDigestRefresh.has(documentId)) {
    return "saving";
  }
  return "saved";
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
    unpersistedClosedDocuments.delete(input.documentId);
    documentsNeedingDigestRefresh.delete(input.documentId);
    pendingDigestRefreshes.delete(input.documentId);
    notifyDocumentPersistence(input.documentId);
  } else {
    const affected = new Set([
      ...unpersistedClosedDocuments,
      ...documentsNeedingDigestRefresh,
      ...pendingDigestRefreshes.keys(),
    ]);
    unpersistedClosedDocuments.clear();
    documentsNeedingDigestRefresh.clear();
    pendingDigestRefreshes.clear();
    for (const id of affected) notifyDocumentPersistence(id);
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
