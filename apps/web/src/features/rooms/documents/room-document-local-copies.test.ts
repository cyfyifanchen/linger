// @vitest-environment jsdom
import { QueryClient } from "@tanstack/react-query";
import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IndexeddbPersistence } from "y-indexeddb";
import * as Y from "yjs";

import { clearLocalAuthenticatedState } from "@/features/auth/local-authenticated-state";
import { getMailCanvasPersistenceStatus } from "./canvas/canvas-mail-send";
import { openRoomDocumentSession } from "./room-document-collaboration";
import {
  deleteRoomDocumentLocalCopies,
  getDocumentPersistenceSnapshot,
  hasUnsavedAccountDocuments,
  hasUnsavedRoomDocumentChanges,
  registerOpenDocumentSession,
  probePersistedDocumentUnsavedChanges,
  ROOM_DOCUMENT_LOCAL_ACK_KEY,
  roomDocumentLocalCopyName,
} from "./room-document-local-copies";
import { documentCopyStamp } from "./room-document-save-tracker";

vi.mock("@hocuspocus/provider", () => ({
  HocuspocusProvider: class {
    awareness = {};
    attach() {}
    destroy() {}
  },
  HocuspocusProviderWebsocket: class {
    status = "disconnected";
    destroy() {}
    disconnect() {}
  },
}));

