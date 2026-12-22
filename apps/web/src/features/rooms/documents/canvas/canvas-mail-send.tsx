import type { components } from "@linger/wire-contracts/teamhub-public/types";
import {
  type QueryClient,
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";

import { externalConnectionsQueryOptions } from "@/features/apps/connected-apps-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { translate, type Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { teamHubIdentityQueryOptions } from "../../room-queries";
import type { RoomDocumentEditor } from "../room-document-comment-schema";
import {
  getDocumentPersistenceSnapshot,
  isPersistedCopyCheckedForActors,
  probePersistedDocumentUnsavedChanges,
  subscribeDocumentPersistence,
} from "../room-document-local-copies";
import { type CanvasDocument, canvasText } from "./canvas-document";
import { canvasMessages } from "./canvas.messages";
import { mailCanvasAppName } from "./canvas-targets";

export type MailCanvasState = components["schemas"]["MailCanvasState"];

export type MailCanvasPersistenceStatus =
  | "checking"
  | "saved"
  | "saving"
  | "unsaved_closed"
  | "digest_failed";

interface MailDigestRecord {
  confirmedGeneration: number;
  epoch: number;
  failedGeneration: number | undefined;
  inFlightGeneration: number | undefined;
}

const mailDigestRecords = new Map<string, MailDigestRecord>();
const mailDigestListeners = new Map<string, Set<() => void>>();

function notifyMailDigest(documentId: string) {
  const listeners = mailDigestListeners.get(documentId);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

function subscribeMailDigest(documentId: string, listener: () => void) {
  let listeners = mailDigestListeners.get(documentId);
  if (!listeners) {
    listeners = new Set();
    mailDigestListeners.set(documentId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = mailDigestListeners.get(documentId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) mailDigestListeners.delete(documentId);
  };
}

function isGenerationStillCurrent(
  documentId: string,
  expectedEpoch: number,
  expectedSavedGeneration: number,
): boolean {
  const current = getDocumentPersistenceSnapshot(documentId);
  return (
    current.epoch === expectedEpoch &&
    current.savedGeneration === expectedSavedGeneration &&
    current.dirtyGeneration <= expectedSavedGeneration &&
    !current.hasOpenUnsavedChanges &&
    !current.closedWithUnsavedChanges
  );
}

async function fetchMailCanvasStateWithRetry(
  client: TeamHubClient,
  documentId: string,
  shouldContinue: () => boolean,
): Promise<MailCanvasState> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await teamHubData(
        client.api.GET("/v0/documents/{documentId}/mail", {
          params: { path: { documentId } },
        }),
      );
    } catch (error) {
      if (
        attempt >= 5 ||
        !(error instanceof TeamHubError && error.status === 503) ||
        !shouldContinue()
      ) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (!shouldContinue()) throw error;
    }
  }
}

/**
 * Refreshes the mail summary/digest for the exact saved collaboration
 * generation. Any newer edit, early close, or local-copy deletion invalidates
 * in-flight responses so a stale digest can never overwrite cache or unlock
 * Send.
 */
