import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { registerOpenDocumentSession } from "../documents/room-document-local-copies";
import { clearTeamHubQueries } from "../room-queries";
import { MessageMailCanvas } from "./message-mail-canvas";

const draft = {
  status: "draft",
  can_edit: true,
  source_digest: "original",
  subject: "Invitation",
  to: "alice@example.test",
};

async function showDraft(documentId: string) {
  const runtime = createTestTeamHubRuntime();
  const client = new QueryClient();
  const key = ["teamhub", "mail-canvas", documentId];
  runtime.server.on("GET", "/v0/documents/{documentId}/mail", () => draft);
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MessageMailCanvas
          documentId={documentId}
          fallback={null}
          onOpen={vi.fn()}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  const send = await screen.findByRole("button", { name: "Send" });
  await waitFor(() => expect(send).toBeEnabled());
  return { client, key, runtime, send, unmount };
}

it.each(["save", "background"])(
  "keeps a decline when an older %s read resolves",
  async (origin) => {
    const documentId = "decline-" + origin;
    const { runtime, client, key, send } = await showDraft(documentId);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = vi.fn(async () => {
      await pending;
      return { ...draft, source_digest: "older" };
    });
    runtime.server.on("GET", "/v0/documents/{documentId}/mail", read);
    runtime.server.on(
      "POST",
      "/v0/documents/{documentId}/mail/decline",
      () => ({ ...draft, status: "declined" }),
    );

    if (origin === "save") {
      act(() => {
        let dirty = true;
        const session = registerOpenDocumentSession({
          actorId: runtime.seed.identity.actors[0]!.id,
          documentId,
          hasUnsavedChanges: () => dirty,
          close: async () => undefined,
        });
        dirty = false;
        session.reportSaveState({ saved: true, durableSequence: 2 });
        session.unregister();
      });
      expect(send).toBeDisabled();
    } else {
      void client.refetchQueries({ queryKey: key });
    }
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Don't send" }));
    expect(await screen.findByText("Not sent")).toBeVisible();
    await act(async () => release());
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(client.getQueryData(key)).toMatchObject({ status: "declined" });
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
  },
);

it.each(["logout", "switch", "sent"])(
  "ignores a late queued response after %s",
  async (action) => {
    const { runtime, client, key, send, unmount } = await showDraft(
      "late-" + action,
    );
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const post = vi.fn(async () => {
      await pending;
      return { ...draft, status: "queued" };
    });
    runtime.server.on("POST", "/v0/documents/{documentId}/mail", post);
    fireEvent.click(send);
    await waitFor(() => expect(post).toHaveBeenCalledOnce());
    if (action !== "sent") {
      unmount();
      clearTeamHubQueries(client);
    }
    const next =
      action === "sent"
        ? { ...draft, status: "sent" }
        : action === "switch"
          ? { ...draft, can_edit: false, subject: "New session" }
          : undefined;
    if (next) client.setQueryData(key, next);
    release();
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(client.getQueryData(key)).toEqual(next);
  },
);
