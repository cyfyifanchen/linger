// @vitest-environment jsdom
import type {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
} from "@hocuspocus/provider";
import {
  fingerprintRoomDocumentState,
  fingerprintRoomDocumentDeletes,
} from "@linger/document-model";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

import { getMailCanvasPersistenceStatus } from "./canvas/canvas-mail-send";
import { openRoomDocumentSession } from "./room-document-collaboration";
import {
  getDocumentPersistenceSnapshot,
  hasUnsavedRoomDocumentChanges,
} from "./room-document-local-copies";

const fakes = vi.hoisted(() => ({
  persistenceDestroy: vi.fn(async () => undefined),
  persistenceInputs: [] as Array<{ document: Y.Doc; name: string }>,
  providerConfigurations: [] as Array<Record<string, unknown>>,
  providerDestroy: vi.fn(),
  providerAttach: vi.fn(),
  realProviders: [] as HocuspocusProvider[],
  realWebsockets: [] as HocuspocusProviderWebsocket[],
  rejectPersistence: undefined as ((error: Error) => void) | undefined,
  resolvePersistence: undefined as (() => void) | undefined,
  websocketConfigurations: [] as Array<Record<string, unknown>>,
  websocketDestroy: vi.fn(),
  websocketDisconnect: vi.fn(),
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the cast widens the hoisted value type
  webSocketPolyfill: undefined as unknown,
}));

let copies: IDBFactory;

vi.mock("y-indexeddb", () => ({
  IndexeddbPersistence: class IndexeddbPersistenceFake {
    db?: IDBDatabase;
    readonly whenSynced: Promise<void>;

    constructor(name: string, document: Y.Doc) {
      fakes.persistenceInputs.push({ document, name });
      this.whenSynced = new Promise((resolve, reject) => {
        fakes.rejectPersistence = reject;
        fakes.resolvePersistence = () => {
          const request = copies.open(name);
          request.onupgradeneeded = () =>
            request.result.createObjectStore("custom");
          request.onerror = () =>
            reject(request.error ?? new Error("open failed"));
          request.onsuccess = () => {
            this.db = request.result;
            resolve();
          };
        };
      });
    }

    async set(key: string, value: unknown) {
      this.db
        ?.transaction("custom", "readwrite")
        .objectStore("custom")
        .put(value, key);
    }

    destroy() {
      this.db?.close();
      return fakes.persistenceDestroy();
    }
  },
}));

vi.mock("@hocuspocus/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hocuspocus/provider")>();
  return {
    HocuspocusProvider: class HocuspocusProviderFake {
      awareness = { clientID: 1 };
      attach = fakes.providerAttach;
      destroy = fakes.providerDestroy;

      constructor(configuration: Record<string, unknown>) {
        fakes.providerConfigurations.push(configuration);
        if (fakes.webSocketPolyfill !== undefined) {
          const provider = new actual.HocuspocusProvider(
            configuration as unknown as ConstructorParameters<
              typeof actual.HocuspocusProvider
            >[0],
          );
          fakes.realProviders.push(provider);
          return provider as unknown as HocuspocusProviderFake;
        }
      }
    },
    HocuspocusProviderWebsocket: class HocuspocusProviderWebsocketFake {
      status = "connected";
      destroy = fakes.websocketDestroy;
      disconnect = fakes.websocketDisconnect;

      constructor(configuration: Record<string, unknown>) {
        fakes.websocketConfigurations.push(configuration);
        if (fakes.webSocketPolyfill !== undefined) {
          const websocket = new actual.HocuspocusProviderWebsocket({
            ...(configuration as { url: string }),
            WebSocketPolyfill: fakes.webSocketPolyfill,
            delay: 1,
            initialDelay: 0,
            maxDelay: 1,
            minDelay: 1,
          });
          fakes.realWebsockets.push(websocket);
          return websocket as unknown as HocuspocusProviderWebsocketFake;
        }
      }
    },
  };
});

class BlackHoleWebSocket {
  static instances: BlackHoleWebSocket[] = [];
  binaryType = "arraybuffer";
  readyState = 0;
  #listeners = new Map<string, Set<(payload: unknown) => void>>();

  constructor(readonly url: string) {
    BlackHoleWebSocket.instances.push(this);
  }

  addEventListener(name: string, listener: (payload: unknown) => void) {
    const listeners = this.#listeners.get(name) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(name, listeners);
  }

  removeEventListener(name: string, listener: (payload: unknown) => void) {
    this.#listeners.get(name)?.delete(listener);
  }

  send() {}

  // An unreachable peer never delivers the close event.
  close() {}

  open() {
    this.readyState = 1;
    this.#listeners.get("open")?.forEach((listener) => listener({}));
  }
}