describe("Room Document local copies", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps an editor's unsaved edits and nothing for a reader", async () => {
    const editor = await openSession({ actorId: "actor-a" });
    editor.document.getText("draft").insert(0, "unsaved");
    expect(hasUnsavedRoomDocumentChanges()).toBe(true);
    await editor.destroy();
    expect(hasUnsavedRoomDocumentChanges()).toBe(false);

    const reopened = await openSession({ actorId: "actor-a" });
    expect(reopened.document.getText("draft").toJSON()).toBe("unsaved");
    expect(hasUnsavedRoomDocumentChanges()).toBe(true);
    await reopened.destroy();
    expect(
      getDocumentPersistenceSnapshot("document-1").closedWithUnsavedChanges,
    ).toBe(true);
    const reader = await openSession({ actorId: "actor-b", readOnly: true });
    reader.document.getText("draft").insert(0, "not kept");
    expect(hasUnsavedRoomDocumentChanges()).toBe(false);
    await reader.destroy();

    expect(await copyNames()).toEqual([copyName("actor-a", "document-1")]);
  });

  it("restores unconfirmed IndexedDB edits until local copy deletion", async () => {
    const editor = await openSession({
      actorId: "actor-a",
      documentId: "document-cold-idb",
    });
    editor.document.getText("draft").insert(0, "offline change");
    await editor.destroy();

    const reopened = await openSession({
      actorId: "actor-a",
      documentId: "document-cold-idb",
    });
    expect(reopened.document.getText("draft").toJSON()).toBe("offline change");
    expect(hasUnsavedRoomDocumentChanges()).toBe(true);
    await reopened.destroy();

    await deleteRoomDocumentLocalCopies({
      actorIds: ["actor-a"],
      documentId: "document-cold-idb",
    });
    const recreated = await openSession({
      actorId: "actor-a",
      documentId: "document-cold-idb",
    });
    expect(hasUnsavedRoomDocumentChanges()).toBe(false);
    await recreated.destroy();
    expect(
      getDocumentPersistenceSnapshot("document-cold-idb")
        .closedWithUnsavedChanges,
    ).toBe(false);
  });

  it("checks persisted changes on cold start without opening an editor and isolates actors", async () => {
    const dirtyId = "document-probe-dirty";
    const dirtyDoc = new Y.Doc();
    const dirtyPersistence = new IndexeddbPersistence(
      copyName("actor-a", dirtyId),
      dirtyDoc,
    );
    await dirtyPersistence.whenSynced;
    dirtyDoc.getText("draft").insert(0, "unsaved offline body");

    await dirtyPersistence.destroy();
    dirtyDoc.destroy();

    expect(getDocumentPersistenceSnapshot(dirtyId).persistedCopyChecked).toBe(
      false,
    );
    expect(getMailCanvasPersistenceStatus(dirtyId)).toBe("checking");

    // Another actor must not be locked by actor-a's local copy.
    expect(
      await probePersistedDocumentUnsavedChanges({
        actorIds: ["actor-b"],
        documentId: dirtyId,
      }),
    ).toBe(false);
    expect(getMailCanvasPersistenceStatus(dirtyId, ["actor-b"])).toBe("saved");

    // Switching to actor-a must NOT reuse actor-b's "saved" result while
    // actor-a's probe is still pending.
    expect(getMailCanvasPersistenceStatus(dirtyId, ["actor-a"])).toBe(
      "checking",
    );
    const idb = indexedDB;
    const realDatabases = idb.databases.bind(idb);
    let releaseActorAProbe!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseActorAProbe = resolve;
    });
    const spy = vi.spyOn(idb, "databases").mockImplementationOnce(async () => {
      await gate;
      return realDatabases();
    });
    const actorAProbe = probePersistedDocumentUnsavedChanges({
      actorIds: ["actor-a"],
      documentId: dirtyId,
    });
    expect(getDocumentPersistenceSnapshot(dirtyId).persistedCopyChecked).toBe(
      false,
    );
    expect(getMailCanvasPersistenceStatus(dirtyId, ["actor-a"])).toBe(
      "checking",
    );
    releaseActorAProbe();
    expect(await actorAProbe).toBe(true);
    spy.mockRestore();

    expect(getDocumentPersistenceSnapshot(dirtyId)).toMatchObject({
      closedWithUnsavedChanges: true,
      persistedCopyChecked: true,
    });
    expect(getMailCanvasPersistenceStatus(dirtyId, ["actor-a"])).toBe(
      "unsaved_closed",
    );

    // Switching back from dirty actor-a to clean actor-b must drop actor-a's
    // closedWithUnsavedChanges instead of leaking it across accounts.
    expect(getMailCanvasPersistenceStatus(dirtyId, ["actor-b"])).toBe(
      "checking",
    );
    expect(
      await probePersistedDocumentUnsavedChanges({
        actorIds: ["actor-b"],
        documentId: dirtyId,
      }),
    ).toBe(false);
    expect(getMailCanvasPersistenceStatus(dirtyId, ["actor-b"])).toBe("saved");

    // A saved draft has a checkpoint matching its local history.
    const cleanId = "document-probe-clean-history";
    const cleanDoc = new Y.Doc();
    const cleanPersistence = new IndexeddbPersistence(
      copyName("actor-a", cleanId),
      cleanDoc,
    );
    await cleanPersistence.whenSynced;
    cleanDoc.getText("draft").insert(0, "saved history");
    await cleanPersistence.set(
      ROOM_DOCUMENT_LOCAL_ACK_KEY,
      documentCopyStamp(cleanDoc),
    );
    await cleanPersistence.destroy();
    cleanDoc.destroy();

    expect(getMailCanvasPersistenceStatus(cleanId, ["actor-a"])).toBe(
      "checking",
    );
    expect(
      await probePersistedDocumentUnsavedChanges({
        actorIds: ["actor-a"],
        documentId: cleanId,
      }),
    ).toBe(false);
    expect(getDocumentPersistenceSnapshot(cleanId)).toMatchObject({
      closedWithUnsavedChanges: false,
      persistedCopyChecked: true,
    });
    expect(getMailCanvasPersistenceStatus(cleanId, ["actor-a"])).toBe("saved");
  });

  it("keeps the active account's check when an older probe completes late", async () => {
    const documentId = "account-switch";
    const databases = indexedDB.databases.bind(indexedDB);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(indexedDB, "databases").mockImplementationOnce(async () => {
      await gate;
      return databases();
    });
    const first = probePersistedDocumentUnsavedChanges({
      documentId,
      actorIds: ["a"],
    });
    await probePersistedDocumentUnsavedChanges({ documentId, actorIds: ["b"] });
    release();
    await first;
    expect(getMailCanvasPersistenceStatus(documentId, ["b"])).toBe("saved");
  });

  it("does not forget closed edits when deleting a copy fails", async () => {
    const documentId = "failed-delete";
    const editor = await openSession({ actorId: "a", documentId });
    editor.document.getText("draft").insert(0, "offline");
    await editor.destroy();
    vi.spyOn(indexedDB, "databases").mockRejectedValueOnce(
      new Error("read failed"),
    );
    await expect(
      deleteRoomDocumentLocalCopies({ documentId, actorIds: ["a"] }),
    ).rejects.toThrow("read failed");
    expect(getMailCanvasPersistenceStatus(documentId, ["a"])).toBe(
      "unsaved_closed",
    );
    expect(await copyNames()).toContain(copyName("a", documentId));
  });

  it("requires a matching acknowledgement for a legacy copy with local content", async () => {
    const documentId = "legacy-draft";
    const doc = new Y.Doc();
    const store = new IndexeddbPersistence(copyName("legacy", documentId), doc);
    await store.whenSynced;
    doc.getText("draft").insert(0, "offline");
    await store.destroy();
    doc.destroy();
    expect(await hasUnsavedAccountDocuments(["other"])).toBe(false);
    expect(await hasUnsavedAccountDocuments(["legacy"])).toBe(true);
    expect(
      await probePersistedDocumentUnsavedChanges({
        documentId,
        actorIds: ["legacy"],
      }),
    ).toBe(true);
    const restored = await openSession({ actorId: "legacy", documentId });
    expect(hasUnsavedRoomDocumentChanges()).toBe(true);
    await restored.destroy();
  });

  it("notices an edit started while logout was reading the stored copies", async () => {
    let edited = false;
    const session = registerOpenDocumentSession({
      actorId: "active",
      documentId: "during-logout",
      close: async () => undefined,
      hasUnsavedChanges: () => edited,
    });
    try {
      const check = hasUnsavedAccountDocuments(["active"]);
      edited = true;
      expect(await check).toBe(true);
    } finally {
      edited = false;
      session.unregister();
    }
  });

  it.each(["insert", "delete"])(
    "preserves a lost %s after a workspace change until the recovering editor saves",
    async (edit) => {
      const documentId = "dropped-write-" + edit;
      const actorIds = ["owner"];
      const doc = new Y.Doc();
      const copy = new IndexeddbPersistence(copyName("owner", documentId), doc);
      await copy.whenSynced;
      doc.getText("draft").insert(0, "Original");
      await copy.set(ROOM_DOCUMENT_LOCAL_ACK_KEY, documentCopyStamp(doc));
      await copy.destroy();
      if (edit === "delete") doc.getText("draft").delete(0, 1);
      else doc.getText("draft").insert(0, "Edited ");
      const update = Y.encodeStateAsUpdate(doc);
      doc.destroy();

      const editor = {
        actorId: "owner",
        documentId,
        copyName: copyName("owner", documentId),
        captureEdits: () => update,
        close: async () => undefined,
        hasUnsavedChanges: () => true,
      };
      registerOpenDocumentSession(editor).unregister();
      const probe = () =>
        probePersistedDocumentUnsavedChanges({
          actorIds,
          documentId,
          fresh: true,
        });
      expect(await probe()).toBe(true);
      actorIds.push("new-workspace");
      expect(await probe()).toBe(true);
      clearLocalAuthenticatedState(new QueryClient());
      expect(await probe()).toBe(true);
      expect(getDocumentPersistenceSnapshot(documentId).savedGeneration).toBe(
        0,
      );
      expect(getMailCanvasPersistenceStatus(documentId, actorIds)).toBe(
        "unsaved_closed",
      );
      expect(await hasUnsavedAccountDocuments(actorIds)).toBe(true);

      const restoreEdits = vi.fn();
      const reopened = registerOpenDocumentSession({
        ...editor,
        restoreEdits,
        hasUnsavedChanges: () => false,
      });
      expect(restoreEdits).toHaveBeenCalledWith(update);
      expect(await probe()).toBe(true);
      reopened.reportSaveState({ saved: true, durableSequence: 2 });
      reopened.unregister();
      expect(await probe()).toBe(false);
      expect(await hasUnsavedAccountDocuments(actorIds)).toBe(false);
    },
  );

  it("keeps an active editor's save reports across a workspace membership change", async () => {
    const actorId = "active-owner";
    const documentId = "active-scope";
    let dirty = true;
    const editor = registerOpenDocumentSession({
      actorId,
      documentId,
      hasUnsavedChanges: () => dirty,
      close: async () => undefined,
    });
    const probe = (actorIds: string[]) =>
      probePersistedDocumentUnsavedChanges({
        actorIds,
        documentId,
        fresh: true,
      });
    await probe([actorId]);
    await probe([actorId, "new-workspace"]);
    dirty = false;
    editor.reportSaveState({ saved: true, durableSequence: 2 });
    editor.unregister();
    expect(getDocumentPersistenceSnapshot(documentId)).toMatchObject({
      sessionActorId: actorId,
      persistedCopyChecked: true,
      hasOpenUnsavedChanges: false,
    });
    expect(
      getDocumentPersistenceSnapshot(documentId).savedGeneration,
    ).toBeGreaterThan(0);
  });

  it("does not restore a closed draft after another tab discards the copy", async () => {
    const documentId = "cross-tab-delete";
    const actorId = "closed-editor";
    const editor = await openSession({ actorId, documentId });
    editor.document.getText("draft").insert(0, "discarded");
    await editor.destroy();
    expect(await hasUnsavedAccountDocuments([actorId])).toBe(true);
    vi.resetModules();
    const other = await import("./room-document-local-copies");
    await other.deleteRoomDocumentLocalCopies({
      actorIds: [actorId],
      documentId,
    });
    await vi.waitFor(async () =>
      expect(await hasUnsavedAccountDocuments([actorId])).toBe(false),
    );
    const reopened = await openSession({ actorId, documentId });
    try {
      expect(reopened.document.getText("draft").toJSON()).toBe("");
    } finally {
      await reopened.destroy();
    }
  });

  it("leaves a legacy draft intact when assigning its copy ID aborts", async () => {
    const input = { actorId: "legacy", documentId: "aborted-identity" };
    const doc = new Y.Doc();
    const copy = new IndexeddbPersistence(
      copyName(input.actorId, input.documentId),
      doc,
    );
    await copy.whenSynced;
    doc.getText("draft").insert(0, "offline edit");
    await copy.destroy();
    doc.destroy();

    const put = IDBObjectStore.prototype.put;
    const write = vi
      .spyOn(IDBObjectStore.prototype, "put")
      .mockImplementationOnce(function (this: IDBObjectStore, value, key) {
        const request = put.call(this, value, key);
        request.onsuccess = () => this.transaction.abort();
        return request;
      });
    try {
      await expect(openSession(input)).rejects.toThrow();
    } finally {
      write.mockRestore();
    }
    const retried = await openSession(input);
    try {
      expect(retried.document.getText("draft").toJSON()).toBe("offline edit");
      expect(hasUnsavedRoomDocumentChanges()).toBe(true);
    } finally {
      await retried.destroy();
    }
  });

  it("releases a peer-saved draft closed before this editor's first ACK", async () => {
    const actorId = "peer-saved";
    const documentId = "early-close";
    const scope = { actorIds: [actorId], documentId };
    const doc = new Y.Doc();
    const peer = new IndexeddbPersistence(copyName(actorId, documentId), doc);
    await peer.whenSynced;
    doc.getText("draft").insert(0, "confirmed by peer");
    expect(await probePersistedDocumentUnsavedChanges(scope)).toBe(true);
    await peer.set(ROOM_DOCUMENT_LOCAL_ACK_KEY, documentCopyStamp(doc));
    await peer.destroy();
    doc.destroy();

    const editor = await openSession({ actorId, documentId });
    await editor.destroy();
    expect(await hasUnsavedAccountDocuments(scope.actorIds)).toBe(false);
    expect(await probePersistedDocumentUnsavedChanges(scope)).toBe(false);
    expect(
      getDocumentPersistenceSnapshot(documentId).closedWithUnsavedChanges,
    ).toBe(false);
  });

  it("rechecks the same account after a peer discarded a probed-only copy", async () => {
    const actorId = "probe-only";
    const documentId = "re-login";
    const scope = { actorIds: [actorId], documentId };
    const doc = new Y.Doc();
    const copy = new IndexeddbPersistence(copyName(actorId, documentId), doc);
    await copy.whenSynced;
    doc.getText("draft").insert(0, "discarded");
    await copy.destroy();
    doc.destroy();
    vi.resetModules();
    const peer = await import("./room-document-local-copies");
    expect(await probePersistedDocumentUnsavedChanges(scope)).toBe(true);
    await peer.deleteRoomDocumentLocalCopies(scope);

    clearLocalAuthenticatedState(new QueryClient());
    expect(getMailCanvasPersistenceStatus(documentId, [actorId])).toBe(
      "checking",
    );
    expect(await probePersistedDocumentUnsavedChanges(scope)).toBe(false);
    expect(getMailCanvasPersistenceStatus(documentId, [actorId])).toBe("saved");
  });

  it.each([false, true])(
    "honors a missed deletion before reopening (recreated: %s)",
    async (recreate) => {
      const actorId = "missed-delete";
      const documentId = "missed-delete-" + String(recreate);
      const input = { actorId, documentId };
      const editor = await openSession(input);
      editor.document.getText("draft").insert(0, "discarded");
      await editor.destroy();
      vi.stubGlobal("BroadcastChannel", undefined);
      vi.resetModules();
      const peer = await import("./room-document-local-copies");
      await peer.deleteRoomDocumentLocalCopies({
        actorIds: [actorId],
        documentId,
      });
      if (recreate) {
        await createCopy(actorId, documentId);
      } else {
        clearLocalAuthenticatedState(new QueryClient());
        expect(
          await probePersistedDocumentUnsavedChanges({
            actorIds: [actorId],
            documentId,
          }),
        ).toBe(false);
        expect(await hasUnsavedAccountDocuments([actorId])).toBe(false);
        expect(await copyNames()).toEqual([]);
      }
      const reopened = await openSession(input);
      try {
        expect(reopened.document.getText("draft").toJSON()).toBe("");
        expect(hasUnsavedRoomDocumentChanges()).toBe(false);
      } finally {
        await reopened.destroy();
      }
    },
  );

  it("keeps an edit when an earlier deletion notice arrives late", async () => {
    const actorId = "late-delete";
    const documentId = "new-copy";
    const editor = await openSession({ actorId, documentId });
    editor.document.getText("draft").insert(0, "new edit");
    await editor.destroy();
    const notification = new BroadcastChannel("linger:room-document-deleted");
    try {
      const before = getDocumentPersistenceSnapshot(documentId);
      notification.postMessage(copyName(actorId, documentId));
      await vi.waitFor(() =>
        expect(
          getDocumentPersistenceSnapshot(documentId).epoch,
        ).toBeGreaterThan(before.epoch),
      );
      expect(
        getDocumentPersistenceSnapshot(documentId).closedWithUnsavedChanges,
      ).toBe(true);
      expect(
        await probePersistedDocumentUnsavedChanges({
          actorIds: [actorId],
          documentId,
        }),
      ).toBe(true);
    } finally {
      notification.close();
    }
  });

  it("recognizes another tab's matching checkpoint for a closed draft", async () => {
    const documentId = "cross-tab-save";
    const actorId = "closed-writer";
    const editor = await openSession({ actorId, documentId });
    editor.document.getText("draft").insert(0, "confirmed");
    await editor.destroy();
    const document = new Y.Doc();
    const copy = new IndexeddbPersistence(
      copyName(actorId, documentId),
      document,
    );
    await copy.whenSynced;
    await copy.set(ROOM_DOCUMENT_LOCAL_ACK_KEY, documentCopyStamp(document));
    await copy.destroy();
    document.destroy();
    expect(await hasUnsavedAccountDocuments([actorId])).toBe(false);
    expect(
      await probePersistedDocumentUnsavedChanges({
        actorIds: [actorId],
        documentId,
        fresh: true,
      }),
    ).toBe(false);
    expect(
      getDocumentPersistenceSnapshot(documentId).closedWithUnsavedChanges,
    ).toBe(false);
    const reopened = await openSession({ actorId, documentId });
    try {
      expect(hasUnsavedRoomDocumentChanges()).toBe(false);
    } finally {
      await reopened.destroy();
    }
  });

  it("ignores an older editor's ACK after a second editor closed offline", () => {
    const documentId = "overlapping-editors";
    const editor = {
      actorId: "actor",
      documentId,
      close: async () => undefined,
      hasUnsavedChanges: () => false,
    };
    const older = registerOpenDocumentSession(editor);
    const offline = registerOpenDocumentSession({
      ...editor,
      hasUnsavedChanges: () => true,
    });
    offline.unregister();
    older.reportSaveState({ saved: true, durableSequence: 1 });
    older.unregister();
    expect(getMailCanvasPersistenceStatus(documentId, ["actor"])).toBe(
      "unsaved_closed",
    );

    const restored = registerOpenDocumentSession({ ...editor });
    restored.reportSaveState({ saved: true, durableSequence: 2 });
    restored.unregister();
    expect(
      getDocumentPersistenceSnapshot(documentId).closedWithUnsavedChanges,
    ).toBe(false);
  });

  it("recovers Send when reopening a draft after an IndexedDB probe failure", async () => {
    const docId = "document-probe-fail-recover";
    const spy = vi
      .spyOn(indexedDB, "databases")
      .mockRejectedValueOnce(new Error("IndexedDB unavailable"));
    await expect(
      probePersistedDocumentUnsavedChanges({
        actorIds: ["actor-a"],
        documentId: docId,
      }),
    ).rejects.toThrow("IndexedDB unavailable");
    spy.mockRestore();

    expect(getMailCanvasPersistenceStatus(docId, ["actor-a"])).toBe(
      "check_failed",
    );

    expect(getMailCanvasPersistenceStatus(docId, ["other"])).toBe("checking");

    const reopened = await openSession({
      actorId: "actor-a",
      documentId: docId,
    });
    expect(getMailCanvasPersistenceStatus(docId, ["actor-a"])).toBe("saved");
    await reopened.destroy();
    expect(getMailCanvasPersistenceStatus(docId, ["actor-a"])).toBe("saved");
  });

  it("deletes one Document's copies and keeps other Documents and actors", async () => {
    await createCopy("actor-a", "document-1");
    await createCopy("actor-a", "document-2");
    await createCopy("actor-b", "document-1");
    await createDatabase("room-message-outbox");

    await deleteRoomDocumentLocalCopies({
      actorIds: ["actor-a"],
      documentId: "document-1",
    });

    expect(await copyNames()).toEqual(
      [
        copyName("actor-a", "document-2"),
        copyName("actor-b", "document-1"),
        "room-message-outbox",
      ].sort(),
    );
  });

  it("closes this tab's sessions before deleting an account's copies and keeps another account's", async () => {
    await createCopy("actor-a2", "document-2");
    await createCopy("actor-b", "document-1");
    const editorClosed = vi.fn();
    const editor = await openSession({
      actorId: "actor-a1",
      onLocalCopiesDeleted: editorClosed,
    });
    editor.document.getText("draft").insert(0, "unsaved");
    const readerClosed = vi.fn();
    await openSession({
      actorId: "actor-a2",
      documentId: "document-2",
      onLocalCopiesDeleted: readerClosed,
      readOnly: true,
    });

    await deleteRoomDocumentLocalCopies({ actorIds: ["actor-a1", "actor-a2"] });

    expect(editorClosed).toHaveBeenCalledOnce();
    expect(readerClosed).toHaveBeenCalledOnce();
    expect(hasUnsavedRoomDocumentChanges()).toBe(false);
    expect(await copyNames()).toEqual([copyName("actor-b", "document-1")]);
  });

  it("closes an editor when another tab deletes its copy, without blocking the deletion", async () => {
    const closed = vi.fn();
    const editor = await openSession({
      actorId: "actor-a",
      onLocalCopiesDeleted: closed,
    });
    editor.document.getText("draft").insert(0, "older epoch");

    // Another tab deletes the copy directly, outside this tab's registry.
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(
        copyName("actor-a", "document-1"),
      );
      request.onblocked = () => reject(new Error("deletion blocked"));
      request.onerror = () =>
        reject(request.error ?? new Error("deletion failed"));
      request.onsuccess = () => resolve();
    });

    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
    expect(hasUnsavedRoomDocumentChanges()).toBe(false);
    expect(await copyNames()).toEqual([]);
    await editor.destroy();
    expect(closed).toHaveBeenCalledOnce();

    const reopened = await openSession({ actorId: "actor-a" });
    expect(reopened.document.getText("draft").length).toBe(0);
    await reopened.destroy();
  });
});

function openSession(input: {
  actorId: string;
  documentId?: string;
  onLocalCopiesDeleted?: () => void;
  readOnly?: boolean;
}) {
  return openRoomDocumentSession({
    actorId: input.actorId,
    collaborationCredential: "credential",
    documentId: input.documentId ?? "document-1",
    onLocalCopiesDeleted: input.onLocalCopiesDeleted,
    readOnly: input.readOnly ?? false,
    runtimeUrl: "wss://runtime.test",
    schemaVersion: 1,
    stateHashVersion: 1,
    user: { actorId: input.actorId, color: "#000000", name: "Human" },
  });
}

function copyName(actorId: string, documentId: string) {
  return roomDocumentLocalCopyName({
    actorId,
    documentId,
    schemaVersion: 1,
    stateHashVersion: 1,
  });
}

async function createCopy(actorId: string, documentId: string) {
  const persistence = new IndexeddbPersistence(
    copyName(actorId, documentId),
    new Y.Doc(),
  );
  await persistence.whenSynced;
  await persistence.destroy();
}

function createDatabase(name: string) {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onerror = () => reject(request.error ?? new Error("open failed"));
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
  });
}

async function copyNames() {
  const databases = await indexedDB.databases();
  return databases.map(({ name }) => name).sort();
}
