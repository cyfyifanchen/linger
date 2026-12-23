import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { IndexeddbPersistence } from "y-indexeddb";
import * as Y from "yjs";
import { documentCopyStamp } from "@/features/rooms/documents/room-document-save-tracker";
import { defineGlobalProperty } from "@/test/global-properties";
import {
  showDocument,
  seedRoomDocument,
  seedNativeDocument,
  seedRoomUpload,
} from "@/test/document-scenarios";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { getMailCanvasPersistenceStatus } from "../documents/canvas/canvas-mail-send";
import { MailCanvasSaveSync } from "../documents/canvas/canvas-mail-sync";
import {
  deleteRoomDocumentLocalCopies,
  registerOpenDocumentSession,
  ROOM_DOCUMENT_LOCAL_ACK_KEY,
  roomDocumentLocalCopyName,
} from "../documents/room-document-local-copies";
import { teamHubIdentityQueryKey } from "../room-queries";
import { writeRoomComposerDraft } from "../room-drafts";
import * as documentRoutePreload from "../documents/document-route-preload";
import { roomMessageSender } from "./room-message-sender";
import { browserRoomMessageOutbox } from "./room-message-outbox";
import {
  renderRoomChat,
  createTestStorage,
  appendCommittedMessage,
  message,
  testQueryClient,
  createTestTeamHubRuntime,
  readShareableDocuments,
  queriesTo,
  listRoomMessages,
  openPanelTab,
} from "./room-chat.fixtures";

beforeEach(() => {
  defineGlobalProperty(window, "localStorage", {
    configurable: true,
    value: createTestStorage(),
  });
});

