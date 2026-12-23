// @vitest-environment jsdom
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IndexeddbPersistence } from "y-indexeddb";
import * as Y from "yjs";

import { getMailCanvasPersistenceStatus } from "./canvas/canvas-mail-send";
import { openRoomDocumentSession } from "./room-document-collaboration";
import {
  deleteRoomDocumentLocalCopies,
  getDocumentPersistenceSnapshot,
  hasUnsavedRoomDocumentChanges,
  probePersistedDocumentUnsavedChanges,
  ROOM_DOCUMENT_UNSAVED_LOCAL_CHANGES_KEY,
  roomDocumentLocalCopyName,
} from "./room-document-local-copies";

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

  it("persists the unsaved marker in real IndexedDB across reopen and wipes it on local copy deletion", async () => {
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

  it("probes IndexedDB cold-start unsaved markers without opening an editor and isolates actors", async () => {
    const dirtyId = "document-probe-dirty";
    const dirtyDoc = new Y.Doc();
    const dirtyPersistence = new IndexeddbPersistence(
      copyName("actor-a", dirtyId),
      dirtyDoc,
    );
    await dirtyPersistence.whenSynced;
    dirtyDoc.getText("draft").insert(0, "unsaved offline body");
    await dirtyPersistence.set(ROOM_DOCUMENT_UNSAVED_LOCAL_CHANGES_KEY, "1");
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

    // Clean draft with saved IndexedDB history (no unsaved marker).
    const cleanId = "document-probe-clean-history";
    const cleanDoc = new Y.Doc();
    const cleanPersistence = new IndexeddbPersistence(
      copyName("actor-a", cleanId),
      cleanDoc,
    );
    await cleanPersistence.whenSynced;
    cleanDoc.getText("draft").insert(0, "saved history");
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

    expect(getMailCanvasPersistenceStatus(docId, ["actor-a"])).toBe("checking");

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
