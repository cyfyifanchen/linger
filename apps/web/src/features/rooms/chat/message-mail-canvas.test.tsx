import {
  focusManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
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

function pendingRead() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { pending, release };
}

function saveDraft(documentId: string, actorId: string) {
  act(() => {
    let dirty = true;
    const session = registerOpenDocumentSession({
      actorId,
      documentId,
      hasUnsavedChanges: () => dirty,
      close: async () => undefined,
    });
    dirty = false;
    session.reportSaveState({ saved: true, durableSequence: 2 });
    session.unregister();
  });
}

it.each(["unknown", "queued", "sent"] as const)(
  "keeps a newer %s delivery when a save refresh finishes after focus",
  async (status) => {
    const documentId = "focus-" + status;
    const { runtime, client, key, send } = await showDraft(documentId);
    const saved = { ...draft, source_digest: "saved" };
    const { pending, release } = pendingRead();
    const read = vi
      .fn()
      .mockReturnValueOnce(pending.then(() => saved))
      .mockReturnValue({ ...saved, status });
    runtime.server.on("GET", "/v0/documents/{documentId}/mail", read);
    saveDraft(documentId, runtime.seed.identity.actors[0]!.id);
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    expect(send).toBeDisabled();
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      focusManager.setFocused(undefined);
    });
    await waitFor(() =>
      expect(client.getQueryData(key)).toMatchObject({ status }),
    );
    await act(async () => release());
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(client.getQueryData(key)).toMatchObject({ status });
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    if (status === "unknown") {
      expect(
        await screen.findByRole("button", { name: "Send again" }),
      ).toBeEnabled();
    }
  },
);

it("waits for the newer delivery read even when the earlier save read finishes first", async () => {
  const documentId = "pending-delivery";
  const { runtime, client, key, send } = await showDraft(documentId);
  const save = pendingRead();
  const delivery = pendingRead();
  const read = vi
    .fn()
    .mockReturnValueOnce(
      save.pending.then(() => ({ ...draft, subject: "Older" })),
    )
    .mockReturnValueOnce(
      delivery.pending.then(() => ({ ...draft, status: "unknown" })),
    );
  runtime.server.on("GET", "/v0/documents/{documentId}/mail", read);
  saveDraft(documentId, runtime.seed.identity.actors[0]!.id);
  await waitFor(() => expect(read).toHaveBeenCalledOnce());
  void client.refetchQueries({ queryKey: key, exact: true });
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  await act(async () => save.release());
  expect(send).toBeDisabled();
  expect(screen.queryByText("Older")).toBeNull();
  await act(async () => delivery.release());
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Send again" })).toBeEnabled(),
  );
  expect(read).toHaveBeenCalledTimes(2);
});

it.each(["save", "background"])(
  "keeps a decline when an older %s read resolves",
  async (origin) => {
    const documentId = "decline-" + origin;
    const { runtime, client, key, send } = await showDraft(documentId);
    const { pending, release } = pendingRead();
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
      saveDraft(documentId, runtime.seed.identity.actors[0]!.id);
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

it.each(["logout", "switch", "sent", "unknown"])(
  "ignores a late queued response after %s",
  async (action) => {
    const { runtime, client, key, send, unmount } = await showDraft(
      "late-" + action,
    );
    const { pending, release } = pendingRead();
    const post = vi.fn(async () => {
      await pending;
      return { ...draft, status: "queued" };
    });
    runtime.server.on("POST", "/v0/documents/{documentId}/mail", post);
    fireEvent.click(send);
    await waitFor(() => expect(post).toHaveBeenCalledOnce());
    if (action === "logout" || action === "switch") {
      unmount();
      clearTeamHubQueries(client);
    }
    const next =
      action === "sent" || action === "unknown"
        ? { ...draft, status: action }
        : action === "switch"
          ? { ...draft, can_edit: false, subject: "New session" }
          : undefined;
    if (next) {
      runtime.server.on("GET", "/v0/documents/{documentId}/mail", () => next);
      client.setQueryData(key, next);
    }
    release();
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(client.getQueryData(key)).toEqual(next);
  },
);