describe("Room Chat", () => {
  beforeEach(async () => {
    openPanelTab.mockReset();
    await browserRoomMessageOutbox.clearAccount("account-jenny");
  });

  it("renders the declared Message, Mention, and previewable Document response", async () => {
    const runtime = createTestTeamHubRuntime();

    const file = new File(
      ["# Launch Plan\n\nReady for review."],
      "launch-plan.md",
      { type: "text/markdown" },
    );
    const document = await seedRoomUpload(runtime, "launch-plan", {
      file,
      representationFormat: "markdown",
    });
    const composition = roomMessageSender(runtime.client);
    vi.spyOn(composition, "stageAttachment").mockResolvedValue(undefined);
    const result = message("message-declared-attachment", "@Codex");
    result.segments = [
      {
        type: "reference",
        content: "@Codex",
        target: "actor-codex",
        target_type: "agent",
      },
    ];
    const create = vi
      .spyOn(composition, "createMessage")
      .mockResolvedValueOnce({
        message: result,
        presentation: {
          mentions: [
            {
              id: "actor-codex",
              display_name: "Codex",
              kind: "agent",
              tenant_id: "tenant-northstar",
            },
          ],
          attachments: [
            {
              id: document.id,
              document: { id: document.id, title: document.title },
              available: true,
              filename: file.name,
              mediaType: file.type,
              sizeBytes: file.size,
            },
          ],
        },
      });

    const router = await renderRoomChat(runtime, testQueryClient());

    const editor = await screen.findByLabelText("Message Room");
    fireEvent.change(editor, { target: { value: "@Cod" } });
    fireEvent.click(await screen.findByRole("option", { name: /Codex/ }));
    fireEvent.change(screen.getByLabelText("Choose message attachments"), {
      target: {
        files: [
          new File(["# Launch Plan\n\nReady for review."], "launch-plan.md", {
            type: "text/markdown",
          }),
        ],
      },
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Send message" }),
      ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(
      () =>
        expect(
          screen.getByRole("button", { name: "Preview launch-plan.md" }),
        ).toBeVisible(),
      { timeout: 10_000 },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Preview launch-plan.md" }),
    );
    await waitFor(() =>
      expect(openPanelTab).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "file",
          title: "launch-plan.md",
        }),
      ),
    );
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/rooms/room-all/chat",
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "@Codex" }));
    await waitFor(() =>
      expect(openPanelTab).toHaveBeenCalledWith({
        actorId: "actor-codex",
        kind: "agentInfo",
        title: "Codex",
      }),
    );
    expect(router.state.location.search).toBe("");
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId: "room-all",
        attachments: [expect.objectContaining({ file: expect.any(File) })],
        mentions: [expect.objectContaining({ id: "actor-codex" })],
      }),
    );
  });

  it("opens the current Document from a historical file card without leaving Chat", async () => {
    const runtime = createTestTeamHubRuntime();

    const document = await seedRoomUpload(
      runtime,
      "room-chat-context-document-1",
      {
        file: new File(["context"], "conversation-context.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
    );
    const contextMessage: TeamHubMessage = {
      ...message(
        "message-voice-context",
        "@AnotherMe summarize the discussion so far.",
      ),
      segments: [
        {
          content: "@AnotherMe summarize the discussion so far.\n",
          type: "text",
        },
        {
          content: "conversation-context.md",
          document_id: document.id,
          document_version_id: "historical-version",
          type: "file",
        },
      ],
    };
    const queryClient = testQueryClient();
    const router = await renderRoomChat(runtime, queryClient);
    await screen.findByText(/Reviewed the checklist/);
    appendCommittedMessage(queryClient, contextMessage);

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Preview conversation-context.md",
      }),
    );

    await waitFor(() =>
      expect(openPanelTab).toHaveBeenCalledWith({
        documentId: document.id,
        kind: "file",
        title: "conversation-context.md",
        previewCurrentVersion: true,
      }),
    );
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/rooms/room-all/chat",
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("opens a delivered native Document card without pinning a Version", async () => {
    const runtime = createTestTeamHubRuntime();

    const document = seedRoomDocument(runtime, "room-chat-native-card");
    const delivered: TeamHubMessage = {
      ...message("message-native-card", "notes.md"),
      segments: [
        {
          content: "notes.md",
          document_id: document.id,
          presentation: "card",
          type: "document",
        },
      ],
    };
    const queryClient = testQueryClient();
    await renderRoomChat(runtime, queryClient);
    await screen.findByText(/Reviewed the checklist/);
    appendCommittedMessage(queryClient, delivered);

    fireEvent.click(
      await screen.findByRole("button", { name: `Open ${document.title}` }),
    );

    await waitFor(() =>
      expect(openPanelTab).toHaveBeenCalledWith({
        documentId: document.id,
        kind: "file",
        title: "notes.md",
      }),
    );
  });

  it("shows a gmail canvas as the email, with subject, recipients and Send", async () => {
    const runtime = createTestTeamHubRuntime();
    const document = seedRoomDocument(runtime, "room-chat-mail-canvas");
    runtime.server.on("GET", "/v0/documents/{documentId}/mail", () => ({
      source_digest: `sha256:${"0".repeat(64)}`,
      can_edit: true,
      status: "draft" as const,
      subject: "Updated invitation",
      to: "lisa@acme.com",
    }));
    // A second Gmail account: Send says which one it sends from.
    const [gmail] = runtime.seed.externalSources.connections.filter(
      (connection) => connection.provider === "gmail",
    );
    runtime.seed.externalSources.connections.push({
      ...gmail!,
      id: "external-connection-gmail-work",
      identity_label: "jenny@work.test",
    });
    let sentFrom: unknown;
    runtime.server.on("POST", "/v0/documents/{documentId}/mail", ({ body }) => {
      sentFrom = body;
      return {
        can_edit: true,
        source_digest: `sha256:${"0".repeat(64)}`,
        status: "queued" as const,
        subject: "Updated invitation",
        to: "lisa@acme.com",
      };
    });
    const queryClient = testQueryClient();
    await renderRoomChat(runtime, queryClient);
    await screen.findByText(/Reviewed the checklist/);
    appendCommittedMessage(queryClient, {
      ...message("message-mail-canvas", "Invitation"),
      segments: [
        {
          content: "Invitation",
          document_id: document.id,
          presentation: "canvas",
          type: "document",
        },
      ],
    });

    const email = await screen.findByRole("region", { name: "Email" });
    expect(email).toHaveTextContent("Updated invitation");
    const subjectButton = within(email).getByRole("button", {
      name: "Updated invitation",
    });
    expect(subjectButton).toHaveClass("truncate");
    expect(subjectButton).toHaveAttribute("title", "Updated invitation");
    const recipients = within(email).getByText("To lisa@acme.com");
    expect(email.closest(".room-message-card")).toHaveClass("has-wide-card");
    expect(recipients).toHaveClass("truncate");
    expect(recipients).toHaveAttribute("title", "To lisa@acme.com");
    // Trailing badge shares the top title row while the subtitle spans full width beneath.
    const titleRow = email.querySelector(".card-hero-title-row");
    expect(titleRow).not.toBeNull();
    expect(
      within(titleRow as HTMLElement).getByRole("button", {
        name: "Edit draft",
      }),
    ).toBeVisible();
    expect(
      within(titleRow as HTMLElement).queryByText("To lisa@acme.com"),
    ).toBeNull();
    const actions = within(email).getByRole("group", {
      name: "Approval actions",
    });
    expect(actions).toHaveClass("card-actions");
    expect(actions.children).toHaveLength(2);
    expect(within(actions).getByRole("button", { name: "Send" })).toBeVisible();
    expect(
      within(actions).getByRole("button", { name: "Don't send" }),
    ).toBeVisible();
    expect(
      await within(email).findByRole("combobox", { name: "Send from" }),
    ).toHaveTextContent("jenny@linger.test");
    expect(
      within(email).queryByRole("button", { name: /expand|collapse/i }),
    ).toBeNull();
    expect(
      within(email).queryByRole("button", { name: "Open in side panel" }),
    ).toBeNull();
    fireEvent.click(within(email).getByRole("button", { name: "Edit draft" }));
    await waitFor(() =>
      expect(openPanelTab).toHaveBeenCalledWith(
        expect.objectContaining({ documentId: document.id, kind: "file" }),
      ),
    );
    openPanelTab.mockClear();
    fireEvent.click(
      within(email).getByRole("button", { name: "Updated invitation" }),
    );
    await waitFor(() =>
      expect(openPanelTab).toHaveBeenCalledWith(
        expect.objectContaining({ documentId: document.id, kind: "file" }),
      ),
    );

    runtime.server.on(
      "POST",
      "/v0/documents/{documentId}/mail/decline",
      () => ({
        can_edit: true,
        source_digest: `sha256:${"0".repeat(64)}`,
        status: "declined" as const,
        subject: "Updated invitation",
        to: "lisa@acme.com",
      }),
    );
    fireEvent.click(within(email).getByRole("button", { name: "Don't send" }));
    expect(await within(email).findByText("Not sent")).toBeVisible();
    expect(within(email).queryByRole("button", { name: "Send" })).toBeNull();
    expect(sentFrom).toBeUndefined();
  });

  it("sends the digest the card showed, and hides the actions from members who cannot edit", async () => {
    const runtime = createTestTeamHubRuntime();
    const document = seedRoomDocument(runtime, "room-chat-mail-readonly");
    const shown = `sha256:${"1".repeat(64)}`;
    let canEdit = true;
    runtime.server.on("GET", "/v0/documents/{documentId}/mail", () => ({
      can_edit: canEdit,
      source_digest: shown,
      status: "draft" as const,
      subject: "Pricing",
      to: "lisa@acme.com",
    }));
    let posted: { source_digest?: string } | undefined;
    runtime.server.on("POST", "/v0/documents/{documentId}/mail", ({ body }) => {
      posted = body as { source_digest?: string };
      return {
        can_edit: true,
        source_digest: shown,
        status: "sent" as const,
        subject: "Pricing",
        to: "lisa@acme.com",
      };
    });
    const queryClient = testQueryClient();
    await renderRoomChat(runtime, queryClient);
    await screen.findByText(/Reviewed the checklist/);
    appendCommittedMessage(queryClient, {
      ...message("message-mail-readonly", "Pricing"),
      segments: [
        {
          content: "Pricing",
          document_id: document.id,
          presentation: "canvas",
          type: "document",
        },
      ],
    });
    const email = await screen.findByRole("region", { name: "Email" });
    const send = await within(email).findByRole("button", { name: "Send" });
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);
    expect(await within(email).findByText("Sent")).toBeVisible();
    expect(posted?.source_digest).toBe(shown);

    canEdit = false;
    await queryClient.resetQueries({
      queryKey: ["teamhub", "mail-canvas", document.id],
    });
    await waitFor(() =>
      expect(
        within(email).queryByRole("button", { name: "Don't send" }),
      ).toBeNull(),
    );
  });

  it("holds Send while a side-panel edit is saving and refreshes the mail summary once durable", async () => {
    const runtime = createTestTeamHubRuntime();
    const document = seedRoomDocument(runtime, "room-chat-mail-sidebar-sync");
    const firstDigest = `sha256:${"a".repeat(64)}`;
    const secondDigest = `sha256:${"b".repeat(64)}`;
    let mailState = {
      can_edit: true,
      source_digest: firstDigest,
      status: "draft" as const,
      subject: "Draft v1",
      to: "alice@acme.com",
    };
    runtime.server.on(
      "GET",
      "/v0/documents/{documentId}/mail",
      () => mailState,
    );
    let posted: { source_digest?: string } | undefined;
    runtime.server.on("POST", "/v0/documents/{documentId}/mail", ({ body }) => {
      posted = body as { source_digest?: string };
      return { ...mailState, status: "sent" as const };
    });

    const queryClient = testQueryClient();
    await renderRoomChat(runtime, queryClient);
    await screen.findByText(/Reviewed the checklist/);
    appendCommittedMessage(queryClient, {
      ...message("message-mail-sync", "Draft v1"),
      segments: [
        {
          content: "Draft v1",
          document_id: document.id,
          presentation: "canvas",
          type: "document",
        },
      ],
    });

    const email = await screen.findByRole("region", { name: "Email" });
    const send = await within(email).findByRole("button", { name: "Send" });
    await waitFor(() => expect(send).toBeEnabled());

    let hasUnsaved = false;
    const session = registerOpenDocumentSession({
      actorId: "actor-1",
      close: async () => undefined,
      documentId: document.id,
      hasUnsavedChanges: () => hasUnsaved,
      readOnly: false,
    });
    const sidebar = render(
      <QueryClientProvider client={queryClient}>
        <MailCanvasSaveSync client={runtime.client} documentId={document.id} />
      </QueryClientProvider>,
    );

    act(() => {
      hasUnsaved = true;
      session.reportSaveState({
        durableSequence: 1,
        saved: false,
      });
    });
    await waitFor(() => expect(send).toBeDisabled());
    expect(within(email).getByRole("status")).toHaveTextContent("Saving");

    mailState = {
      can_edit: true,
      source_digest: secondDigest,
      status: "draft" as const,
      subject: "Draft v2",
      to: "bob@acme.com",
    };
    act(() => {
      hasUnsaved = false;
      session.reportSaveState({
        durableSequence: 2,
        saved: true,
      });
    });

    await waitFor(() => {
      expect(email).toHaveTextContent("Draft v2");
      expect(email).toHaveTextContent("To bob@acme.com");
      expect(send).toBeEnabled();
    });

    fireEvent.click(send);
    expect(await within(email).findByText("Sent")).toBeVisible();
    expect(posted?.source_digest).toBe(secondDigest);
    session.unregister();
    sidebar.unmount();
  });

  it("keeps Send disabled when the mail sidebar closes with unsaved local edits until reopened and saved", async () => {
    const runtime = createTestTeamHubRuntime();
    const document = seedRoomDocument(runtime, "room-chat-mail-early-close");
    const firstDigest = `sha256:${"3".repeat(64)}`;
    const secondDigest = `sha256:${"4".repeat(64)}`;
    let mailState = {
      can_edit: true,
      source_digest: firstDigest,
      status: "draft" as const,
      subject: "Draft v1",
      to: "alice@acme.com",
    };
    runtime.server.on(
      "GET",
      "/v0/documents/{documentId}/mail",
      () => mailState,
    );
    let posted: { source_digest?: string } | undefined;
    runtime.server.on("POST", "/v0/documents/{documentId}/mail", ({ body }) => {
      posted = body as { source_digest?: string };
      return { ...mailState, status: "sent" as const };
    });

    const queryClient = testQueryClient();
    await renderRoomChat(runtime, queryClient);
    await screen.findByText(/Reviewed the checklist/);
    appendCommittedMessage(queryClient, {
      ...message("message-mail-early-close", "Draft v1"),
      segments: [
        {
          content: "Draft v1",
          document_id: document.id,
          presentation: "canvas",
          type: "document",
        },
      ],
    });

    const email = await screen.findByRole("region", { name: "Email" });
    const send = await within(email).findByRole("button", { name: "Send" });
    await waitFor(() => expect(send).toBeEnabled());

    let hasUnsaved = false;
    const session1 = registerOpenDocumentSession({
      actorId: "actor-1",
      close: async () => undefined,
      documentId: document.id,
      hasUnsavedChanges: () => hasUnsaved,
      readOnly: false,
    });
    const sidebar1 = render(
      <QueryClientProvider client={queryClient}>
        <MailCanvasSaveSync client={runtime.client} documentId={document.id} />
      </QueryClientProvider>,
    );

    // Edit enters Local pending -> Send disables.
    act(() => {
      hasUnsaved = true;
      session1.reportSaveState({
        durableSequence: 1,
        saved: false,
      });
    });
    await waitFor(() => expect(send).toBeDisabled());

    // Closing the sidebar BEFORE durable save MUST NOT re-enable Send with stale v1.
    act(() => {
      session1.unregister();
    });
    sidebar1.unmount();
    expect(send).toBeDisabled();
    expect(within(email).getByRole("status")).toHaveTextContent(
      "Unsaved changes — reopen draft to finish saving",
    );
    expect(posted).toBeUndefined();

    // Reopening the sidebar, saving durably, and refreshing v2 re-enables Send with v2 digest.
    mailState = {
      can_edit: true,
      source_digest: secondDigest,
      status: "draft" as const,
      subject: "Draft v2",
      to: "alice@acme.com",
    };
    hasUnsaved = false;
    const session2 = registerOpenDocumentSession({
      actorId: "actor-1",
      close: async () => undefined,
      documentId: document.id,
      hasUnsavedChanges: () => hasUnsaved,
      readOnly: false,
    });
    const sidebar2 = render(
      <QueryClientProvider client={queryClient}>
        <MailCanvasSaveSync client={runtime.client} documentId={document.id} />
      </QueryClientProvider>,
    );
    act(() => {
      session2.reportSaveState({
        durableSequence: 2,
        saved: true,
      });
    });
    await waitFor(() => {
      expect(email).toHaveTextContent("Draft v2");
      expect(send).toBeEnabled();
    });

    fireEvent.click(send);
    expect(await within(email).findByText("Sent")).toBeVisible();
    expect(posted?.source_digest).toBe(secondDigest);
    session2.unregister();
    sidebar2.unmount();
  });

  it("ignores a late v2 mail digest when v3 was edited and closed unsaved before unlocking only on v3", async () => {
    const runtime = createTestTeamHubRuntime();
    const document = seedRoomDocument(runtime, "room-chat-mail-stale-v2-race");
    const v1Digest = `sha256:${"1".repeat(64)}`;
    const v2Digest = `sha256:${"2".repeat(64)}`;
    const v3Digest = `sha256:${"3".repeat(64)}`;
    let getCount = 0;
    let resolveV2Digest!: () => void;
    let mailState = {
      can_edit: true,
      source_digest: v1Digest,
      status: "draft" as const,
      subject: "Draft v1",
      to: "alice@acme.com",
    };
    runtime.server.on("GET", "/v0/documents/{documentId}/mail", () => {
      getCount += 1;
      if (getCount === 2) {
        return new Promise((resolve) => {
          resolveV2Digest = () =>
            resolve({
              can_edit: true,
              source_digest: v2Digest,
              status: "draft" as const,
              subject: "Draft v2",
              to: "alice@acme.com",
            });
        });
      }
      return mailState;
    });
    let posted: { source_digest?: string } | undefined;
    runtime.server.on("POST", "/v0/documents/{documentId}/mail", ({ body }) => {
      posted = body as { source_digest?: string };
      return { ...mailState, status: "sent" as const };
    });

    const queryClient = testQueryClient();
    await renderRoomChat(runtime, queryClient);
    await screen.findByText(/Reviewed the checklist/);
    appendCommittedMessage(queryClient, {
      ...message("message-mail-stale-v2", "Draft v1"),
      segments: [
        {
          content: "Draft v1",
          document_id: document.id,
          presentation: "canvas",
          type: "document",
        },
      ],
    });

    const email = await screen.findByRole("region", { name: "Email" });
    const send = await within(email).findByRole("button", { name: "Send" });
    await waitFor(() => expect(send).toBeEnabled());

    // 1) Save v2 -> v2 digest request starts and stays pending.
    let hasUnsaved = false;
    const session1 = registerOpenDocumentSession({
      actorId: "actor-1",
      close: async () => undefined,
      documentId: document.id,
      hasUnsavedChanges: () => hasUnsaved,
      readOnly: false,
    });
    act(() => {
      hasUnsaved = true;
      session1.reportSaveState({
        durableSequence: 1,
        saved: false,
      });
    });
    act(() => {
      hasUnsaved = false;
      session1.reportSaveState({
        durableSequence: 2,
        saved: true,
      });
    });
    await waitFor(() => expect(getCount).toBe(2));
    expect(send).toBeDisabled();

    // 2) Continue editing v3 and close sidebar before v3 saves.
    act(() => {
      hasUnsaved = true;
      session1.reportSaveState({
        durableSequence: 2,
        saved: false,
      });
      session1.unregister();
    });
    expect(send).toBeDisabled();
    expect(within(email).getByRole("status")).toHaveTextContent(
      "Unsaved changes — reopen draft to finish saving",
    );

    // 3) Late v2 digest response arrives -> MUST stay disabled with zero POSTs.
    await act(async () => {
      resolveV2Digest();
      await Promise.resolve();
    });
    expect(send).toBeDisabled();
    expect(within(email).getByRole("status")).toHaveTextContent(
      "Unsaved changes — reopen draft to finish saving",
    );
    expect(email).not.toHaveTextContent("Draft v2");
    expect(posted).toBeUndefined();

    // 4) Reopen, durably save v3, and fetch v3 digest -> unlocks with v3 digest.
    mailState = {
      can_edit: true,
      source_digest: v3Digest,
      status: "draft" as const,
      subject: "Draft v3",
      to: "alice@acme.com",
    };
    hasUnsaved = false;
    const session2 = registerOpenDocumentSession({
      actorId: "actor-1",
      close: async () => undefined,
      documentId: document.id,
      hasUnsavedChanges: () => hasUnsaved,
      readOnly: false,
    });
    act(() => {
      session2.reportSaveState({
        durableSequence: 3,
        saved: true,
      });
    });
    await waitFor(() => {
      expect(email).toHaveTextContent("Draft v3");
      expect(send).toBeEnabled();
    });

    fireEvent.click(send);
    expect(await within(email).findByText("Sent")).toBeVisible();
    expect(posted?.source_digest).toBe(v3Digest);
    session2.unregister();
  });

  it("retries failed mail digest refresh in place without triggering Send", async () => {
    const runtime = createTestTeamHubRuntime();
    const document = seedRoomDocument(runtime, "room-chat-mail-digest-retry");
    const v1Digest = `sha256:${"5".repeat(64)}`;
    const v2Digest = `sha256:${"6".repeat(64)}`;
    let getCount = 0;
    const v2State = {
      can_edit: true,
      source_digest: v2Digest,
      status: "draft" as const,
      subject: "Draft v2 recovered",
      to: "alice@acme.com",
    };
    runtime.server.on("GET", "/v0/documents/{documentId}/mail", () => {
      getCount += 1;
      if (getCount === 1) {
        return {
          can_edit: true,
          source_digest: v1Digest,
          status: "draft" as const,
          subject: "Draft v1",
          to: "alice@acme.com",
        };
      }
      if (getCount === 2) {
        return teamHubErrorResponse(500, "INTERNAL", "temporary read error");
      }
      return v2State;
    });
    let postCount = 0;
    let posted: { source_digest?: string } | undefined;
    runtime.server.on("POST", "/v0/documents/{documentId}/mail", ({ body }) => {
      postCount += 1;
      posted = body as { source_digest?: string };
      return { ...v2State, status: "sent" as const };
    });

    const queryClient = testQueryClient();
    await renderRoomChat(runtime, queryClient);
    await screen.findByText(/Reviewed the checklist/);
    appendCommittedMessage(queryClient, {
      ...message("message-mail-digest-retry", "Draft v1"),
      segments: [
        {
          content: "Draft v1",
          document_id: document.id,
          presentation: "canvas",
          type: "document",
        },
      ],
    });

    const email = await screen.findByRole("region", { name: "Email" });
    const send = await within(email).findByRole("button", { name: "Send" });
    await waitFor(() => expect(send).toBeEnabled());

    let hasUnsaved = false;
    const session = registerOpenDocumentSession({
      actorId: "actor-1",
      close: async () => undefined,
      documentId: document.id,
      hasUnsavedChanges: () => hasUnsaved,
      readOnly: false,
    });
    act(() => {
      hasUnsaved = true;
      session.reportSaveState({
        durableSequence: 1,
        saved: false,
      });
    });
    act(() => {
      hasUnsaved = false;
      session.reportSaveState({
        durableSequence: 2,
        saved: true,
      });
    });

    const retry = await within(email).findByRole("button", { name: "Retry" });
    expect(within(email).getByRole("status")).toHaveTextContent(
      "Couldn't refresh the saved draft.",
    );
    expect(send).toBeDisabled();
    expect(postCount).toBe(0);

    // Clicking Retry retries only GET /mail, never POST /mail.
    fireEvent.click(retry);
    await waitFor(() => {
      expect(email).toHaveTextContent("Draft v2 recovered");
      expect(send).toBeEnabled();
    });
    expect(getCount).toBe(3);
    expect(postCount).toBe(0);

    fireEvent.click(send);
    expect(await within(email).findByText("Sent")).toBeVisible();
    expect(postCount).toBe(1);
    expect(posted?.source_digest).toBe(v2Digest);
    session.unregister();
  });

  it("keeps Send enabled after opening offline without edits and ignores late digest after local-copy deletion", async () => {
    const runtime = createTestTeamHubRuntime();
    const document = seedRoomDocument(
      runtime,
      "room-chat-mail-offline-and-delete",
    );
    const v1Digest = `sha256:${"7".repeat(64)}`;
    const v2Digest = `sha256:${"8".repeat(64)}`;
    let getCount = 0;
    let resolveLateV2!: () => void;
    runtime.server.on("GET", "/v0/documents/{documentId}/mail", () => {
      getCount += 1;
      if (getCount === 2) {
        return new Promise((resolve) => {
          resolveLateV2 = () =>
            resolve({
              can_edit: true,
              source_digest: v2Digest,
              status: "draft" as const,
              subject: "Stale v2 after delete",
              to: "alice@acme.com",
            });
        });
      }
      return {
        can_edit: true,
        source_digest: v1Digest,
        status: "draft" as const,
        subject: "Draft v1",
        to: "alice@acme.com",
      };
    });

    const queryClient = testQueryClient();
    await renderRoomChat(runtime, queryClient);
    await screen.findByText(/Reviewed the checklist/);
    appendCommittedMessage(queryClient, {
      ...message("message-mail-offline-delete", "Draft v1"),
      segments: [
        {
          content: "Draft v1",
          document_id: document.id,
          presentation: "canvas",
          type: "document",
        },
      ],
    });

    const email = await screen.findByRole("region", { name: "Email" });
    const send = await within(email).findByRole("button", { name: "Send" });
    await waitFor(() => expect(send).toBeEnabled());

    // 1) Open session offline without local edits and close -> Send stays enabled.
    const sessionOffline = registerOpenDocumentSession({
      actorId: "actor-1",
      close: async () => undefined,
      documentId: document.id,
      hasUnsavedChanges: () => false,
      readOnly: false,
    });
    act(() => {
      sessionOffline.reportSaveState({
        saved: false,
      });
      sessionOffline.unregister();
    });
    expect(send).toBeEnabled();
    expect(within(email).queryByRole("status")).toBeNull();

    // 2) Save v2 so v2 digest is in flight, then delete local copies -> late v2 is ignored.
    let hasUnsaved = false;
    const sessionEdited = registerOpenDocumentSession({
      actorId: "actor-1",
      close: async () => {
        sessionEdited.unregister();
      },
      documentId: document.id,
      hasUnsavedChanges: () => hasUnsaved,
      readOnly: false,
    });
    act(() => {
      hasUnsaved = true;
      sessionEdited.reportSaveState({
        durableSequence: 1,
        saved: false,
      });
    });
    act(() => {
      hasUnsaved = false;
      sessionEdited.reportSaveState({
        durableSequence: 2,
        saved: true,
      });
    });
    await waitFor(() => expect(getCount).toBe(2));
    expect(send).toBeDisabled();

    await act(async () => {
      await deleteRoomDocumentLocalCopies({
        actorIds: ["actor-1"],
        documentId: document.id,
      });
    });
    await act(async () => {
      resolveLateV2();
      await Promise.resolve();
    });
    expect(email).toHaveTextContent("Draft v1");
    expect(email).not.toHaveTextContent("Stale v2 after delete");
  });

  it("does not let a pre-deletion digest delete a recreated draft's record or let a stale ordinary query overwrite a confirmed digest", async () => {
    const runtime = createTestTeamHubRuntime();
    const document = seedRoomDocument(
      runtime,
      "room-chat-mail-recreate-and-stale-query",
    );
    const v1Digest = `sha256:${"a".repeat(64)}`;
    const oldEpochDigest = `sha256:${"b".repeat(64)}`;
    const newEpochDigest = `sha256:${"c".repeat(64)}`;
    let getCount = 0;
    let resolveOldEpoch!: () => void;
    let resolveNewEpoch!: () => void;
    let resolveStaleOrdinaryQuery!: () => void;
    runtime.server.on("GET", "/v0/documents/{documentId}/mail", () => {
      getCount += 1;
      if (getCount === 1) {
        return {
          can_edit: true,
          source_digest: v1Digest,
          status: "draft" as const,
          subject: "Draft v1",
          to: "alice@acme.com",
        };
      }
      if (getCount === 2) {
        // Epoch 0 digest fetch (will resolve AFTER delete + recreate started).
        return new Promise((resolve) => {
          resolveOldEpoch = () =>
            resolve({
              can_edit: true,
              source_digest: oldEpochDigest,
              status: "draft" as const,
              subject: "Old epoch draft",
              to: "alice@acme.com",
            });
        });
      }
      if (getCount === 3) {
        // Ordinary React Query background refetch started before new epoch confirms.
        return new Promise((resolve) => {
          resolveStaleOrdinaryQuery = () =>
            resolve({
              can_edit: true,
              source_digest: v1Digest,
              status: "draft" as const,
              subject: "Stale ordinary query",
              to: "alice@acme.com",
            });
        });
      }
      // Epoch 1 digest fetch for recreated & saved draft.
      return new Promise((resolve) => {
        resolveNewEpoch = () =>
          resolve({
            can_edit: true,
            source_digest: newEpochDigest,
            status: "draft" as const,
            subject: "Recreated v2 draft",
            to: "bob@acme.com",
          });
      });
    });
    let posted: { source_digest?: string } | undefined;
    runtime.server.on("POST", "/v0/documents/{documentId}/mail", ({ body }) => {
      posted = body as { source_digest?: string };
      return {
        can_edit: true,
        source_digest: newEpochDigest,
        status: "sent" as const,
        subject: "Recreated v2 draft",
        to: "bob@acme.com",
      };
    });

    const queryClient = testQueryClient();
    await renderRoomChat(runtime, queryClient);
    await screen.findByText(/Reviewed the checklist/);
    appendCommittedMessage(queryClient, {
      ...message("message-mail-recreate", "Draft v1"),
      segments: [
        {
          content: "Draft v1",
          document_id: document.id,
          presentation: "canvas",
          type: "document",
        },
      ],
    });

    const email = await screen.findByRole("region", { name: "Email" });
    const send = await within(email).findByRole("button", { name: "Send" });
    await waitFor(() => expect(send).toBeEnabled());

    // 1) Epoch 0 save starts digest fetch #2 (kept pending).
    let hasUnsaved = false;
    const session0 = registerOpenDocumentSession({
      actorId: "actor-1",
      close: async () => {
        session0.unregister();
      },
      documentId: document.id,
      hasUnsavedChanges: () => hasUnsaved,
      readOnly: false,
    });
    act(() => {
      hasUnsaved = true;
      session0.reportSaveState({
        durableSequence: 1,
        saved: false,
      });
    });
    act(() => {
      hasUnsaved = false;
      session0.reportSaveState({
        durableSequence: 2,
        saved: true,
      });
    });
    await waitFor(() => expect(getCount).toBe(2));

    // 2) Delete local copies (bumps epoch 0 -> 1).
    await act(async () => {
      await deleteRoomDocumentLocalCopies({
        actorIds: ["actor-1"],
        documentId: document.id,
      });
    });

    // 3) Start an ordinary background refetch (#3, returning stale v1), then
    // recreate and save in epoch 1 (starts versioned digest fetch #4).
    act(() => {
      void queryClient.refetchQueries({
        exact: true,
        queryKey: ["teamhub", "mail-canvas", document.id],
      });
    });
    await waitFor(() => expect(getCount).toBe(3));

    const session1 = registerOpenDocumentSession({
      actorId: "actor-1",
      close: async () => undefined,
      documentId: document.id,
      hasUnsavedChanges: () => hasUnsaved,
      readOnly: false,
    });
    act(() => {
      hasUnsaved = true;
      session1.reportSaveState({
        durableSequence: 1,
        saved: false,
      });
    });
    act(() => {
      hasUnsaved = false;
      session1.reportSaveState({
        durableSequence: 2,
        saved: true,
      });
    });
    await waitFor(() => expect(getCount).toBe(4));
    expect(send).toBeDisabled();

    // 4) Old epoch-0 response arrives while epoch-1 fetch is in flight -> MUST
    // NOT delete the epoch-1 record.
    await act(async () => {
      resolveOldEpoch();
      await Promise.resolve();
    });
    expect(send).toBeDisabled();

    // 5) Epoch-1 response arrives -> cancels ordinary query #3, writes v2, unlocks Send.
    await act(async () => {
      resolveNewEpoch();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(email).toHaveTextContent("Recreated v2 draft");
      expect(email).toHaveTextContent("To bob@acme.com");
      expect(send).toBeEnabled();
    });

    // 6) Stale ordinary query #3 finally settles late -> MUST NOT overwrite v2.
    await act(async () => {
      resolveStaleOrdinaryQuery();
      await Promise.resolve();
    });
    expect(email).toHaveTextContent("Recreated v2 draft");
    expect(email).not.toHaveTextContent("Stale ordinary query");

    fireEvent.click(send);
    expect(await within(email).findByText("Sent")).toBeVisible();
    expect(posted?.source_digest).toBe(newEpochDigest);
    session1.unregister();
  });

  it("places the disconnected account note in the footer leading slot beside the action buttons", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.seed.externalSources.connections = [];
    const document = seedRoomDocument(runtime, "room-chat-mail-disconnected");
    const longSubject =
      "Release verification checklist for the compact single-line email draft card header";
    const longRecipients =
      "canary-sync@heylinger.com, release-review@heylinger.com, design@heylinger.com";
    runtime.server.on("GET", "/v0/documents/{documentId}/mail", () => ({
      can_edit: true,
      source_digest: `sha256:${"c".repeat(64)}`,
      status: "draft" as const,
      subject: longSubject,
      to: longRecipients,
    }));
    const queryClient = testQueryClient();
    await renderRoomChat(runtime, queryClient);
    await screen.findByText(/Reviewed the checklist/);
    appendCommittedMessage(queryClient, {
      ...message("message-mail-disconnected", longSubject),
      segments: [
        {
          content: longSubject,
          document_id: document.id,
          presentation: "canvas",
          type: "document",
        },
      ],
    });

    const email = await screen.findByRole("region", { name: "Email" });
    const statusNote = await within(email).findByRole("status");
    expect(statusNote).toHaveTextContent("Connect Gmail to send");
    expect(statusNote).toHaveClass("truncate");
    expect(statusNote.closest(".card-actions-leading")).not.toBeNull();
    expect(statusNote.closest(".card-actions-row")).not.toBeNull();
    expect(within(email).getByRole("button", { name: "Send" })).toBeDisabled();
    expect(
      within(email).getByRole("button", { name: longSubject }),
    ).toHaveAttribute("title", longSubject);
    expect(within(email).getByText(`To ${longRecipients}`)).toHaveAttribute(
      "title",
      `To ${longRecipients}`,
    );
  });

  it("omits the digest Retry button beside Connect Gmail to send when disconnected and digest refresh also failed", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.seed.externalSources.connections = [];
    const document = seedRoomDocument(
      runtime,
      "room-chat-mail-disconnected-digest-failed",
    );
    let getCount = 0;
    let postCount = 0;
    runtime.server.on("GET", "/v0/documents/{documentId}/mail", () => {
      getCount += 1;
      if (getCount === 1) {
        return {
          can_edit: true,
          source_digest: `sha256:${"d".repeat(64)}`,
          status: "draft" as const,
          subject: "Disconnected draft",
          to: "alice@acme.com",
        };
      }
      return teamHubErrorResponse(500, "INTERNAL", "temporary read error");
    });
    runtime.server.on("POST", "/v0/documents/{documentId}/mail", () => {
      postCount += 1;
      return {
        can_edit: true,
        source_digest: `sha256:${"d".repeat(64)}`,
        status: "sent" as const,
        subject: "Disconnected draft",
        to: "alice@acme.com",
      };
    });

    const queryClient = testQueryClient();
    await renderRoomChat(runtime, queryClient);
    await screen.findByText(/Reviewed the checklist/);
    appendCommittedMessage(queryClient, {
      ...message(
        "message-mail-disconnected-digest-failed",
        "Disconnected draft",
      ),
      segments: [
        {
          content: "Disconnected draft",
          document_id: document.id,
          presentation: "canvas",
          type: "document",
        },
      ],
    });

    const email = await screen.findByRole("region", { name: "Email" });
    expect(await within(email).findByRole("status")).toHaveTextContent(
      "Connect Gmail to send",
    );

    let hasUnsaved = false;
    const session = registerOpenDocumentSession({
      actorId: "actor-1",
      close: async () => undefined,
      documentId: document.id,
      hasUnsavedChanges: () => hasUnsaved,
      readOnly: false,
    });
    act(() => {
      hasUnsaved = true;
      session.reportSaveState({
        durableSequence: 1,
        saved: false,
      });
    });
    act(() => {
      hasUnsaved = false;
      session.reportSaveState({
        durableSequence: 2,
        saved: true,
      });
    });

    await waitFor(() =>
      expect(
        getMailCanvasPersistenceStatus(document.id, undefined, queryClient),
      ).toBe("digest_failed"),
    );
    expect(getCount).toBe(2);
    expect(within(email).getByRole("status")).toHaveTextContent(
      "Connect Gmail to send",
    );
    expect(within(email).queryByRole("button", { name: "Retry" })).toBeNull();
    expect(within(email).getByRole("button", { name: "Send" })).toBeDisabled();
    expect(postCount).toBe(0);
    session.unregister();
  });

  it("checks IndexedDB on cold start without opening the side panel: locks unsaved offline drafts and enables saved drafts only after verification", async () => {
    const idb = new IDBFactory();
    vi.stubGlobal("indexedDB", idb);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    try {
      const runtime = createTestTeamHubRuntime();
      const actorId = runtime.seed.identity.actors[0]!.id;
      const dirtyDoc = seedRoomDocument(runtime, "room-chat-cold-dirty");
      const cleanDoc = seedRoomDocument(runtime, "room-chat-cold-clean");
      const failDoc = seedRoomDocument(runtime, "room-chat-cold-idb-error");

      // Seed real IndexedDB databases as left behind before a cold restart.
      const dirtyYDoc = new Y.Doc();
      const dirtyDb = new IndexeddbPersistence(
        roomDocumentLocalCopyName({
          actorId,
          documentId: dirtyDoc.id,
          schemaVersion: 1,
          stateHashVersion: 1,
        }),
        dirtyYDoc,
      );
      await dirtyDb.whenSynced;
      dirtyYDoc.getText("draft").insert(0, "unsaved offline body");

      await dirtyDb.destroy();
      dirtyYDoc.destroy();

      const cleanYDoc = new Y.Doc();
      const cleanDb = new IndexeddbPersistence(
        roomDocumentLocalCopyName({
          actorId,
          documentId: cleanDoc.id,
          schemaVersion: 1,
          stateHashVersion: 1,
        }),
        cleanYDoc,
      );
      await cleanDb.whenSynced;
      cleanYDoc.getText("draft").insert(0, "already saved history");
      await cleanDb.set(
        ROOM_DOCUMENT_LOCAL_ACK_KEY,
        documentCopyStamp(cleanYDoc),
      );
      await cleanDb.destroy();
      cleanYDoc.destroy();

      let postCount = 0;
      runtime.server.on(
        "GET",
        "/v0/documents/{documentId}/mail",
        ({ params }) => {
          if (params.documentId === dirtyDoc.id) {
            return {
              can_edit: true,
              source_digest: `sha256:${"e".repeat(64)}`,
              status: "draft" as const,
              subject: "Dirty cold draft",
              to: "alice@acme.com",
            };
          }
          if (params.documentId === cleanDoc.id) {
            return {
              can_edit: true,
              source_digest: `sha256:${"f".repeat(64)}`,
              status: "draft" as const,
              subject: "Clean cold draft",
              to: "alice@acme.com",
            };
          }
          return {
            can_edit: true,
            source_digest: `sha256:${"1".repeat(64)}`,
            status: "draft" as const,
            subject: "Error cold draft",
            to: "alice@acme.com",
          };
        },
      );
      runtime.server.on("POST", "/v0/documents/{documentId}/mail", () => {
        postCount += 1;
        return {
          can_edit: true,
          source_digest: `sha256:${"f".repeat(64)}`,
          status: "sent" as const,
          subject: "Clean cold draft",
          to: "alice@acme.com",
        };
      });

      // Hold indexedDB.databases() to verify Send stays disabled BEFORE the
      // local copy check completes.
      const realDatabases = idb.databases.bind(idb);
      let releaseDatabases!: () => void;
      const databasesGate = new Promise<void>((resolve) => {
        releaseDatabases = resolve;
      });
      const databasesSpy = vi
        .spyOn(idb, "databases")
        .mockImplementation(async () => {
          await databasesGate;
          return realDatabases();
        });

      const queryClient = testQueryClient();
      await renderRoomChat(runtime, queryClient);
      await screen.findByText(/Reviewed the checklist/);
      appendCommittedMessage(queryClient, {
        ...message("message-cold-dirty", "Dirty cold draft"),
        segments: [
          {
            content: "Dirty cold draft",
            document_id: dirtyDoc.id,
            presentation: "canvas",
            type: "document",
          },
        ],
      });
      appendCommittedMessage(queryClient, {
        ...message("message-cold-clean", "Clean cold draft"),
        segments: [
          {
            content: "Clean cold draft",
            document_id: cleanDoc.id,
            presentation: "canvas",
            type: "document",
          },
        ],
      });

      const emailCards = await waitFor(() => {
        const cards = screen.getAllByRole("region", { name: "Email" });
        expect(cards).toHaveLength(2);
        return cards;
      });
      const dirtyCard = emailCards.find((card) =>
        card.textContent?.includes("Dirty cold draft"),
      )!;
      const cleanCard = emailCards.find((card) =>
        card.textContent?.includes("Clean cold draft"),
      )!;

      // Before the IndexedDB check finishes, BOTH cards disable Send.
      await waitFor(() => expect(databasesSpy).toHaveBeenCalled());
      expect(
        within(dirtyCard).getByRole("button", { name: "Send" }),
      ).toBeDisabled();
      expect(
        within(cleanCard).getByRole("button", { name: "Send" }),
      ).toBeDisabled();

      // Release IndexedDB check: dirty card locks with reopen notice; clean
      // card with saved history unlocks Send (without ever opening editor).
      releaseDatabases();
      await waitFor(() => {
        expect(within(dirtyCard).getByRole("status")).toHaveTextContent(
          "Unsaved changes — reopen draft to finish saving",
        );
        expect(
          within(cleanCard).getByRole("button", { name: "Send" }),
        ).toBeEnabled();
      });
      expect(
        within(dirtyCard).getByRole("button", { name: "Send" }),
      ).toBeDisabled();
      expect(within(cleanCard).queryByRole("status")).toBeNull();
      expect(postCount).toBe(0);

      // Another tab can edit after this tab's clean check. A deletion does
      // not advance the Yjs state vector. The saved delete set must match too.
      const otherDoc = new Y.Doc();
      const otherCopy = new IndexeddbPersistence(
        roomDocumentLocalCopyName({
          actorId,
          documentId: cleanDoc.id,
          schemaVersion: 1,
          stateHashVersion: 1,
        }),
        otherDoc,
      );
      await otherCopy.whenSynced;
      otherDoc.getText("draft").delete(0, 1);
      await otherCopy.destroy();
      otherDoc.destroy();
      fireEvent.click(within(cleanCard).getByRole("button", { name: "Send" }));
      await waitFor(() =>
        expect(within(cleanCard).getByRole("status")).toHaveTextContent(
          "Unsaved changes",
        ),
      );
      expect(postCount).toBe(0);

      // Retry checks storage without dispatching an email.
      databasesSpy.mockRejectedValueOnce(new Error("IndexedDB unavailable"));
      appendCommittedMessage(queryClient, {
        ...message("message-cold-error", "Error cold draft"),
        segments: [
          {
            content: "Error cold draft",
            document_id: failDoc.id,
            presentation: "canvas",
            type: "document",
          },
        ],
      });
      const errorCard = await waitFor(() => {
        const found = screen
          .getAllByRole("region", { name: "Email" })
          .find((card) => card.textContent?.includes("Error cold draft"));
        expect(found).toBeDefined();
        return found!;
      });
      await waitFor(() =>
        expect(getMailCanvasPersistenceStatus(failDoc.id, [actorId])).toBe(
          "check_failed",
        ),
      );
      expect(
        within(errorCard).getByRole("button", { name: "Send" }),
      ).toBeDisabled();

      const retry = await within(errorCard).findByRole("button", {
        name: "Retry",
      });
      expect(errorCard).toHaveTextContent("Couldn't check for unsaved edits.");
      fireEvent.click(retry);
      await waitFor(() =>
        expect(
          within(errorCard).getByRole("button", { name: "Send" }),
        ).toBeEnabled(),
      );
      expect(postCount).toBe(0);

      // The next account gets a separate clean-to-dirty check.
      await deleteRoomDocumentLocalCopies({
        actorIds: [actorId],
        documentId: cleanDoc.id,
      });
      await waitFor(() =>
        expect(
          within(cleanCard).getByRole("button", { name: "Send" }),
        ).toBeEnabled(),
      );

      // In-tab account switch after session expiry must immediately disable
      // Send while re-probing the new account (never reusing the prior account).
      const switchedActorId = "actor-switched-account";
      const switchedYDoc = new Y.Doc();
      const switchedDb = new IndexeddbPersistence(
        roomDocumentLocalCopyName({
          actorId: switchedActorId,
          documentId: cleanDoc.id,
          schemaVersion: 1,
          stateHashVersion: 1,
        }),
        switchedYDoc,
      );
      await switchedDb.whenSynced;
      switchedYDoc.getText("draft").insert(0, "unsaved for switched actor");

      await switchedDb.destroy();
      switchedYDoc.destroy();

      let releaseSwitchedProbe!: () => void;
      const switchedGate = new Promise<void>((resolve) => {
        releaseSwitchedProbe = resolve;
      });
      databasesSpy.mockImplementation(async () => {
        await switchedGate;
        return realDatabases();
      });
      act(() => {
        queryClient.setQueryData(teamHubIdentityQueryKey, {
          ...runtime.seed.identity,
          actors: [
            {
              ...runtime.seed.identity.actors[0]!,
              id: switchedActorId,
            },
          ],
        });
      });

      await waitFor(() =>
        expect(
          within(cleanCard).getByRole("button", { name: "Send" }),
        ).toBeDisabled(),
      );
      releaseSwitchedProbe();
      await waitFor(() => {
        expect(within(cleanCard).getByRole("status")).toHaveTextContent(
          "Unsaved changes — reopen draft to finish saving",
        );
        expect(
          within(cleanCard).getByRole("button", { name: "Send" }),
        ).toBeDisabled();
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("warms only the Document surface chunk once a Document card is shown", async () => {
    const preload = vi
      .spyOn(documentRoutePreload, "preloadUnifiedDocumentPage")
      .mockResolvedValue(
        {} as Awaited<
          ReturnType<typeof documentRoutePreload.preloadUnifiedDocumentPage>
        >,
      );
    const runtime = createTestTeamHubRuntime();
    const document = seedRoomDocument(runtime, "room-chat-surface-prefetch");
    const queryClient = testQueryClient();
    await renderRoomChat(runtime, queryClient);
    await screen.findByText(/Reviewed the checklist/);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(preload).not.toHaveBeenCalled();

    appendCommittedMessage(queryClient, {
      ...message("message-surface-prefetch", "notes.md"),
      segments: [
        {
          content: "notes.md",
          document_id: document.id,
          presentation: "card",
          type: "document",
        },
      ],
    });

    await waitFor(() => expect(preload).toHaveBeenCalledOnce());
    preload.mockRestore();
  });

  it("opens Composer Document references by stable unified identity", async () => {
    window.localStorage.clear();
    const runtime = createTestTeamHubRuntime();

    const router = await renderRoomChat(runtime, testQueryClient());
    const editor = await screen.findByLabelText("Message Room");

    fireEvent.change(editor, {
      target: { selectionStart: 4, value: "@Cod" },
    });
    fireEvent.click(await screen.findByRole("option", { name: /^Codex/ }));
    fireEvent.keyDown(editor, { key: "Escape" });
    fireEvent.change(editor, {
      target: { selectionStart: 8, value: "@Codex @" },
    });
    fireEvent.keyDown(editor, { key: "ArrowRight" });
    fireEvent.keyDown(editor, { key: "ArrowRight" });
    fireEvent.click(
      await screen.findByRole("option", { name: /product-v0-brief\.md/i }),
    );

    let composerReferences = screen.getByRole("group", {
      name: "Composer references",
    });
    fireEvent.click(
      within(composerReferences).getByRole("button", {
        name: "Open Codex profile",
      }),
    );
    await waitFor(() =>
      expect(openPanelTab).toHaveBeenCalledWith({
        actorId: "actor-codex",
        kind: "agentInfo",
        title: "Codex",
      }),
    );
    expect(router.state.location.search).toBe("");
    composerReferences = screen.getByRole("group", {
      name: "Composer references",
    });

    fireEvent.click(
      within(composerReferences).getByRole("button", {
        name: "Open product-v0-brief.md",
      }),
    );
    await waitFor(() =>
      expect(openPanelTab).toHaveBeenCalledWith({
        documentId: "document-product-v0-brief",
        kind: "file",
        title: "product-v0-brief.md",
      }),
    );
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/rooms/room-all/chat",
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(await screen.findByLabelText("Message Room")).toHaveValue(
      "@Codex @product-v0-brief_md ",
    );
    composerReferences = screen.getByRole("group", {
      name: "Composer references",
    });
    expect(
      within(composerReferences).getByRole("button", {
        name: "Open Codex profile",
      }),
    ).toBeVisible();
    expect(
      within(composerReferences).getByRole("button", {
        name: "Open product-v0-brief.md",
      }),
    ).toBeVisible();
  });

  it("offers only the Wiki Documents the caller owns in the Composer catalog", async () => {
    const runtime = createTestTeamHubRuntime();

    const page = await readShareableDocuments(runtime);
    runtime.server.on("GET", "/v0/library/documents", () => {
      const [sample] = page.items;
      if (!sample) return page;
      return {
        ...page,
        items: [
          ...page.items,
          // TeamHub's shareable view returns these because the Wiki owner can
          // read them, but only a Document's owner may bind it into a Room.
          {
            ...sample,
            capabilities: { ...sample.capabilities, manage: false },
            id: "document-wiki-page",
            title: "Generated Wiki page",
            from: [
              {
                binding_kind: "wiki_page" as const,
                context_id: "wiki-jenny",
                page_key: "projects/plan.md",
              },
            ],
          },
          {
            ...sample,
            capabilities: { ...sample.capabilities, manage: false },
            id: "document-memory-source",
            title: "Memory source file",
            from: [
              {
                binding_kind: "wiki_source" as const,
                context_id: "wiki-jenny",
              },
            ],
          },
          // A file the caller uploaded into their own Wiki is theirs to share.
          {
            ...sample,
            capabilities: { ...sample.capabilities, manage: true },
            id: "document-wiki-upload",
            title: "Café déjà vu",
            from: [
              {
                binding_kind: "wiki_source" as const,
                context_id: "wiki-jenny",
              },
            ],
          },
        ],
      };
    });
    await renderRoomChat(runtime, testQueryClient());
    const editor = await screen.findByLabelText("Message Room");
    fireEvent.change(editor, { target: { selectionStart: 1, value: "@" } });

    expect(
      await screen.findByRole("option", { name: /Café déjà vu/ }),
    ).toBeVisible();
    expect(
      screen.queryByRole("option", { name: /Generated Wiki page/ }),
    ).toBeNull();
    expect(
      screen.queryByRole("option", { name: /Memory source file/ }),
    ).toBeNull();
  });

  it("searches TeamHub for a Document outside the loaded shareable page", async () => {
    const runtime = createTestTeamHubRuntime();

    const document = seedNativeDocument(runtime, "composer-document-search");
    showDocument(runtime, { ...document, title: "Quarterly launch plan" });
    const page = await readShareableDocuments(runtime);
    const list = vi.fn((_request: { query: URLSearchParams }) =>
      // The Document sits past the first page, exactly as it would in a large Tenant.
      ({
        items: page.items.filter((item) => item.id !== document.id),
        page: { has_more: true },
      }),
    );
    runtime.server.on("GET", "/v0/library/documents", list);
    runtime.server.on(
      "PUT",
      "/v0/rooms/{roomId}/documents/{documentId}",
      () => ({
        ...document,
        title: "Quarterly launch plan",
        from: [{ binding_kind: "room", context_id: "room-all" }],
      }),
    );
    const searches = () => queriesTo(runtime, "/v0/library/documents/search");
    await renderRoomChat(runtime, testQueryClient());
    const editor = await screen.findByLabelText("Message Room");
    expect(list).not.toHaveBeenCalled();
    expect(searches()).toEqual([]);

    fireEvent.change(editor, {
      target: { selectionStart: 2, value: "@Q" },
    });
    await waitFor(() =>
      expect(
        list.mock.calls.map(([request]) => Object.fromEntries(request.query)),
      ).toContainEqual({ limit: "50", view: "shareable" }),
    );
    // One character only filters the loaded page, as in the search dialog.
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(searches()).toEqual([]);

    fireEvent.change(editor, {
      target: { selectionStart: 10, value: "@Quarterly" },
    });
    expect(
      await screen.findByRole("option", { name: /Quarterly launch plan/ }),
    ).toBeVisible();
    expect(list).toHaveBeenCalledTimes(1);
    expect(searches()).toEqual([
      { limit: "20", q: "Quarterly", tenant_id: "tenant-northstar" },
    ]);

    fireEvent.click(
      await screen.findByRole("option", { name: /Quarterly launch plan/ }),
    );

    // The pick survives the catalog dropping the search page once the picker closes.
    await waitFor(() =>
      expect(
        within(
          screen.getByRole("group", { name: "Composer references" }),
        ).getByRole("button", { name: "Open Quarterly launch plan" }),
      ).toBeVisible(),
    );
  });

  it("keeps a restored draft Document reference outside the loaded page", async () => {
    const runtime = createTestTeamHubRuntime();

    const identity = runtime.seed.identity;
    const document = seedNativeDocument(runtime, "composer-draft-document");
    const page = await readShareableDocuments(runtime);
    runtime.server.on("GET", "/v0/library/documents", () => ({
      items: page.items.filter((item) => item.id !== document.id),
      page: { has_more: true },
    }));
    writeRoomComposerDraft(
      {
        accountId: identity.account.id,
        roomId: "room-all",
        tenantId: "tenant-northstar",
      },
      {
        body: "@untitled please review",
        documentContexts: [],
        documentReferences: [{ documentId: document.id, token: "@untitled" }],
        mentions: [],
        skillReferences: [],
      },
    );
    await renderRoomChat(runtime, testQueryClient());

    await waitFor(() =>
      expect(
        within(
          screen.getByRole("group", { name: "Composer references" }),
        ).getByRole("button", { name: `Open ${document.title}` }),
      ).toBeVisible(),
    );
  });

  it.each([false, true])(
    "finds a personal Document in another Room and gates sending on binding (failure=%s)",
    async (failBinding) => {
      const runtime = createTestTeamHubRuntime();

      const document = seedNativeDocument(runtime, "cross-room-doc-picker");
      const bind = vi.fn(() =>
        failBinding
          ? teamHubErrorResponse(403, "FORBIDDEN", "Access revoked")
          : {
              ...document,
              from: [{ binding_kind: "room", context_id: "room-all" }],
            },
      );
      runtime.server.on(
        "PUT",
        "/v0/rooms/{roomId}/documents/{documentId}",
        bind,
      );
      const lists = () => queriesTo(runtime, "/v0/library/documents");
      await renderRoomChat(runtime, testQueryClient());
      const editor = await screen.findByLabelText("Message Room");
      expect(lists()).toEqual([]);
      expect(bind).not.toHaveBeenCalled();
      fireEvent.change(editor, {
        target: { value: "@untit", selectionStart: 6 },
      });
      await waitFor(() =>
        expect(lists()).toContainEqual(
          expect.objectContaining({ view: "shareable" }),
        ),
      );
      fireEvent.click(await screen.findByRole("option", { name: /untitled/i }));
      await waitFor(() =>
        expect(bind).toHaveBeenCalledWith(
          expect.objectContaining({
            params: { documentId: document.id, roomId: "room-all" },
          }),
        ),
      );
      if (failBinding) {
        expect(
          await screen.findByText(/Document could not be shared/),
        ).toBeVisible();
        expect(editor).toHaveValue("@untit");
        return;
      }
      await waitFor(() =>
        expect(
          within(
            screen.getByRole("group", { name: "Composer references" }),
          ).getByRole("button", { name: `Open ${document.title}` }),
        ).toBeVisible(),
      );
      fireEvent.keyDown(editor, { key: "Enter" });
      await waitFor(async () =>
        expect(
          (await listRoomMessages(runtime, "room-all")).items.at(-1)?.segments,
        ).toContainEqual(
          expect.objectContaining({
            type: "document",
            document_id: document.id,
          }),
        ),
      );
    },
  );

  it.each(["human", "agent"] as const)(
    "sends a pasted %s-owned Document URL without binding before send",
    async (ownerKind) => {
      const runtime = createTestTeamHubRuntime();

      const document = seedNativeDocument(
        runtime,
        "room-chat-pasted-document-autobind",
      );
      const bindDocument = vi.fn(() =>
        teamHubErrorResponse(404, "NOT_FOUND", "Document was not found."),
      );
      runtime.server.on(
        "PUT",
        "/v0/rooms/{roomId}/documents/{documentId}",
        bindDocument,
      );
      if (ownerKind === "agent") {
        runtime.server.on("GET", "/v0/documents/{documentId}", () => ({
          ...document,
          capabilities: {
            ...document.capabilities,
            manage: false,
            delete: false,
          },
          owner: { ...document.owner, id: "actor-codex", kind: "agent" },
        }));
      }
      const createMessage = vi.spyOn(
        roomMessageSender(runtime.client),
        "createMessage",
      );
      const listDocuments = () =>
        runtime.server.requestsTo("GET", "/v0/rooms/{roomId}/documents");
      const router = await renderRoomChat(runtime, testQueryClient());
      const editor = await screen.findByLabelText("Message Room");
      await waitFor(() => expect(listDocuments().length).toBeGreaterThan(0));
      const initialDocumentLoads = listDocuments().length;

      fireEvent.paste(editor, {
        clipboardData: {
          getData: () =>
            `${window.location.origin}/t/tenant-northstar/documents/${document.id}`,
        },
      });
      expect(
        await within(
          screen.getByRole("group", { name: "Composer references" }),
        ).findByRole("button", { name: `Open ${document.title}` }),
      ).toBeVisible();
      expect(bindDocument).not.toHaveBeenCalled();
      expect(createMessage).not.toHaveBeenCalled();
      expect(listDocuments()).toHaveLength(initialDocumentLoads);

      fireEvent.keyDown(editor, { key: "Enter" });
      await waitFor(() => expect(createMessage).toHaveBeenCalledOnce());
      await waitFor(() =>
        expect(listDocuments().length).toBeGreaterThan(initialDocumentLoads),
      );
      expect(bindDocument).not.toHaveBeenCalled();
      await waitFor(async () => {
        const messages = await listRoomMessages(runtime, "room-all");
        expect(messages.items.at(-1)?.segments).toContainEqual(
          expect.objectContaining({
            document_id: document.id,
            type: "document",
          }),
        );
      });
      let sentMention: HTMLElement | undefined;
      await waitFor(() => {
        sentMention = screen
          .getAllByRole("button", { name: `Open ${document.title}` })
          .find((button) => button.closest("[data-message-id]"));
        expect(sentMention).toBeDefined();
      });
      expect(sentMention).toHaveAttribute("data-reference-kind", "document");

      fireEvent.click(sentMention!);
      await waitFor(() =>
        expect(openPanelTab).toHaveBeenCalledWith({
          documentId: document.id,
          kind: "file",
          title: document.title,
        }),
      );
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-all/chat",
      );
    },
  );

  it("keeps a cross-Tenant Document URL out of the current Room Context", async () => {
    const runtime = createTestTeamHubRuntime();

    await renderRoomChat(runtime, testQueryClient());
    const editor = await screen.findByLabelText("Message Room");
    await waitFor(() =>
      expect(
        runtime.server.requestsTo("GET", "/v0/rooms/{roomId}/documents").length,
      ).toBeGreaterThan(0),
    );
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", {
      value: {
        getData: () =>
          `${window.location.origin}/t/tenant-other/documents/document-private`,
      },
    });
    act(() => {
      editor.dispatchEvent(paste);
    });

    expect(paste.defaultPrevented).toBe(true);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Document cannot be shared in this Room.",
    );
    expect(
      runtime.server.requestsTo(
        "PUT",
        "/v0/rooms/{roomId}/documents/{documentId}",
      ),
    ).toHaveLength(0);
    expect(
      within(
        screen.getByRole("group", { name: "Composer references" }),
      ).queryByRole("button", { name: /Open/ }),
    ).toBeNull();
  });
});
