import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";

import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { RoomDocumentEditor } from "../room-document-comment-schema";
import { type CanvasDocument, canvasText } from "./canvas-document";
import {
  mailCanvasQueryOptions,
  useMailCanvasDigestSync,
} from "./canvas-mail-send";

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
