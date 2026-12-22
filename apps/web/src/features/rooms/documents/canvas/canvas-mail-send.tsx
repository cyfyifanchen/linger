import type { components } from "@linger/wire-contracts/teamhub-public/types";
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { externalConnectionsQueryOptions } from "@/features/apps/connected-apps-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { translate, type Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import type { RoomDocumentCollaborationSession } from "../room-document-collaboration";
import type { RoomDocumentEditor } from "../room-document-comment-schema";
import {
  beginDocumentDigestRefresh,
  documentNeedsDigestRefresh,
  getDocumentPersistenceStatus,
  registerOpenDocumentSession,
  reportOpenDocumentSaveState,
  subscribeDocumentPersistence,
  type DocumentPersistenceStatus,
} from "../room-document-local-copies";
import { type CanvasDocument, canvasText } from "./canvas-document";
import { canvasMessages } from "./canvas.messages";
import { mailCanvasAppName } from "./canvas-targets";

export type MailCanvasState = components["schemas"]["MailCanvasState"];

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
 * Sending a gmail canvas: what is saved in Linger is uploaded to Gmail and
 * sent only when `send` runs, so the Human sends exactly what they see.
 * `persistence` comes from the document collaboration layer so closing an
 * editor before durable save never re-enables Send with a stale digest.
 */
export function useMailCanvasSend(
  client: TeamHubClient,
  documentId: string,
  persistence: DocumentPersistenceStatus | boolean,
) {
  const t = useT();
  const queryClient = useQueryClient();
  const connections = useQuery(externalConnectionsQueryOptions(client));
  const mail = useQuery(mailCanvasQueryOptions(client, documentId));
  const persistenceStatus: DocumentPersistenceStatus =
    typeof persistence === "boolean"
      ? persistence
        ? "saved"
        : "saving"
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
  const refresh = useCallback(
    () =>
      void queryClient.invalidateQueries({
        queryKey: ["mail-canvas", documentId],
      }),
    [documentId, queryClient],
  );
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
    account !== undefined &&
    Boolean(mail.data?.subject.trim()) &&
    Boolean(mail.data?.to.trim()) &&
    (status === "draft" || status === "failed" || status === "unknown");
  const note = busy
    ? (progressText(status ?? "queued", app, t) ?? t(canvasMessages.preparing))
    : !account && connections.isSuccess
      ? t(canvasMessages.connectMailToSend, { app })
      : persistenceStatus === "unsaved_closed"
        ? t(canvasMessages.unsavedEditsReopen)
        : !saved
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
    mail: mail.data,
    note,
    problem: busy ? undefined : problem,
    /** Ask for the latest digest after the editor saved a change. */
    refresh,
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
 * Reads durability state for a mail canvas from the document collaboration
 * layer, including pending digest refreshes and edits left unpersisted when
 * a sidebar editor closed early.
 */
export function useMailCanvasPersistenceStatus(
  documentId: string,
): DocumentPersistenceStatus {
  return useSyncExternalStore(
    useCallback(
      (onStoreChange) =>
        subscribeDocumentPersistence(documentId, onStoreChange),
      [documentId],
    ),
    () => getDocumentPersistenceStatus(documentId),
    () => "saved",
  );
}

/**
 * Bridges a mounted mail-canvas collaboration session to the `mail-canvas`
 * React Query cache: reports live save state to the collaboration persistence
 * registry (preserving unpersisted state across unmounts) and refreshes the
 * mail summary once edits become durable so subject, recipients, and
 * `source_digest` stay current before Send re-enables.
 */
export function MailCanvasSaveSync({
  documentId,
  session,
}: {
  documentId: string;
  session: RoomDocumentCollaborationSession;
}) {
  const queryClient = useQueryClient();
  const save = useSyncExternalStore(
    session.subscribeSaveState,
    session.getSaveSnapshot,
    session.getSaveSnapshot,
  );
  const saved = save.status === "Saved" && save.protocolError === undefined;
  const sequence = save.durableSequence;
  const syncedSequenceRef = useRef<number | undefined>(undefined);
  const hasUnsavedEditRef = useRef(false);
  const savedRef = useRef(saved);
  useLayoutEffect(() => {
    savedRef.current = saved;
  }, [saved]);

  useEffect(() => {
    const unregister = registerOpenDocumentSession({
      actorId: session.user?.actorId ?? "",
      close: async () => undefined,
      documentId,
      hasUnsavedChanges: () => hasUnsavedEditRef.current && !savedRef.current,
      isSaved: () => savedRef.current,
      readOnly: session.readOnly,
    });
    return () => {
      const closedWithUnsavedChanges =
        !session.readOnly && hasUnsavedEditRef.current && !savedRef.current;
      syncedSequenceRef.current = undefined;
      hasUnsavedEditRef.current = false;
      unregister({ closedWithUnsavedChanges });
    };
  }, [documentId, session]);

  useEffect(() => {
    if (!saved) {
      hasUnsavedEditRef.current = true;
      reportOpenDocumentSaveState(documentId, {
        hasUnsavedChanges: true,
        saved: false,
      });
      return;
    }
    const sequenceChanged =
      sequence !== undefined &&
      syncedSequenceRef.current !== undefined &&
      syncedSequenceRef.current !== sequence;
    if (sequence !== undefined) {
      syncedSequenceRef.current = sequence;
    }
    if (
      !sequenceChanged &&
      !hasUnsavedEditRef.current &&
      !documentNeedsDigestRefresh(documentId)
    ) {
      reportOpenDocumentSaveState(documentId, {
        hasUnsavedChanges: false,
        saved: true,
      });
      return;
    }
    hasUnsavedEditRef.current = false;
    // Hold Send until the mail summary/digest refresh finishes — never cancel
    // the refresh lock if the sidebar closes while the fetch is in flight.
    const finishRefresh = beginDocumentDigestRefresh(documentId);
    reportOpenDocumentSaveState(documentId, {
      hasUnsavedChanges: false,
      saved: true,
    });
    void queryClient
      .refetchQueries({ queryKey: ["mail-canvas", documentId] })
      .then(
        () => {
          const state = queryClient.getQueryState(["mail-canvas", documentId]);
          finishRefresh(state?.status !== "error");
        },
        () => finishRefresh(false),
      );
  }, [documentId, queryClient, saved, sequence]);

  return null;
}
