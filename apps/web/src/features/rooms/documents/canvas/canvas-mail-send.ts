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
import {
  type DocumentPersistenceSnapshot,
  getDocumentPersistenceSnapshot,
  matchesDocumentCopyScope,
  probePersistedDocumentUnsavedChanges,
  subscribeDocumentPersistence,
} from "../room-document-local-copies";
import { canvasMessages } from "./canvas.messages";
import { mailCanvasAppName } from "./canvas-targets";

export type MailCanvasState = components["schemas"]["MailCanvasState"];

export type MailCanvasPersistenceStatus =
  | "check_failed"
  | "checking"
  | "saved"
  | "saving"
  | "unsaved_closed"
  | "digest_failed";

function hasPendingEdits(snapshot: DocumentPersistenceSnapshot) {
  return (
    snapshot.hasOpenUnsavedChanges ||
    snapshot.closedWithUnsavedChanges ||
    snapshot.dirtyGeneration > snapshot.savedGeneration
  );
}

function digestKey(documentId: string, snapshot: DocumentPersistenceSnapshot) {
  return [
    ...mailKey(documentId),
    "digest",
    snapshot.epoch,
    snapshot.savedGeneration,
  ] as const;
}

export function getMailCanvasPersistenceStatus(
  documentId: string,
  actorIds?: readonly string[],
  queries?: QueryClient,
): MailCanvasPersistenceStatus {
  const collab = getDocumentPersistenceSnapshot(documentId);
  if (!matchesDocumentCopyScope(collab, actorIds)) return "checking";
  if (collab.checkFailed) return "check_failed";
  if (actorIds !== undefined && !collab.persistedCopyChecked) return "checking";
  if (collab.hasOpenUnsavedChanges) return "saving";
  if (collab.closedWithUnsavedChanges) return "unsaved_closed";
  if (collab.dirtyGeneration > collab.savedGeneration) return "saving";
  if (collab.savedGeneration === 0) {
    return collab.persistedCopyChecked ? "saved" : "checking";
  }
  const digest = queries?.getQueryState(digestKey(documentId, collab));
  if (digest?.status === "success" && digest.data === true) return "saved";
  return digest?.status === "error" && digest.fetchStatus === "idle"
    ? "digest_failed"
    : "saving";
}

function mailKey(documentId: string) {
  return ["teamhub", "mail-canvas", documentId] as const;
}

// Delivery is final even if a different reader or a delayed POST still sees a draft.
function mergeMail(
  previous: MailCanvasState | undefined,
  next: MailCanvasState,
) {
  return previous?.status === "sent" ||
    (previous?.status === "declined" && next.status !== "sent")
    ? previous
    : next;
}

const inFlight = new Set<MailCanvasState["status"]>([
  "queued",
  "uploading",
  "sending",
]);

function readMail(
  client: TeamHubClient,
  documentId: string,
  signal: AbortSignal,
) {
  return teamHubData(
    client.api.GET("/v0/documents/{documentId}/mail", {
      params: { path: { documentId } },
      signal,
    }),
  );
}

/** Local email and delivery status; editing never contacts Gmail. */
export function mailCanvasQueryOptions(
  client: TeamHubClient,
  documentId: string,
) {
  return queryOptions({
    queryKey: mailKey(documentId),
    queryFn: async ({ signal, client: queries, queryKey }) => {
      const next = await readMail(client, documentId, signal);
      return mergeMail(queries.getQueryData<MailCanvasState>(queryKey), next);
    },
    // The email's latest content may still be rendering right after an edit.
    retry: (failures, error) =>
      failures < 5 && error instanceof TeamHubError && error.status === 503,
    retryDelay: 500,
    refetchInterval: (query) =>
      query.state.data && inFlight.has(query.state.data.status) ? 1_500 : false,
  });
}