function ensureMailCanvasDigestFresh(
  client: TeamHubClient,
  queryClient: QueryClient,
  documentId: string,
  options?: { forceRetry?: boolean },
): void {
  const collab = getDocumentPersistenceSnapshot(documentId);
  if (
    collab.savedGeneration === 0 ||
    collab.hasOpenUnsavedChanges ||
    collab.closedWithUnsavedChanges ||
    collab.dirtyGeneration > collab.savedGeneration
  ) {
    return;
  }
  const targetEpoch = collab.epoch;
  const targetGen = collab.savedGeneration;
  let record = mailDigestRecords.get(documentId);
  if (record && record.epoch !== targetEpoch) {
    record = undefined;
    mailDigestRecords.delete(documentId);
  }
  if (!record) {
    record = {
      confirmedGeneration: 0,
      epoch: targetEpoch,
      failedGeneration: undefined,
      inFlightGeneration: undefined,
    };
    mailDigestRecords.set(documentId, record);
  }
  if (record.confirmedGeneration >= targetGen) return;
  if (record.inFlightGeneration === targetGen) return;
  if (!options?.forceRetry && record.failedGeneration === targetGen) return;

  record.inFlightGeneration = targetGen;
  if (record.failedGeneration === targetGen) {
    record.failedGeneration = undefined;
  }
  notifyMailDigest(documentId);

  void fetchMailCanvasStateWithRetry(client, documentId, () =>
    isGenerationStillCurrent(documentId, targetEpoch, targetGen),
  ).then(
    async (freshState) => {
      const clearInFlight = () => {
        const latestRecord = mailDigestRecords.get(documentId);
        if (
          latestRecord &&
          latestRecord.epoch === targetEpoch &&
          latestRecord.inFlightGeneration === targetGen
        ) {
          latestRecord.inFlightGeneration = undefined;
        }
      };
      if (!isGenerationStillCurrent(documentId, targetEpoch, targetGen)) {
        clearInFlight();
        // Never touch or delete records belonging to a newer epoch/generation.
        return;
      }
      if (!freshState) {
        clearInFlight();
        const latestRecord = mailDigestRecords.get(documentId);
        if (latestRecord && latestRecord.epoch === targetEpoch) {
          latestRecord.failedGeneration = targetGen;
        }
        notifyMailDigest(documentId);
        return;
      }
      // Cancel any older ordinary query on the same key before writing the
      // confirmed digest so a late background GET cannot overwrite it.
      await queryClient.cancelQueries({
        exact: true,
        queryKey: ["mail-canvas", documentId],
      });
      clearInFlight();
      if (!isGenerationStillCurrent(documentId, targetEpoch, targetGen)) {
        return;
      }
      queryClient.setQueryData(["mail-canvas", documentId], freshState);
      const confirmedRecord = mailDigestRecords.get(documentId);
      if (confirmedRecord && confirmedRecord.epoch === targetEpoch) {
        confirmedRecord.confirmedGeneration = Math.max(
          confirmedRecord.confirmedGeneration,
          targetGen,
        );
        if (confirmedRecord.failedGeneration === targetGen) {
          confirmedRecord.failedGeneration = undefined;
        }
      }
      notifyMailDigest(documentId);
    },
    () => {
      const latestRecord = mailDigestRecords.get(documentId);
      if (
        latestRecord &&
        latestRecord.epoch === targetEpoch &&
        latestRecord.inFlightGeneration === targetGen
      ) {
        latestRecord.inFlightGeneration = undefined;
      }
      if (isGenerationStillCurrent(documentId, targetEpoch, targetGen)) {
        if (latestRecord && latestRecord.epoch === targetEpoch) {
          latestRecord.failedGeneration = targetGen;
        }
        notifyMailDigest(documentId);
      }
    },
  );
}

/** Derives mail-canvas persistence status from collaboration + digest version. */
export function getMailCanvasPersistenceStatus(
  documentId: string,
  actorIds?: readonly string[],
): MailCanvasPersistenceStatus {
  const collab = getDocumentPersistenceSnapshot(documentId);
  if (
    actorIds !== undefined &&
    !isPersistedCopyCheckedForActors(collab, actorIds)
  ) {
    return "checking";
  }
  if (collab.hasOpenUnsavedChanges) return "saving";
  if (collab.closedWithUnsavedChanges) return "unsaved_closed";
  if (collab.dirtyGeneration > collab.savedGeneration) return "saving";
  if (collab.savedGeneration === 0) {
    return collab.persistedCopyChecked ? "saved" : "checking";
  }
  const record = mailDigestRecords.get(documentId);
  if (record && record.epoch === collab.epoch) {
    if (record.confirmedGeneration >= collab.savedGeneration) return "saved";
    if (
      record.failedGeneration === collab.savedGeneration &&
      record.inFlightGeneration !== collab.savedGeneration
    ) {
      return "digest_failed";
    }
  }
  return "saving";
}

const inFlight = new Set<MailCanvasState["status"]>([
  "queued",
  "uploading",
  "sending",
]);

/** Local email and delivery status; editing never contacts Gmail. */
export function mailCanvasQueryOptions(
  client: TeamHubClient,
  documentId: string,
) {
  return queryOptions({
    queryKey: ["mail-canvas", documentId],
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/documents/{documentId}/mail", {
          params: { path: { documentId } },
        }),
      ),
    // The email's latest content may still be rendering right after an edit.
    retry: (failures, error) =>
      failures < 5 && error instanceof TeamHubError && error.status === 503,
    retryDelay: 500,
    refetchInterval: (query) =>
      query.state.data && inFlight.has(query.state.data.status) ? 1_500 : false,
  });
}

