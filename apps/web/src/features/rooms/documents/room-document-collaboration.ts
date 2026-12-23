import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
} from "@hocuspocus/provider";
import { IndexeddbPersistence } from "y-indexeddb";
import * as Y from "yjs";

import {
  readDocumentCopyMetadata,
  registerOpenDocumentSession,
  ROOM_DOCUMENT_LOCAL_ACK_KEY,
  roomDocumentLocalCopyName,
} from "./room-document-local-copies";
import {
  documentCopyStamp,
  hasUnconfirmedContent,
  RoomDocumentSaveTracker,
  type RoomDocumentSaveSnapshot,
} from "./room-document-save-tracker";

export interface RoomDocumentCollaborationUser {
  actorId: string;
  color: string;
  name: string;
}

export interface RoomDocumentCollaborationSession {
  awareness: HocuspocusProvider["awareness"];
  destroy(): Promise<void>;
  document: Y.Doc;
  getSaveSnapshot(): RoomDocumentSaveSnapshot;
  readOnly?: boolean;
  subscribeSaveState(listener: () => void): () => void;
  user: RoomDocumentCollaborationUser;
}

export async function openRoomDocumentSession(input: {
  actorId: string;
  collaborationCredential: string;
  documentId: string;
  /** The Document's local copies were deleted and the session closed. */
  onLocalCopiesDeleted?: () => void;
  readOnly: boolean;
  refreshCredential?: () => Promise<string>;
  runtimeUrl: string;
  schemaVersion: number;
  stateHashVersion: number;
  user: RoomDocumentCollaborationUser;
}): Promise<RoomDocumentCollaborationSession> {
  const document = new Y.Doc({ gc: true });
  const tracker = new RoomDocumentSaveTracker({
    document,
    documentId: input.documentId,
    readOnly: input.readOnly,
    schemaVersion: input.schemaVersion,
    stateHashVersion: input.stateHashVersion,
  });
  const markOffline = () => tracker.setConnected(false);
  const markBrowserOffline = () => tracker.setBrowserOffline(true);
  const markBrowserOnline = () => tracker.setBrowserOffline(false);
  if (!navigator.onLine) tracker.setBrowserOffline(true);
  window.addEventListener("offline", markBrowserOffline);
  window.addEventListener("online", markBrowserOnline);
  // Warm only the transport: no document or credential is attached until an
  // editor's local copy has been restored.
  const websocketProvider = new HocuspocusProviderWebsocket({
    maxDelay: 5_000,
    url: input.runtimeUrl,
  });
  // Only an editor keeps a local copy; a reader shows what the Runtime sends.
  const copyName = roomDocumentLocalCopyName(input);
  const persistence = input.readOnly
    ? undefined
    : new IndexeddbPersistence(copyName, document);
  let confirmedStamp: unknown;
  let copyId: string | undefined;
  if (persistence !== undefined) {
    try {
      await persistence.whenSynced;
      ({ confirmedStamp, copyId } = await readDocumentCopyMetadata(
        persistence.db,
      ));
      if (hasUnconfirmedContent(document, confirmedStamp)) {
        tracker.markRestoredUnsavedLocalChanges();
      }
      if (document.getXmlFragment("prosemirror").length > 0) {
        const { recoverRoomDocumentPastedMedia } =
          await import("./room-document-markdown-paste");
        recoverRoomDocumentPastedMedia(document);
      }
    } catch (error) {
      window.removeEventListener("offline", markBrowserOffline);
      window.removeEventListener("online", markBrowserOnline);
      websocketProvider.destroy();
      tracker.destroy();
      await persistence.destroy();
      document.destroy();
      throw error;
    }
  }
  // The connection token is valid only while the Document's permissions stay
  // unchanged, so every reconnect asks TeamHub for a new one.
  let initialCredentialAvailable = true;
  const token = input.refreshCredential
    ? async () => {
        if (initialCredentialAvailable) {
          initialCredentialAvailable = false;
          return input.collaborationCredential;
        }
        const refreshed = await input.refreshCredential?.();
        if (refreshed === undefined) {
          throw new Error("Document credential refresh failed.");
        }
        return refreshed;
      }
    : input.collaborationCredential;
  const provider = new HocuspocusProvider({
    document,
    name: input.documentId,
    onAuthenticationFailed: () => {
      tracker.markAuthenticationFailed();
      websocketProvider.disconnect();
    },
    onClose: markOffline,
    onDisconnect: () => {
      // A forced 4408 close skips provider.onClose, so reset the flag here
      // or the next SyncStep2 would not emit synced again.
      provider.synced = false;
      markOffline();
    },
    onStateless: ({ payload }) => {
      try {
        const envelope: unknown = JSON.parse(payload);
        // Only an editor's own edits can fail to save.
        if (input.readOnly || !tracker.acceptDurabilityFailure(envelope)) {
          tracker.acceptDurableAck(envelope);
        }
      } catch {
        // Stateless messages without a JSON durable envelope belong to other
        // provider extensions and do not affect save evidence.
      }
    },
    onStatus: ({ status }) => tracker.setConnected(status === "connected"),
    onSynced: ({ state }) => {
      if (state) {
        tracker.markRemoteHydrated();
      }
    },
    // Hocuspocus's onUnsyncedChanges emits 1 on SyncStep1 startSync even with
    // zero edits; the tracker derives unsaved edits from Yjs transactions and
    // hydrated-vs-durable-head divergence instead.
    token,
    websocketProvider,
  });
  let destroyed = false;
  // Only a matching durable ACK can certify a particular local copy. A failed
  // write leaves an older stamp, which cannot certify a later edit.
  let checkpoint = Promise.resolve();
  const persistAcknowledgement = () => {
    if (!persistence) return;
    const stamp = documentCopyStamp(document);
    if (confirmedStamp === stamp) return;
    confirmedStamp = stamp;
    checkpoint = checkpoint
      .then(async () => {
        await persistence.set(ROOM_DOCUMENT_LOCAL_ACK_KEY, stamp);
      })
      .catch(() => {
        if (confirmedStamp === stamp) confirmedStamp = undefined;
      });
  };
  const reportSaveState = () => {
    const snap = tracker.getSnapshot();
    const saved = snap.status === "Saved" && snap.protocolError === undefined;
    if (saved) persistAcknowledgement();
    registration.reportSaveState({
      durableSequence: snap.durableSequence,
      saved,
    });
  };
  let unsubscribePersistence: (() => void) | undefined;
  const destroyWithReason = async (
    reason: "close" | "delete" | "versionchange",
  ) => {
    if (destroyed) {
      return;
    }
    destroyed = true;
    unsubscribePersistence?.();
    if (!input.readOnly && reason === "close") {
      reportSaveState();
    }
    // Local deletion keeps recovery data until the database is actually gone.
    registration.unregister({ deleting: reason === "versionchange" });
    window.removeEventListener("offline", markBrowserOffline);
    window.removeEventListener("online", markBrowserOnline);
    provider.destroy();
    websocketProvider.destroy();
    tracker.destroy();
    await checkpoint;
    await persistence?.destroy();
    document.destroy();
  };
  const destroy = () => destroyWithReason("close");
  // Deleting the Document's local copies closes the session, whether this tab
  // or another deletes them, instead of writing to a deleted database.
  const closeForDeletion = async (
    reason: "delete" | "versionchange" = "delete",
  ) => {
    if (destroyed) return;
    await destroyWithReason(reason);
    input.onLocalCopiesDeleted?.();
  };
  const registration = registerOpenDocumentSession({
    actorId: input.actorId,
    close: closeForDeletion,
    copyName,
    copyId,
    documentId: input.documentId,
    hasUnsavedChanges: () => tracker.hasUnsavedLocalChanges(),
    readOnly: input.readOnly,
    captureEdits(previous) {
      const update = Y.encodeStateAsUpdate(document);
      return previous ? Y.mergeUpdates([previous, update]) : update;
    },
    restoreEdits(update) {
      // Yjs ignores edits already restored from IndexedDB.
      Y.applyUpdate(document, update);
      tracker.markRestoredUnsavedLocalChanges();
    },
  });
  tracker.markLocalHydrated();

  provider.attach();
  // A preconnected socket does not replay its status event on attachment.
  if (websocketProvider.status === "connected") tracker.setConnected(true);
  if (!input.readOnly) {
    unsubscribePersistence = tracker.subscribe(reportSaveState);
  }
  persistence?.db?.addEventListener(
    "versionchange",
    () => void closeForDeletion("versionchange"),
  );

  return {
    awareness: provider.awareness,
    destroy,
    document,
    getSaveSnapshot: tracker.getSnapshot,
    readOnly: input.readOnly,
    subscribeSaveState: tracker.subscribe,
    user: input.user,
  };
}