/** What a delivery in progress is doing; undefined once none is. */
function progressText(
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
export function useMailCanvasDigestSync(
  client: TeamHubClient,
  documentId: string,
) {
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
  const { epoch, savedGeneration } = collab;
  const mail = mailCanvasQueryOptions(client, documentId);
  // The sidebar and card share one fetch per durable save. A later edit or
  // account change must retire the response before it can replace the card.
  const digest = useQuery({
    queryKey: digestKey(documentId, collab),
    enabled: savedGeneration > 0 && !hasPendingEdits(collab),
    staleTime: Infinity,
    retry: mail.retry,
    retryDelay: mail.retryDelay,
    retryOnMount: false,
    refetchOnWindowFocus: false,
    notifyOnChangeProps: ["status", "fetchStatus"],
    queryFn: async ({ signal }) => {
      const current = () => {
        const now = getDocumentPersistenceSnapshot(documentId);
        return (
          !signal.aborted &&
          now.epoch === epoch &&
          now.savedGeneration === savedGeneration &&
          !hasPendingEdits(now)
        );
      };
      // Retire reads that predate the save. A later focus refresh or poll
      // also reads the saved revision and owns the newer delivery status.
      const queryKey = mail.queryKey;
      const updates = () =>
        queryClient.getQueryState(queryKey)?.dataUpdateCount ?? 0;
      await queryClient.cancelQueries({ queryKey, exact: true });
      if (!current()) return false;
      const start = updates();
      let state: MailCanvasState;
      try {
        state = await readMail(client, documentId, signal);
      } catch (error) {
        if (current() && updates() !== start) return true;
        throw error;
      }
      if (!current()) return false;
      // Join an outstanding read without initiating a third GET.
      if (queryClient.isFetching({ queryKey, exact: true })) {
        await queryClient.fetchQuery(mail);
        return current();
      }
      if (updates() === start)
        queryClient.setQueryData(queryKey, (previous) =>
          mergeMail(previous, state),
        );
      return true;
    },
  });
  return { epoch, retryDigest: digest.refetch };
}

export function useMailCanvasSend(client: TeamHubClient, documentId: string) {
  const t = useT();
  const queryClient = useQueryClient();
  const { epoch, retryDigest } = useMailCanvasDigestSync(client, documentId);
  const identity = useQuery(teamHubIdentityQueryOptions(client));
  const connections = useQuery(externalConnectionsQueryOptions(client));
  const mail = useQuery(mailCanvasQueryOptions(client, documentId));
  const actorIds = useMemo(
    () => identity.data?.actors.map((actor) => actor.id) ?? [],
    [identity.data?.actors],
  );
  const persistenceStatus = getMailCanvasPersistenceStatus(
    documentId,
    actorIds,
    queryClient,
  );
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
  const checkCopy = useCallback(
    (fresh: boolean) => {
      if (!actorIds.length) return Promise.resolve(true);
      return probePersistedDocumentUnsavedChanges({
        actorIds,
        documentId,
        fresh,
      }).catch(() => true); // The document snapshot exposes the failure for Retry.
    },
    [actorIds, documentId],
  );
  useEffect(() => {
    if (!needsLocalCopyCheck) return;
    void checkCopy(false);
    const onFocus = () => void checkCopy(true);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [checkCopy, epoch, needsLocalCopyCheck]);
  const retryRefresh = () => {
    if (persistenceStatus === "check_failed") {
      void checkCopy(true);
      return;
    }
    void retryDigest();
  };
  const queryKey = mailKey(documentId);
  // Logout removes this query. Even a new account reading the same document
  // gets a different cache entry and cannot inherit the old request's result.
  const owner = () => queryClient.getQueryCache().find({ queryKey });
  const mutation = useMutation({
    onMutate: () => {
      const query = owner();
      return { query, updates: query?.state.dataUpdateCount };
    },
    mutationFn: async (action: "send" | "decline") => {
      if (action === "decline")
        return teamHubData(
          client.api.POST("/v0/documents/{documentId}/mail/decline", {
            params: { path: { documentId } },
          }),
        );
      if (!account)
        throw new Error(
          translate(canvasMessages.connectMailBeforeSending, { app }),
        );
      if (!mail.data)
        throw new Error(translate(canvasMessages.emailStillLoading));
      // Recheck storage even if this tab never lost focus. Never send a
      // different revision or use a different account after the async read.
      if (
        (await checkCopy(true)) ||
        getMailCanvasPersistenceStatus(documentId, actorIds, queryClient) !==
          "saved"
      )
        return;
      if (
        queryClient.getQueryData(
          teamHubIdentityQueryOptions(client).queryKey,
        ) !== identity.data ||
        queryClient.getQueryData(
          externalConnectionsQueryOptions(client).queryKey,
        ) !== connections.data ||
        queryClient.getQueryData(mailKey(documentId)) !== mail.data
      )
        throw new Error(translate(canvasMessages.emailChanged));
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
    onSettled: async (state, error, _action, original) => {
      const query = original?.query;
      if (!query || owner() !== query) return;
      if (error)
        return queryClient.invalidateQueries({ queryKey, exact: true });
      if (!state) return;
      await queryClient.cancelQueries({ queryKey });
      if (owner() !== query) return;
      // A delayed enqueue response cannot identify which attempt a later
      // delivery read describes. Ask TeamHub instead of rewinding the card.
      if (
        inFlight.has(state.status) &&
        query.state.dataUpdateCount !== original.updates
      ) {
        const previous = queryClient.getQueryData<MailCanvasState>(queryKey);
        if (previous?.status === "sent" || previous?.status === "declined")
          return;
        return queryClient.invalidateQueries({ queryKey, exact: true });
      }
      queryClient.setQueryData<MailCanvasState>(queryKey, (previous) =>
        mergeMail(previous, state),
      );
    },
  });
  const declining = mutation.isPending && mutation.variables === "decline";
  const busy =
    (mutation.isPending && !declining) ||
    (status !== undefined && inFlight.has(status));
  const problem = mutation.error
    ? mutation.error instanceof TeamHubError && mutation.error.status === 409
      ? mutation.error.message || t(canvasMessages.emailChanged)
      : mutation.error.message
    : status === "failed"
      ? mail.data?.error
      : undefined;
  const canEdit = mail.data?.can_edit === true;
  const canSend =
    needsLocalCopyCheck &&
    saved &&
    mail.isSuccess &&
    !mail.isError &&
    account !== undefined &&
    Boolean(mail.data?.subject.trim()) &&
    Boolean(mail.data?.to.trim());
  const showRefreshError =
    !busy &&
    !(!account && connections.isSuccess) &&
    (persistenceStatus === "digest_failed" ||
      persistenceStatus === "check_failed");
  const note = busy
    ? (progressText(status ?? "queued", app, t) ?? t(canvasMessages.preparing))
    : !account && connections.isSuccess
      ? t(canvasMessages.connectMailToSend, { app })
      : persistenceStatus === "unsaved_closed"
        ? t(canvasMessages.unsavedEditsReopen)
        : showRefreshError
          ? t(
              persistenceStatus === "check_failed"
                ? canvasMessages.draftCheckFailed
                : canvasMessages.digestRefreshFailed,
            )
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
    decline: () => mutation.mutate("decline"),
    declining,
    refreshFailed: showRefreshError,
    mail: mail.data,
    note,
    problem: busy ? undefined : problem,
    retryRefresh,
    send: () => mutation.mutate("send"),
    status,
  };
}