/** What a delivery in progress is doing; undefined once none is. */
export function progressText(
  status: MailCanvasState["status"],
  app: string,
  t: Translate,
): string | undefined {
  switch (status) {
    case "queued":
      return t(canvasMessages.preparing);
    case "uploading":
      return t(canvasMessages.uploadingToMail, { app });
    case "sending":
      return t(canvasMessages.sending);
    default:
      return undefined;
  }
}

/**
 * Triggers a version-bound digest refresh whenever the collaboration layer
 * records a new durable save for a mail canvas.
 */
function useMailCanvasDigestSync(client: TeamHubClient, documentId: string) {
  const queryClient = useQueryClient();
  const collab = useSyncExternalStore(
    useCallback(
      (onStoreChange) =>
        subscribeDocumentPersistence(documentId, onStoreChange),
      [documentId],
    ),
    () => getDocumentPersistenceSnapshot(documentId),
    () => getDocumentPersistenceSnapshot(documentId),
  );
  useEffect(() => {
    ensureMailCanvasDigestFresh(client, queryClient, documentId);
  }, [client, collab, documentId, queryClient]);
  return collab;
}

/**
 * Reads durability state for a mail canvas from the document collaboration
 * layer and its version-matched mail digest record.
 */
export function useMailCanvasPersistenceStatus(
  documentId: string,
): MailCanvasPersistenceStatus {
  return useSyncExternalStore(
    useCallback(
      (onStoreChange) => {
        const unsubDoc = subscribeDocumentPersistence(
          documentId,
          onStoreChange,
        );
        const unsubDigest = subscribeMailDigest(documentId, onStoreChange);
        return () => {
          unsubDoc();
          unsubDigest();
        };
      },
      [documentId],
    ),
    () => getMailCanvasPersistenceStatus(documentId),
    () => "checking",
  );
}

/**
 * Sending a gmail canvas: what is saved in Linger is uploaded to Gmail and
 * sent only when `send` runs, so the Human sends exactly what they see.
 * `persistence` comes from the document collaboration layer + versioned mail
 * digest check so closing an editor before durable save or receiving an older
 * digest response never re-enables Send with a stale digest.
 */