describe("Room Document collaboration", () => {
  beforeEach(() => {
    copies = new IDBFactory();
    fakes.persistenceDestroy.mockClear();
    fakes.persistenceInputs.length = 0;
    fakes.providerConfigurations.length = 0;
    fakes.providerAttach.mockClear();
    fakes.providerDestroy.mockClear();
    fakes.realProviders.length = 0;
    fakes.realWebsockets.length = 0;
    fakes.resolvePersistence = undefined;
    fakes.webSocketPolyfill = undefined;
    BlackHoleWebSocket.instances.length = 0;
    fakes.websocketConfigurations.length = 0;
    fakes.websocketDestroy.mockClear();
    fakes.websocketDisconnect.mockClear();
  });

  it.each([false, true])(
    "ends authentication failure without reconnecting or losing local state (readOnly=%s)",
    async (readOnly) => {
      const input = {
        actorId: "actor/one",
        collaborationCredential: "credential-one",
        documentId: "document/one",
        runtimeUrl: "wss://documents.example.test/collaboration",
        schemaVersion: 1,
        stateHashVersion: 1,
        user: { actorId: "actor/one", color: "#0f766e", name: "Human One" },
      };
      const opening = openRoomDocumentSession({ ...input, readOnly });
      fakes.resolvePersistence?.();
      const session = await opening;
      session.document.getText("local-draft").insert(0, "unsaved text");
      const provider = providerCallbacks();
      provider.onAuthenticationFailed({
        reason: "An unexpected error occurred",
      });
      provider.onClose();
      provider.onStatus({ status: "connected" });
      provider.onSynced({ state: true });
      provider.onStateless({
        payload: JSON.stringify(envelope(session.document)),
      });

      expect(session.getSaveSnapshot()).toMatchObject({
        canEdit: false,
        status: "Connection failed",
      });
      expect(fakes.websocketDisconnect).toHaveBeenCalledOnce();
      expect(session.document.getText("local-draft").toJSON()).toBe(
        "unsaved text",
      );
      expect(fakes.persistenceDestroy).not.toHaveBeenCalled();
      await session.destroy();
    },
  );

  it("preconnects transport while hydrating, but attaches the document only after hydration", async () => {
    const refreshCredential = vi.fn(async () => "credential-two");
    const opening = openRoomDocumentSession({
      readOnly: false,
      actorId: "actor/one",
      collaborationCredential: "credential-one",
      documentId: "document/one",
      runtimeUrl: "wss://documents.example.test/collaboration",
      refreshCredential: refreshCredential,
      schemaVersion: 1,
      stateHashVersion: 1,
      user: {
        actorId: "actor/one",
        color: "#0f766e",
        name: "Human One",
      },
    });

    expect(fakes.persistenceInputs).toMatchObject([
      {
        name: "room-document:actor%2Fone:document%2Fone:schema-1:hash-1",
      },
    ]);
    expect(fakes.websocketConfigurations).toHaveLength(1);
    expect(fakes.providerConfigurations).toHaveLength(0);
    expect(fakes.providerAttach).not.toHaveBeenCalled();
    fakes.resolvePersistence?.();
    const session = await opening;

    expect(fakes.providerConfigurations).toHaveLength(1);
    expect(fakes.providerAttach).toHaveBeenCalledOnce();
    expect(fakes.providerConfigurations[0]).toMatchObject({
      document: session.document,
      name: "document/one",
    });
    expect(fakes.websocketConfigurations).toEqual([
      {
        maxDelay: 5_000,
        url: "wss://documents.example.test/collaboration",
      },
    ]);
    const token = fakes.providerConfigurations[0]?.token;
    expect(token).toBeTypeOf("function");
    await expect((token as () => Promise<string>)()).resolves.toBe(
      "credential-one",
    );
    await expect((token as () => Promise<string>)()).resolves.toBe(
      "credential-two",
    );
    expect(refreshCredential).toHaveBeenCalledOnce();
    expect(session.awareness).toEqual({ clientID: 1 });
    expect(session.user).toEqual({
      actorId: "actor/one",
      color: "#0f766e",
      name: "Human One",
    });

    const provider = providerCallbacks();
    provider.onSynced({ state: true });
    provider.onStateless({
      payload: JSON.stringify(envelope(session.document)),
    });
    expect(session.getSaveSnapshot().status).toBe("Saved");

    window.dispatchEvent(new Event("offline"));
    expect(session.getSaveSnapshot().status).toBe("Offline");
    // The socket survived the browser's offline blip, so no provider event
    // follows; the online event alone must restore the status.
    window.dispatchEvent(new Event("online"));
    expect(session.getSaveSnapshot().status).toBe("Saved");
    provider.onClose();
    expect(session.getSaveSnapshot().status).toBe("Offline");
    provider.onStatus({ status: "connected" });
    expect(session.getSaveSnapshot().status).toBe("Connecting");
    provider.onSynced({ state: true });
    expect(session.getSaveSnapshot().status).toBe("Saved");

    session.document.getText("content").insert(0, "blip ");
    window.dispatchEvent(new Event("offline"));
    expect(session.getSaveSnapshot().status).toBe("Offline pending");
    window.dispatchEvent(new Event("online"));
    expect(session.getSaveSnapshot().status).toBe("Local pending");
    provider.onStateless({
      payload: JSON.stringify(envelope(session.document, 2)),
    });
    expect(session.getSaveSnapshot().status).toBe("Saved");

    session.document.getText("content").insert(0, "local");
    expect(session.getSaveSnapshot().status).toBe("Local pending");
    provider.onStatus({ status: "disconnected" });
    expect(session.getSaveSnapshot().status).toBe("Offline pending");
    provider.onStatus({ status: "connected" });
    provider.onStateless({
      payload: JSON.stringify(envelope(session.document, 3)),
    });
    expect(session.getSaveSnapshot().status).toBe("Local pending");
    provider.onSynced({ state: true });
    expect(session.getSaveSnapshot().status).toBe("Saved");

    provider.onStateless({
      payload: JSON.stringify({
        code: "append_rejected",
        document_id: "document/one",
        type: "durability_failure",
      }),
    });
    expect(session.getSaveSnapshot()).toMatchObject({
      protocolError: "durable_save_failed",
      status: "Synced",
    });

    await session.destroy();
    expect(fakes.providerDestroy).toHaveBeenCalledOnce();
    expect(fakes.websocketDestroy).toHaveBeenCalledOnce();
    expect(fakes.persistenceDestroy).toHaveBeenCalledOnce();
  });

  it("repairs restored external media before attaching the sync provider", async () => {
    const opening = openRoomDocumentSession({
      readOnly: false,
      actorId: "actor-one",
      collaborationCredential: "credential",
      documentId: "document-one",
      runtimeUrl: "wss://documents.example.test/collaboration",
      schemaVersion: 1,
      stateHashVersion: 1,
      user: { actorId: "actor-one", color: "#000000", name: "One" },
    });
    const document = fakes.persistenceInputs[0]!.document;
    const group = new Y.XmlElement("blockGroup");
    const block = new Y.XmlElement("blockContainer");
    block.setAttribute("id", "pasted-image");
    const image = new Y.XmlElement("image");
    image.setAttribute("url", "https://example.test/image.png");
    block.insert(0, [image]);
    group.insert(0, [block]);
    document.getXmlFragment("prosemirror").insert(0, [group]);
    fakes.providerAttach.mockImplementationOnce(() => {
      expect(block.get(0)).toBeInstanceOf(Y.XmlElement);
      expect((block.get(0) as Y.XmlElement).nodeName).toBe("paragraph");
      expect(block.toJSON()).toContain("https://example.test/image.png");
    });
    fakes.resolvePersistence?.();
    const session = await opening;
    try {
      expect(fakes.providerAttach).toHaveBeenCalledOnce();
      expect(session.getSaveSnapshot().status).not.toBe("Saved");
    } finally {
      await session.destroy();
    }
  });

  it("closes the preconnected transport when local hydration fails", async () => {
    const opening = openRoomDocumentSession({
      readOnly: false,
      actorId: "actor/one",
      collaborationCredential: "credential",
      documentId: "doc",
      runtimeUrl: "wss://documents.example.test/collaboration",
      schemaVersion: 1,
      stateHashVersion: 1,
      user: { actorId: "actor/one", color: "#0f766e", name: "Human" },
    });
    fakes.rejectPersistence?.(new Error("local storage unavailable"));
    await expect(opening).rejects.toThrow("local storage unavailable");
    expect(fakes.websocketDestroy).toHaveBeenCalledOnce();
    expect(fakes.persistenceDestroy).toHaveBeenCalledOnce();
    expect(fakes.providerAttach).not.toHaveBeenCalled();
  });

  it("opens an incoming-only read session without IndexedDB", async () => {
    const session = await openRoomDocumentSession({
      readOnly: true,
      actorId: "actor/reader",
      collaborationCredential: "read-credential",
      documentId: "document/one",
      runtimeUrl: "wss://documents.example.test/collaboration",
      schemaVersion: 1,
      stateHashVersion: 1,
      user: {
        actorId: "actor/reader",
        color: "#0f766e",
        name: "Reader",
      },
    });

    expect(fakes.persistenceInputs).toHaveLength(0);
    expect(fakes.providerConfigurations).toHaveLength(1);
    expect(fakes.providerAttach).toHaveBeenCalledOnce();
    expect(fakes.websocketConfigurations).toEqual([
      {
        maxDelay: 5_000,
        url: "wss://documents.example.test/collaboration",
      },
    ]);
    expect(session.readOnly).toBe(true);
    const provider = providerCallbacks();
    provider.onStatus({ status: "connected" });
    provider.onSynced({ state: true });
    provider.onStateless({
      payload: JSON.stringify(envelope(session.document)),
    });
    expect(session.getSaveSnapshot()).toMatchObject({
      canEdit: false,
      status: "Saved",
    });

    session.document.getText("selection-mark").insert(0, "local-only");
    expect(session.getSaveSnapshot()).toMatchObject({
      canEdit: false,
      status: "Saved",
    });

    await session.destroy();
    expect(fakes.providerDestroy).toHaveBeenCalledOnce();
    expect(fakes.websocketDestroy).toHaveBeenCalledOnce();
    expect(fakes.persistenceDestroy).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "waits for the reconnected provider to resync before reporting Saved (readOnly=%s)",
    async (readOnly) => {
      const input = {
        actorId: "actor/one",
        collaborationCredential: "credential-one",
        documentId: "document/one",
        runtimeUrl: "wss://documents.example.test/collaboration",
        schemaVersion: 1,
        stateHashVersion: 1,
        user: { actorId: "actor/one", color: "#0f766e", name: "Human One" },
      };
      const opening = openRoomDocumentSession({ ...input, readOnly });
      fakes.resolvePersistence?.();
      const session = await opening;
      const provider = providerCallbacks();
      provider.onStatus({ status: "connected" });
      provider.onSynced({ state: true });
      provider.onStateless({
        payload: JSON.stringify(envelope(session.document)),
      });
      expect(session.getSaveSnapshot().status).toBe("Saved");

      // A Runtime restart closes the socket; the provider then reconnects and
      // replays its status before the new sync handshake has finished.
      provider.onClose();
      expect(session.getSaveSnapshot().status).toBe("Offline");
      provider.onStatus({ status: "connected" });
      provider.onStateless({
        payload: JSON.stringify(envelope(session.document)),
      });
      expect(session.getSaveSnapshot()).toMatchObject({
        canEdit: !readOnly,
        status: "Connecting",
      });
      provider.onSynced({ state: true });
      expect(session.getSaveSnapshot()).toMatchObject({
        canEdit: !readOnly,
        status: "Saved",
      });
      await session.destroy();
    },
  );

  it.each([false, true])(
    "resyncs after a forced close that bypasses the provider close handler (readOnly=%s)",
    async (readOnly) => {
      fakes.webSocketPolyfill = BlackHoleWebSocket;
      const input = {
        actorId: "actor/one",
        collaborationCredential: "credential-one",
        documentId: "document/one",
        runtimeUrl: "wss://documents.example.test/collaboration",
        schemaVersion: 1,
        stateHashVersion: 1,
        user: { actorId: "actor/one", color: "#0f766e", name: "Human One" },
      };
      const opening = openRoomDocumentSession({ ...input, readOnly });
      fakes.resolvePersistence?.();
      const session = await opening;
      try {
        const provider = fakes.realProviders[0]!;
        const websocket = fakes.realWebsockets[0]!;
        await vi.waitFor(() =>
          expect(BlackHoleWebSocket.instances).toHaveLength(1),
        );
        BlackHoleWebSocket.instances[0]!.open();
        await answerSyncStepOne(provider);
        provider.receiveStateless(JSON.stringify(envelope(session.document)));
        expect(session.getSaveSnapshot().status).toBe("Saved");

        // The third stale connection check closes without a socket close event.
        websocket.onClose({
          event: { code: 4408, reason: "forced" },
        });
        expect(session.getSaveSnapshot().status).toBe("Offline");
        await vi.waitFor(() =>
          expect(BlackHoleWebSocket.instances.length).toBeGreaterThan(1),
        );
        BlackHoleWebSocket.instances.at(-1)!.open();
        expect(session.getSaveSnapshot().status).toBe("Connecting");

        await answerSyncStepOne(provider);
        expect(session.getSaveSnapshot()).toMatchObject({
          canEdit: !readOnly,
          status: "Saved",
        });
      } finally {
        await session.destroy();
      }
    },
  );

  it("does not mark a clean session unsaved when closed during initial connect SyncStep1 handshake", async () => {
    fakes.webSocketPolyfill = BlackHoleWebSocket;
    const documentId = "document/handshake-initial-clean";
    const opening = openRoomDocumentSession({
      actorId: "actor/one",
      collaborationCredential: "credential-one",
      documentId,
      readOnly: false,
      runtimeUrl: "wss://documents.example.test/collaboration",
      schemaVersion: 1,
      stateHashVersion: 1,
      user: { actorId: "actor/one", color: "#0f766e", name: "Human One" },
    });
    fakes.resolvePersistence?.();
    const session = await opening;
    try {
      const provider = fakes.realProviders[0]!;
      await vi.waitFor(() =>
        expect(BlackHoleWebSocket.instances).toHaveLength(1),
      );
      BlackHoleWebSocket.instances[0]!.open();
      // Hocuspocus startSync() sends SyncStep1 and sets unsyncedChanges=1
      // before SyncStep2 or durability_ack arrive.
      await vi.waitFor(() => expect(provider.hasUnsyncedChanges).toBe(true));

      expect(session.getSaveSnapshot().status).toBe("Connecting");
      expect(hasUnsavedRoomDocumentChanges()).toBe(false);
      expect(getDocumentPersistenceSnapshot(documentId)).toMatchObject({
        closedWithUnsavedChanges: false,
        dirtyGeneration: 0,
        hasOpenUnsavedChanges: false,
      });
      expect(getMailCanvasPersistenceStatus(documentId)).toBe("saved");
    } finally {
      await session.destroy();
    }

    expect(hasUnsavedRoomDocumentChanges()).toBe(false);
    expect(getDocumentPersistenceSnapshot(documentId)).toMatchObject({
      closedWithUnsavedChanges: false,
      dirtyGeneration: 0,
      hasOpenUnsavedChanges: false,
    });
    expect(getMailCanvasPersistenceStatus(documentId)).toBe("saved");
  });

  it("locks a session that had a real local edit during initial connect SyncStep1 handshake", async () => {
    fakes.webSocketPolyfill = BlackHoleWebSocket;
    const documentId = "document/handshake-initial-dirty";
    const opening = openRoomDocumentSession({
      actorId: "actor/one",
      collaborationCredential: "credential-one",
      documentId,
      readOnly: false,
      runtimeUrl: "wss://documents.example.test/collaboration",
      schemaVersion: 1,
      stateHashVersion: 1,
      user: { actorId: "actor/one", color: "#0f766e", name: "Human One" },
    });
    fakes.resolvePersistence?.();
    const session = await opening;
    try {
      const provider = fakes.realProviders[0]!;
      await vi.waitFor(() =>
        expect(BlackHoleWebSocket.instances).toHaveLength(1),
      );
      BlackHoleWebSocket.instances[0]!.open();
      await vi.waitFor(() => expect(provider.hasUnsyncedChanges).toBe(true));

      session.document.getText("content").insert(0, "typed before sync");
      expect(hasUnsavedRoomDocumentChanges()).toBe(true);
    } finally {
      await session.destroy();
    }

    expect(getDocumentPersistenceSnapshot(documentId)).toMatchObject({
      closedWithUnsavedChanges: true,
      hasOpenUnsavedChanges: false,
    });
    expect(getMailCanvasPersistenceStatus(documentId)).toBe("unsaved_closed");
  });

  it("does not mark a clean saved session unsaved when closed during reconnect SyncStep1 handshake", async () => {
    fakes.webSocketPolyfill = BlackHoleWebSocket;
    const documentId = "document/handshake-reconnect-clean";
    const opening = openRoomDocumentSession({
      actorId: "actor/one",
      collaborationCredential: "credential-one",
      documentId,
      readOnly: false,
      runtimeUrl: "wss://documents.example.test/collaboration",
      schemaVersion: 1,
      stateHashVersion: 1,
      user: { actorId: "actor/one", color: "#0f766e", name: "Human One" },
    });
    fakes.resolvePersistence?.();
    const session = await opening;
    try {
      const provider = fakes.realProviders[0]!;
      const websocket = fakes.realWebsockets[0]!;
      await vi.waitFor(() =>
        expect(BlackHoleWebSocket.instances).toHaveLength(1),
      );
      BlackHoleWebSocket.instances[0]!.open();
      await answerSyncStepOne(provider);
      provider.receiveStateless(
        JSON.stringify(envelope(session.document, 1, documentId)),
      );
      expect(session.getSaveSnapshot().status).toBe("Saved");
      await Promise.resolve();

      websocket.onClose({ event: { code: 4408, reason: "forced" } });
      expect(session.getSaveSnapshot().status).toBe("Offline");
      expect(hasUnsavedRoomDocumentChanges()).toBe(false);

      await vi.waitFor(() =>
        expect(BlackHoleWebSocket.instances.length).toBeGreaterThan(1),
      );
      BlackHoleWebSocket.instances.at(-1)!.open();
      // Reconnect startSync() emits unsyncedChanges=1 while awaiting SyncStep2.
      await vi.waitFor(() => expect(provider.hasUnsyncedChanges).toBe(true));

      expect(session.getSaveSnapshot().status).toBe("Connecting");
      expect(hasUnsavedRoomDocumentChanges()).toBe(false);
    } finally {
      await session.destroy();
    }

    expect(getDocumentPersistenceSnapshot(documentId)).toMatchObject({
      closedWithUnsavedChanges: false,
      dirtyGeneration: 0,
      hasOpenUnsavedChanges: false,
      savedGeneration: 0,
    });
    expect(getMailCanvasPersistenceStatus(documentId)).toBe("saved");
  });

  it("does not resurrect unsaved state on reconnect after an earlier edit was durably saved", async () => {
    fakes.webSocketPolyfill = BlackHoleWebSocket;
    const documentId = "document/handshake-reconnect-after-saved-edit";
    const opening = openRoomDocumentSession({
      actorId: "actor/one",
      collaborationCredential: "credential-one",
      documentId,
      readOnly: false,
      runtimeUrl: "wss://documents.example.test/collaboration",
      schemaVersion: 1,
      stateHashVersion: 1,
      user: { actorId: "actor/one", color: "#0f766e", name: "Human One" },
    });
    fakes.resolvePersistence?.();
    const session = await opening;
    try {
      const provider = fakes.realProviders[0]!;
      const websocket = fakes.realWebsockets[0]!;
      await vi.waitFor(() =>
        expect(BlackHoleWebSocket.instances).toHaveLength(1),
      );
      BlackHoleWebSocket.instances[0]!.open();
      await answerSyncStepOne(provider);
      provider.receiveStateless(
        JSON.stringify(envelope(session.document, 1, documentId)),
      );
      expect(session.getSaveSnapshot().status).toBe("Saved");

      // Persist one earlier edit so #unacknowledgedLocalChanges must be
      // cleared once durably saved before the reconnect occurs.
      session.document.getText("content").insert(0, "saved earlier ");
      expect(hasUnsavedRoomDocumentChanges()).toBe(true);
      await Promise.resolve();
      provider.receiveStateless(
        JSON.stringify(envelope(session.document, 2, documentId)),
      );
      expect(session.getSaveSnapshot().status).toBe("Saved");
      expect(hasUnsavedRoomDocumentChanges()).toBe(false);
      await Promise.resolve();

      const savedBeforeReconnect = getDocumentPersistenceSnapshot(documentId);
      expect(savedBeforeReconnect.savedGeneration).toBeGreaterThan(
        savedBeforeReconnect.dirtyGeneration,
      );

      websocket.onClose({ event: { code: 4408, reason: "forced" } });
      expect(session.getSaveSnapshot().status).toBe("Offline");
      expect(hasUnsavedRoomDocumentChanges()).toBe(false);

      await vi.waitFor(() =>
        expect(BlackHoleWebSocket.instances.length).toBeGreaterThan(1),
      );
      BlackHoleWebSocket.instances.at(-1)!.open();
      await vi.waitFor(() => expect(provider.hasUnsyncedChanges).toBe(true));

      expect(session.getSaveSnapshot().status).toBe("Connecting");
      expect(hasUnsavedRoomDocumentChanges()).toBe(false);
    } finally {
      await session.destroy();
    }

    const afterClose = getDocumentPersistenceSnapshot(documentId);
    expect(afterClose.closedWithUnsavedChanges).toBe(false);
    expect(afterClose.hasOpenUnsavedChanges).toBe(false);
    expect(afterClose.dirtyGeneration).toBeLessThanOrEqual(
      afterClose.savedGeneration,
    );
  });

  it("keeps real edits locked across reconnect handshake and stale ACKs until a newer ACK arrives", async () => {
    fakes.webSocketPolyfill = BlackHoleWebSocket;
    const documentId = "document/handshake-reconnect-dirty";
    const opening = openRoomDocumentSession({
      actorId: "actor/one",
      collaborationCredential: "credential-one",
      documentId,
      readOnly: false,
      runtimeUrl: "wss://documents.example.test/collaboration",
      schemaVersion: 1,
      stateHashVersion: 1,
      user: { actorId: "actor/one", color: "#0f766e", name: "Human One" },
    });
    fakes.resolvePersistence?.();
    const session = await opening;
    try {
      const provider = fakes.realProviders[0]!;
      const websocket = fakes.realWebsockets[0]!;
      await vi.waitFor(() =>
        expect(BlackHoleWebSocket.instances).toHaveLength(1),
      );
      BlackHoleWebSocket.instances[0]!.open();
      await answerSyncStepOne(provider);
      const staleAck = envelope(session.document, 1, documentId);
      provider.receiveStateless(JSON.stringify(staleAck));
      expect(session.getSaveSnapshot().status).toBe("Saved");

      // Edit offline, then reconnect and receive only the stale ACK.
      websocket.onClose({ event: { code: 4408, reason: "forced" } });
      session.document.getText("content").insert(0, "unsaved offline edit");
      expect(session.getSaveSnapshot().status).toBe("Offline pending");
      expect(hasUnsavedRoomDocumentChanges()).toBe(true);

      await vi.waitFor(() =>
        expect(BlackHoleWebSocket.instances.length).toBeGreaterThan(1),
      );
      BlackHoleWebSocket.instances.at(-1)!.open();
      await vi.waitFor(() => expect(provider.hasUnsyncedChanges).toBe(true));
      provider.receiveStateless(JSON.stringify(staleAck));
      expect(session.getSaveSnapshot().status).toBe("Local pending");
      expect(hasUnsavedRoomDocumentChanges()).toBe(true);
    } finally {
      await session.destroy();
    }

    expect(getDocumentPersistenceSnapshot(documentId)).toMatchObject({
      closedWithUnsavedChanges: true,
      hasOpenUnsavedChanges: false,
    });
    expect(getMailCanvasPersistenceStatus(documentId)).toBe("unsaved_closed");
  });

  it.each(["insertion", "deletion"] as const)(
    "locks restored offline %s from IndexedDB across old ACKs until persisted",
    async (kind) => {
      fakes.webSocketPolyfill = BlackHoleWebSocket;
      const documentId = `document/restored-offline-${kind}`;
      const server = new Y.Doc();
      server.getText("content").insert(0, "keep delete");
      const oldAck = envelope(server, 14, documentId);
      const offline = new Y.Doc();
      Y.applyUpdate(offline, Y.encodeStateAsUpdate(server));
      if (kind === "insertion") {
        offline.getText("content").insert(11, " extra");
      } else {
        offline.getText("content").delete(5, 6);
      }

      const opening = openRoomDocumentSession({
        actorId: "actor/one",
        collaborationCredential: "credential-one",
        documentId,
        readOnly: false,
        runtimeUrl: "wss://documents.example.test/collaboration",
        schemaVersion: 1,
        stateHashVersion: 1,
        user: { actorId: "actor/one", color: "#0f766e", name: "Human One" },
      });
      const restoredDoc = fakes.persistenceInputs[0]!.document;
      Y.transact(
        restoredDoc,
        () => Y.applyUpdate(restoredDoc, Y.encodeStateAsUpdate(offline)),
        "indexeddb",
        false,
      );
      fakes.resolvePersistence?.();
      const session = await opening;
      try {
        const provider = fakes.realProviders[0]!;
        await vi.waitFor(() =>
          expect(BlackHoleWebSocket.instances).toHaveLength(1),
        );
        BlackHoleWebSocket.instances[0]!.open();
        await answerSyncStepOne(provider);
        provider.receiveStateless(JSON.stringify(oldAck));
        expect(session.getSaveSnapshot().status).toBe("Local pending");
        expect(hasUnsavedRoomDocumentChanges()).toBe(true);
      } finally {
        await session.destroy();
      }

      expect(getDocumentPersistenceSnapshot(documentId)).toMatchObject({
        closedWithUnsavedChanges: true,
        hasOpenUnsavedChanges: false,
      });
      expect(getMailCanvasPersistenceStatus(documentId)).toBe("unsaved_closed");

      // Reopen: old ACK must not unlock; only a matching newer ACK clears it.
      fakes.persistenceInputs.length = 0;
      fakes.realProviders.length = 0;
      BlackHoleWebSocket.instances.length = 0;
      const reopening = openRoomDocumentSession({
        actorId: "actor/one",
        collaborationCredential: "credential-one",
        documentId,
        readOnly: false,
        runtimeUrl: "wss://documents.example.test/collaboration",
        schemaVersion: 1,
        stateHashVersion: 1,
        user: { actorId: "actor/one", color: "#0f766e", name: "Human One" },
      });
      const reopenedDoc = fakes.persistenceInputs[0]!.document;
      Y.transact(
        reopenedDoc,
        () => Y.applyUpdate(reopenedDoc, Y.encodeStateAsUpdate(offline)),
        "indexeddb",
        false,
      );
      fakes.resolvePersistence?.();
      const reopened = await reopening;
      try {
        const provider = fakes.realProviders[0]!;
        await vi.waitFor(() =>
          expect(BlackHoleWebSocket.instances).toHaveLength(1),
        );
        BlackHoleWebSocket.instances[0]!.open();
        await answerSyncStepOne(provider);
        provider.receiveStateless(JSON.stringify(oldAck));
        expect(reopened.getSaveSnapshot().status).toBe("Local pending");
        expect(hasUnsavedRoomDocumentChanges()).toBe(true);

        Y.applyUpdate(server, Y.encodeStateAsUpdate(reopenedDoc));
        provider.receiveStateless(
          JSON.stringify(envelope(server, 15, documentId)),
        );
        expect(reopened.getSaveSnapshot().status).toBe("Saved");
        expect(hasUnsavedRoomDocumentChanges()).toBe(false);
        await vi.waitFor(() =>
          expect(getDocumentPersistenceSnapshot(documentId)).toMatchObject({
            closedWithUnsavedChanges: false,
            hasOpenUnsavedChanges: false,
          }),
        );
      } finally {
        await reopened.destroy();
        server.destroy();
        offline.destroy();
      }
    },
  );

  it("restores the closed edit even when IndexedDB still has the last saved version", async () => {
    const documentId = "dropped-update";
    const input = {
      actorId: "owner",
      documentId,
      collaborationCredential: "credential",
      readOnly: false,
      runtimeUrl: "wss://documents.example.test/collaboration",
      schemaVersion: 1,
      stateHashVersion: 1,
      user: { actorId: "owner", color: "#0f766e", name: "Owner" },
    };
    const opening = openRoomDocumentSession(input);
    fakes.resolvePersistence?.();
    const session = await opening;
    session.document.getText("draft").insert(0, "Original");
    const original = Y.encodeStateAsUpdate(session.document);
    const ack = JSON.stringify(envelope(session.document, 1, documentId));
    providerCallbacks().onSynced({ state: true });
    providerCallbacks().onStateless({ payload: ack });
    expect(session.getSaveSnapshot().status).toBe("Saved");
    await Promise.resolve();
    providerCallbacks().onClose();
    session.document.getText("draft").insert(0, "Edited ");
    await session.destroy();

    fakes.providerConfigurations.length = 0;
    const reopening = openRoomDocumentSession(input);
    Y.applyUpdate(fakes.persistenceInputs[1]!.document, original);
    fakes.resolvePersistence?.();
    const reopened = await reopening;
    try {
      const provider = providerCallbacks();
      provider.onSynced({ state: true });
      provider.onStateless({ payload: ack });
      expect(reopened.document.getText("draft").toJSON()).toBe(
        "Edited Original",
      );
      expect(reopened.getSaveSnapshot().status).toBe("Local pending");
      provider.onStateless({
        payload: JSON.stringify(envelope(reopened.document, 2, documentId)),
      });
      expect(reopened.getSaveSnapshot().status).toBe("Saved");
    } finally {
      await reopened.destroy();
    }
    expect(
      getDocumentPersistenceSnapshot(documentId).closedWithUnsavedChanges,
    ).toBe(false);
  });

  it("keeps offline edits locked across a cold restart when closed before the first ACK arrives", async () => {
    fakes.webSocketPolyfill = BlackHoleWebSocket;
    const documentId = "document/cold-start-unsaved-before-ack";
    const baseInput = {
      actorId: "actor/one",
      collaborationCredential: "credential-one",
      documentId,
      readOnly: false,
      runtimeUrl: "wss://documents.example.test/collaboration",
      schemaVersion: 1,
      stateHashVersion: 1,
      user: { actorId: "actor/one", color: "#0f766e", name: "Human One" },
    };

    // 1) Session 1 syncs, disconnects, writes an offline edit into IndexedDB,
    // and exits.
    const opening1 = openRoomDocumentSession(baseInput);
    fakes.resolvePersistence?.();
    const session1 = await opening1;
    let offlineSnapshot: Uint8Array;
    let oldAck: ReturnType<typeof envelope>;
    try {
      const provider = fakes.realProviders[0]!;
      const websocket = fakes.realWebsockets[0]!;
      await vi.waitFor(() =>
        expect(BlackHoleWebSocket.instances).toHaveLength(1),
      );
      BlackHoleWebSocket.instances[0]!.open();
      await answerSyncStepOne(provider);
      oldAck = envelope(session1.document, 1, documentId);
      provider.receiveStateless(JSON.stringify(oldAck));
      expect(session1.getSaveSnapshot().status).toBe("Saved");

      // The old tab must not schedule a reconnect across the simulated restart.
      websocket.disconnect();
      websocket.onClose({ event: { code: 4408, reason: "offline" } });
      session1.document.getText("content").insert(0, "offline before restart");
      offlineSnapshot = Y.encodeStateAsUpdate(session1.document);
    } finally {
      await session1.destroy();
    }

    // 2) Cold start: wipe in-memory module state (persistenceRecords empty)
    // while IndexedDB custom store + stored updates survive.
    vi.resetModules();
    fakes.persistenceInputs.length = 0;
    fakes.realProviders.length = 0;
    fakes.realWebsockets.length = 0;
    BlackHoleWebSocket.instances.length = 0;

    const freshCollab = await import("./room-document-collaboration");
    const freshLocalCopies = await import("./room-document-local-copies");
    const freshMail = await import("./canvas/canvas-mail-send");

    const opening2 = freshCollab.openRoomDocumentSession(baseInput);
    const restoredDoc = fakes.persistenceInputs[0]!.document;
    Y.transact(
      restoredDoc,
      () => Y.applyUpdate(restoredDoc, offlineSnapshot),
      "indexeddb",
      false,
    );
    fakes.resolvePersistence?.();
    const session2 = await opening2;
    try {
      const provider = fakes.realProviders[0]!;
      await vi.waitFor(() =>
        expect(BlackHoleWebSocket.instances).toHaveLength(1),
      );
      BlackHoleWebSocket.instances[0]!.open();
      await vi.waitFor(() => expect(provider.hasUnsyncedChanges).toBe(true));

      // Closed BEFORE SyncStep2 or any durability_ack arrives.
      expect(freshLocalCopies.hasUnsavedRoomDocumentChanges()).toBe(true);
      expect(freshMail.getMailCanvasPersistenceStatus(documentId)).toBe(
        "saving",
      );
    } finally {
      await session2.destroy();
    }

    expect(
      freshLocalCopies.getDocumentPersistenceSnapshot(documentId),
    ).toMatchObject({
      closedWithUnsavedChanges: true,
      hasOpenUnsavedChanges: false,
    });
    expect(freshMail.getMailCanvasPersistenceStatus(documentId)).toBe(
      "unsaved_closed",
    );

    // 3) Reopen: old ACK must not unlock; only a matching newer ACK confirms
    // the IndexedDB copy and unlocks Send.
    fakes.persistenceInputs.length = 0;
    fakes.realProviders.length = 0;
    BlackHoleWebSocket.instances.length = 0;
    const opening3 = freshCollab.openRoomDocumentSession(baseInput);
    const reopenedDoc = fakes.persistenceInputs[0]!.document;
    Y.transact(
      reopenedDoc,
      () => Y.applyUpdate(reopenedDoc, offlineSnapshot),
      "indexeddb",
      false,
    );
    fakes.resolvePersistence?.();
    const session3 = await opening3;
    try {
      const provider = fakes.realProviders[0]!;
      await vi.waitFor(() =>
        expect(BlackHoleWebSocket.instances).toHaveLength(1),
      );
      BlackHoleWebSocket.instances[0]!.open();
      await answerSyncStepOne(provider);
      provider.receiveStateless(JSON.stringify(oldAck));
      expect(session3.getSaveSnapshot().status).toBe("Local pending");
      expect(freshLocalCopies.hasUnsavedRoomDocumentChanges()).toBe(true);

      provider.receiveStateless(
        JSON.stringify(envelope(reopenedDoc, 2, documentId)),
      );
      expect(session3.getSaveSnapshot().status).toBe("Saved");
      expect(freshLocalCopies.hasUnsavedRoomDocumentChanges()).toBe(false);
    } finally {
      await session3.destroy();
    }

    expect(
      freshLocalCopies.getDocumentPersistenceSnapshot(documentId),
    ).toMatchObject({
      closedWithUnsavedChanges: false,
      hasOpenUnsavedChanges: false,
    });
  });

  it("does not lock a draft with saved history after a cold restart when closed before the first ACK arrives", async () => {
    fakes.webSocketPolyfill = BlackHoleWebSocket;
    const documentId = "document/cold-start-clean-history-before-ack";
    const baseInput = {
      actorId: "actor/one",
      collaborationCredential: "credential-one",
      documentId,
      readOnly: false,
      runtimeUrl: "wss://documents.example.test/collaboration",
      schemaVersion: 1,
      stateHashVersion: 1,
      user: { actorId: "actor/one", color: "#0f766e", name: "Human One" },
    };

    // 1) Session 1 edits and durably saves so IndexedDB holds history and the
    // matching checkpoint before exit.
    const opening1 = openRoomDocumentSession(baseInput);
    fakes.resolvePersistence?.();
    const session1 = await opening1;
    let savedSnapshot: Uint8Array;
    try {
      const provider = fakes.realProviders[0]!;
      await vi.waitFor(() =>
        expect(BlackHoleWebSocket.instances).toHaveLength(1),
      );
      BlackHoleWebSocket.instances[0]!.open();
      await answerSyncStepOne(provider);
      provider.receiveStateless(
        JSON.stringify(envelope(session1.document, 1, documentId)),
      );
      session1.document.getText("content").insert(0, "saved history");
      provider.receiveStateless(
        JSON.stringify(envelope(session1.document, 2, documentId)),
      );
      expect(session1.getSaveSnapshot().status).toBe("Saved");
      savedSnapshot = Y.encodeStateAsUpdate(session1.document);
    } finally {
      await session1.destroy();
    }

    // 2) Cold start with empty in-memory state, restoring saved IndexedDB
    // history, and closing during SyncStep1 before the first ACK arrives.
    vi.resetModules();
    fakes.persistenceInputs.length = 0;
    fakes.realProviders.length = 0;
    fakes.realWebsockets.length = 0;
    BlackHoleWebSocket.instances.length = 0;

    const freshCollab = await import("./room-document-collaboration");
    const freshLocalCopies = await import("./room-document-local-copies");
    const freshMail = await import("./canvas/canvas-mail-send");

    const opening2 = freshCollab.openRoomDocumentSession(baseInput);
    const restoredDoc = fakes.persistenceInputs[0]!.document;
    Y.transact(
      restoredDoc,
      () => Y.applyUpdate(restoredDoc, savedSnapshot),
      "indexeddb",
      false,
    );
    fakes.resolvePersistence?.();
    const session2 = await opening2;
    try {
      const provider = fakes.realProviders[0]!;
      await vi.waitFor(() =>
        expect(BlackHoleWebSocket.instances).toHaveLength(1),
      );
      BlackHoleWebSocket.instances[0]!.open();
      await vi.waitFor(() => expect(provider.hasUnsyncedChanges).toBe(true));

      expect(session2.getSaveSnapshot().status).toBe("Connecting");
      expect(freshLocalCopies.hasUnsavedRoomDocumentChanges()).toBe(false);
      expect(freshMail.getMailCanvasPersistenceStatus(documentId)).toBe(
        "saved",
      );
    } finally {
      await session2.destroy();
    }

    expect(
      freshLocalCopies.getDocumentPersistenceSnapshot(documentId),
    ).toMatchObject({
      closedWithUnsavedChanges: false,
      dirtyGeneration: 0,
      hasOpenUnsavedChanges: false,
    });
    expect(freshMail.getMailCanvasPersistenceStatus(documentId)).toBe("saved");
  });
});

// Plays the Runtime's replies to the SyncStep1 the provider sends on open:
// SyncStep2 sets `synced`, and SyncStatus acknowledges the pending sync.
async function answerSyncStepOne(provider: HocuspocusProvider) {
  await vi.waitFor(() => expect(provider.hasUnsyncedChanges).toBe(true));
  provider.synced = true;
  provider.decrementUnsyncedChanges();
}

function providerCallbacks() {
  const configuration = fakes.providerConfigurations[0];
  if (configuration === undefined) {
    throw new Error("Expected one Hocuspocus provider configuration");
  }
  return configuration as {
    onAuthenticationFailed(input: { reason: string }): void;
    onClose(): void;
    onStateless(input: { payload: string }): void;
    onStatus(input: { status: string }): void;
    onSynced(input: { state: boolean }): void;
  };
}

function envelope(
  document: Y.Doc,
  persistedSequence = 1,
  documentId = "document/one",
) {
  return {
    type: "durability_ack",
    delete_set_hash: fingerprintRoomDocumentDeletes(document),
    head: {
      document_id: documentId,
      persisted_seq: persistedSequence,
      schema_version: 1,
      state_hash: fingerprintRoomDocumentState(document),
      state_hash_version: 1,
      state_vector: Buffer.from(Y.encodeStateVector(document)).toString(
        "base64",
      ),
    },
  };
}