export function useMailCanvasSend(
  client: TeamHubClient,
  documentId: string,
  persistence: MailCanvasPersistenceStatus | boolean,
) {
  const t = useT();
  const queryClient = useQueryClient();
  const collab = useMailCanvasDigestSync(client, documentId);
  const identity = useQuery(teamHubIdentityQueryOptions(client));
  const connections = useQuery(externalConnectionsQueryOptions(client));
  const mail = useQuery(mailCanvasQueryOptions(client, documentId));
  const actorIds = useMemo(
    () =>
      identity.data
        ? [...new Set(identity.data.actors.map((actor) => actor.id))].sort()
        : undefined,
    [identity.data],
  );
  const actorIdsKey = actorIds ? actorIds.join(",") : "";
  const persistenceStatus: MailCanvasPersistenceStatus =
    typeof persistence === "boolean"
      ? persistence
        ? "saved"
        : "saving"
      : !isPersistedCopyCheckedForActors(collab, actorIds ?? [])
        ? "checking"
        : persistence;
  const saved = persistenceStatus === "saved";
  // A canvas sends from an account of its own mail app; an older TeamHub
  // names no target and only has Gmail canvases.
  const target = mail.data?.target ?? "gmail";
  const app = mailCanvasAppName(target);
  const accounts =
    connections.data?.connections.filter(
      (connection) =>
        connection.provider === target && connection.status === "active",
    ) ?? [];
  const [chosen, setChosen] = useState<string>();
  const account =
    accounts.find((connection) => connection.id === chosen) ?? accounts[0];
  const status = mail.data?.status;
  const needsLocalCopyCheck =
    mail.data?.can_edit === true &&
    (status === "draft" || status === "failed" || status === "unknown");
  useEffect(() => {
    if (!needsLocalCopyCheck || actorIdsKey === "") return;
    void probePersistedDocumentUnsavedChanges({
      actorIds: actorIdsKey.split(","),
      documentId,
    }).catch(() => undefined);
  }, [
    actorIdsKey,
    collab.checkedActorKey,
    collab.epoch,
    collab.persistedCopyChecked,
    collab.sessionActorId,
    documentId,
    needsLocalCopyCheck,
  ]);
  const refresh = useCallback(
    () =>
      void queryClient.invalidateQueries({
        queryKey: ["mail-canvas", documentId],
      }),
    [documentId, queryClient],
  );
  const retryDigestRefresh = useCallback(() => {
    ensureMailCanvasDigestFresh(client, queryClient, documentId, {
      forceRetry: true,
    });
  }, [client, documentId, queryClient]);
  const mutation = useMutation({
    mutationFn: async () => {
      if (!account)
        throw new Error(
          translate(canvasMessages.connectMailBeforeSending, { app }),
        );
      if (!mail.data)
        throw new Error(translate(canvasMessages.emailStillLoading));
      // The digest of the email as this card last showed it: if anything
      // changed since, TeamHub refuses and the card shows the new version.
      return teamHubData(
        client.api.POST("/v0/documents/{documentId}/mail", {
          params: { path: { documentId } },
          body: {
            connection_id: account.id,
            request_id: crypto.randomUUID(),
            source_digest: mail.data.source_digest,
          },
        }),
      );
    },
    onError: refresh,
    onSuccess: (state) =>
      queryClient.setQueryData(["mail-canvas", documentId], state),
  });
  const decline = useMutation({
    mutationFn: () =>
      teamHubData(
        client.api.POST("/v0/documents/{documentId}/mail/decline", {
          params: { path: { documentId } },
        }),
      ),
    onError: refresh,
    onSuccess: (state) =>
      queryClient.setQueryData(["mail-canvas", documentId], state),
  });
  const busy =
    mutation.isPending || (status !== undefined && inFlight.has(status));
  const problem = mutation.error
    ? mutation.error instanceof TeamHubError && mutation.error.status === 409
      ? mutation.error.message || t(canvasMessages.emailChanged)
      : mutation.error.message
    : decline.error
      ? decline.error.message
      : status === "failed"
        ? mail.data?.error
        : undefined;
  const canEdit = mail.data?.can_edit === true;
  const canSend =
    canEdit &&
    saved &&
    mail.isSuccess &&
    !mail.isError &&
    account !== undefined &&
    Boolean(mail.data?.subject.trim()) &&
    Boolean(mail.data?.to.trim()) &&
    (status === "draft" || status === "failed" || status === "unknown");
  const showDigestRefreshError =
    !busy &&
    !(!account && connections.isSuccess) &&
    persistenceStatus === "digest_failed";
  const note = busy
    ? (progressText(status ?? "queued", app, t) ?? t(canvasMessages.preparing))
    : !account && connections.isSuccess
      ? t(canvasMessages.connectMailToSend, { app })
      : persistenceStatus === "unsaved_closed"
        ? t(canvasMessages.unsavedEditsReopen)
        : showDigestRefreshError
          ? t(canvasMessages.digestRefreshFailed)
          : persistenceStatus === "saving"
            ? t(canvasMessages.saving)
            : undefined;
  return {
    account,
    accounts,
    app,
    busy,
    canEdit,
    canSend,
    choose: setChosen,
    decline: () => decline.mutate(),
    declining: decline.isPending,
    digestRefreshFailed: showDigestRefreshError,
    mail: mail.data,
    note,
    problem: busy ? undefined : problem,
    /** Ask for the latest digest after the editor saved a change. */
    refresh,
    /** Retry fetching the saved mail digest only; never triggers Send. */
    retryDigestRefresh,
    send: () => mutation.mutate(),
    status,
  };
}

/**
 * Records a delivery in the canvas header, so Agents and other readers see
 * the email went out and the editor turns read-only. Shows nothing: Send
 * lives on the email's card in the chat.
 */
export function CanvasMailSentSync({
  canvas,
  client,
  documentId,
  editable,
  editor,
}: {
  canvas: CanvasDocument;
  client: TeamHubClient;
  documentId: string;
  editable: boolean;
  editor: RoomDocumentEditor;
}) {
  const status = useQuery(mailCanvasQueryOptions(client, documentId)).data
    ?.status;
  useEffect(() => {
    if (status !== "sent" || canvas.status === "sent" || !editable) return;
    editor.updateBlock(canvas.blockId, {
      content: canvasText({
        ...canvas,
        fields: { ...canvas.fields, status: "sent" },
      }),
    });
  }, [canvas, editable, editor, status]);
  return null;
}

/**
 * Keeps the `mail-canvas` query synced to durable saves recorded by the real
 * document collaboration session even if the chat timeline card is scrolled
 * away while the side-panel editor is open.
 */
export function MailCanvasSaveSync({
  client,
  documentId,
}: {
  client: TeamHubClient;
  documentId: string;
}) {
  useMailCanvasDigestSync(client, documentId);
  return null;
}
