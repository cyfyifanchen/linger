import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  createDocumentTestRuntime,
  seedRoomUpload,
} from "@/test/document-scenarios";

import { ArtifactPreviewSurface } from "./artifact-preview-surface";
import {
  isBlockedExecutableArtifact,
  resetDesktopArtifactFileStoreForTests,
  type DesktopArtifactFilesApi,
} from "./desktop-artifact-files";
import { MessageFileAttachment } from "./message-file-attachment";

function stubDesktopArtifactFiles(
  overrides: Partial<DesktopArtifactFilesApi> = {},
  platform: "darwin" | "win32" | "linux" = "darwin",
) {
  const api: DesktopArtifactFilesApi = {
    openWithDefaultApp: vi.fn(async () => ({
      ok: true as const,
      path: "/tmp/cache/report.xlsx",
      cached: false,
    })),
    downloadFile: vi.fn(async () => ({
      ok: true as const,
      path: "/Users/test/Downloads/report.xlsx",
      sizeBytes: 2048,
    })),
    revealInFolder: vi.fn(async () => ({
      ok: true as const,
      path: "/Users/test/Downloads/report.xlsx",
      redownloaded: false,
    })),
    ...overrides,
  };
  Object.defineProperty(window, "lingerDesktop", {
    configurable: true,
    value: {
      artifactFiles: api,
      platform,
    },
    writable: true,
  });
  return api;
}

afterEach(() => {
  cleanup();
  resetDesktopArtifactFileStoreForTests();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  vi.restoreAllMocks();
});

describe("desktop output file actions", () => {
  it("hides all desktop actions and custom context menu in web browsers", () => {
    const runtime = createDocumentTestRuntime();
    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MessageFileAttachment
          documentId="doc-web-1"
          filename="Q3-model.xlsx"
          mediaType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          onOpen={vi.fn()}
          sizeBytes={1800000}
          versionId="ver-web-1"
        />
      </TeamHubRuntimeProvider>,
    );

    expect(
      screen.queryByRole("button", { name: /Open .* with default app/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Show .* in Finder/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Download Q3-model.xlsx" }),
    ).toBeInTheDocument();

    const card = document.querySelector("[data-message-file-item]")!;
    fireEvent.contextMenu(card);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("replaces Download in-place with Show in Finder on single-file cards and supports right-click copy", async () => {
    let resolveOpen!: (
      value: Awaited<ReturnType<DesktopArtifactFilesApi["openWithDefaultApp"]>>,
    ) => void;
    const api = stubDesktopArtifactFiles({
      openWithDefaultApp: vi.fn(
        () =>
          new Promise<
            Awaited<ReturnType<DesktopArtifactFilesApi["openWithDefaultApp"]>>
          >((resolve) => {
            resolveOpen = resolve;
          }),
      ),
      revealInFolder: vi.fn(async () => ({
        ok: true as const,
        path: "/Users/test/Downloads/Q3-model.xlsx",
        redownloaded: true,
      })),
    });
    const runtime = createDocumentTestRuntime();
    const onOpen = vi.fn();

    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MessageFileAttachment
          documentId="doc-1"
          filename="Q3-model.xlsx"
          mediaType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          onOpen={onOpen}
          sizeBytes={1800000}
          versionId="ver-1"
        />
      </TeamHubRuntimeProvider>,
    );

    // Undownloaded state: exactly 2 action buttons (Open with default app + Download).
    const openBtn = screen.getByRole("button", {
      name: "Open Q3-model.xlsx with default app",
    });
    const downloadBtn = screen.getByRole("button", {
      name: "Download Q3-model.xlsx",
    });
    expect(openBtn).toBeInTheDocument();
    expect(downloadBtn).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Show .* in Finder/i }),
    ).not.toBeInTheDocument();

    // Open with default app shows loading subtitle then feedback toast.
    fireEvent.click(openBtn);
    expect(screen.getByText("Opening with default app...")).toBeInTheDocument();
    resolveOpen({
      ok: true,
      path: "/tmp/cache/Q3-model.xlsx",
      cached: false,
    });
    await waitFor(() =>
      expect(
        screen.getByText("Opened Q3-model.xlsx with default app"),
      ).toBeInTheDocument(),
    );

    // Download transitions the second slot in-place from Download to Show in Finder.
    fireEvent.click(downloadBtn);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Show Q3-model.xlsx in Finder" }),
      ).toBeInTheDocument(),
    );
    expect(
      screen.queryByRole("button", { name: /Download Q3-model\.xlsx/i }),
    ).not.toBeInTheDocument();

    // Clicking Show in Finder reports redownload recovery when file was deleted.
    fireEvent.click(
      screen.getByRole("button", { name: "Show Q3-model.xlsx in Finder" }),
    );
    await waitFor(() =>
      expect(
        screen.getByText(/Original file was moved or deleted/i),
      ).toBeInTheDocument(),
    );

    // Right-click menu exposes secondary Download a copy without crowding the card.
    const card = document.querySelector("[data-message-file-item]")!;
    fireEvent.contextMenu(card, { clientX: 120, clientY: 160 });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: "Preview in Linger" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: "Open with default app" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: "Show in Finder" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Download a copy" }));
    await waitFor(() =>
      expect(api.downloadFile).toHaveBeenCalledWith(
        expect.objectContaining({
          documentId: "doc-1",
          filename: "Q3-model.xlsx",
          saveCopy: true,
        }),
      ),
    );
  });

  it("blocks executable scripts from Open with default app while allowing Download -> Show in Explorer", async () => {
    stubDesktopArtifactFiles({}, "win32");
    expect(
      isBlockedExecutableArtifact("reset.command", undefined, "darwin"),
    ).toBe(true);
    expect(isBlockedExecutableArtifact("script.js", undefined, "win32")).toBe(
      true,
    );

    const runtime = createDocumentTestRuntime();
    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MessageFileAttachment
          documentId="doc-exec"
          filename="reset-local-cache.command"
          mediaType="application/octet-stream"
          onOpen={vi.fn()}
          sizeBytes={4096}
          versionId="ver-exec"
        />
      </TeamHubRuntimeProvider>,
    );

    expect(
      screen.queryByRole("button", { name: /default app/i }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Download reset-local-cache.command",
      }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", {
          name: "Show reset-local-cache.command in Explorer",
        }),
      ).toBeInTheDocument(),
    );

    // Context menu also omits Open with default app for executable files.
    const card = document.querySelector("[data-message-file-item]")!;
    fireEvent.contextMenu(card);
    expect(
      screen.queryByRole("menuitem", { name: "Open with default app" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: "Show in Explorer" }),
    ).toBeInTheDocument();
  });

  it("syncs preview header and non-previewable fallback buttons on Desktop and respects executable guard", async () => {
    const api = stubDesktopArtifactFiles();
    const runtime = createDocumentTestRuntime();
    const keyDoc = await seedRoomUpload(runtime, "launch-deck", {
      file: new File(["keynote-binary-placeholder"], "launch-deck.key", {
        type: "application/vnd.apple.keynote",
      }),
      representationFormat: "key",
    });

    const { rerender } = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <ArtifactPreviewSurface node={keyDoc} />
      </TeamHubRuntimeProvider>,
    );

    await waitFor(() =>
      expect(
        document.querySelector("[data-fallback-open-default]"),
      ).toBeInTheDocument(),
    );
    expect(
      screen.getByText(
        "This format cannot be previewed here. Open it directly with your default app.",
      ),
    ).toBeInTheDocument();
    expect(
      document.querySelector("[data-preview-open-default]"),
    ).toBeInTheDocument();

    // Download from fallback switches BOTH header and fallback to Show in Finder.
    const fallbackDownload = screen.getByRole("button", { name: "Download" });
    fireEvent.click(fallbackDownload);
    await waitFor(() => {
      expect(
        document.querySelector("[data-fallback-reveal-folder]"),
      ).toBeInTheDocument();
      expect(
        document.querySelector("[data-preview-reveal-folder]"),
      ).toBeInTheDocument();
    });
    expect(api.downloadFile).toHaveBeenCalledTimes(1);

    // Executable non-previewable file hides Open with default app, resets
    // downloaded state cleanly (no leaked "Downloaded" / "Download again" from
    // keyDoc), and renders safety note.
    const cmdDoc = await seedRoomUpload(runtime, "reset-local-cache", {
      file: new File(["#!/bin/sh\necho hi\n"], "reset-local-cache.command", {
        type: "application/octet-stream",
      }),
      representationFormat: "command",
    });
    rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <ArtifactPreviewSurface node={cmdDoc} />
      </TeamHubRuntimeProvider>,
    );
    await waitFor(() =>
      expect(
        document.querySelector("[data-executable-safety-note]"),
      ).toBeInTheDocument(),
    );
    expect(
      document.querySelector("[data-fallback-open-default]"),
    ).not.toBeInTheDocument();
    expect(
      document.querySelector("[data-preview-open-default]"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Download" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Downloaded")).not.toBeInTheDocument();
  });

  it("discards stale IPC completions across document switches and keeps image lightbox download on Desktop", async () => {
    let resolveFirstOpen!: (value: { ok: false; code: "OPEN_FAILED" }) => void;
    const openPromise = new Promise<{ ok: false; code: "OPEN_FAILED" }>(
      (resolve) => {
        resolveFirstOpen = resolve;
      },
    );
    const api = stubDesktopArtifactFiles({
      openWithDefaultApp: vi.fn(() => openPromise),
    });
    const runtime = createDocumentTestRuntime();
    const { rerender } = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MessageFileAttachment
          documentId="doc_first"
          filename="first.pdf"
          mediaType="application/pdf"
          onOpen={vi.fn()}
          previewEnabled
          versionId="ver_first"
        />
      </TeamHubRuntimeProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Open first.pdf with default app" }),
    );
    expect(api.openWithDefaultApp).toHaveBeenCalledWith({
      documentId: "doc_first",
      filename: "first.pdf",
      mediaType: "application/pdf",
    });

    // Switch to another document while the first IPC call is still pending.
    rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MessageFileAttachment
          documentId="doc_second"
          filename="second.pdf"
          mediaType="application/pdf"
          onOpen={vi.fn()}
          previewEnabled
          versionId="ver_second"
        />
      </TeamHubRuntimeProvider>,
    );

    resolveFirstOpen({ ok: false, code: "OPEN_FAILED" });
    await waitFor(() => {
      expect(
        screen.queryByText(
          "Could not open with default app. Try showing it in folder instead.",
        ),
      ).not.toBeInTheDocument();
    });

    // Trailing-dot executable names stay blocked consistently on Web and Desktop.
    expect(
      isBlockedExecutableArtifact("run.command.", undefined, "darwin"),
    ).toBe(true);

    // Inline chat image viewer still receives a working Download button on Desktop.
    const imgDoc = await seedRoomUpload(runtime, "diagram", {
      file: new File([new Uint8Array([137, 80, 78, 71])], "diagram.png", {
        type: "image/png",
      }),
      representationFormat: "png",
    });
    const createUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:http://localhost/diagram-img");
    try {
      rerender(
        <TeamHubRuntimeProvider runtime={runtime}>
          <MessageFileAttachment
            documentId={imgDoc.id}
            filename="diagram.png"
            mediaType="image/png"
            onOpen={vi.fn()}
            previewEnabled
            sourceFilename="diagram.png"
            versionId={imgDoc.current_version!.id}
          />
        </TeamHubRuntimeProvider>,
      );
      const previewBtn = await screen.findByRole("button", {
        name: "Preview diagram.png",
      });
      fireEvent.click(previewBtn);
      expect(
        screen.getByRole("button", { name: "Download diagram.png" }),
      ).toBeInTheDocument();
    } finally {
      createUrl.mockRestore();
    }
  });

  it("resets pending state/toasts on A -> B -> A switches and clears failed download state after revealInFolder succeeds", async () => {
    let resolveOpenA!: (value: { ok: true; path: string }) => void;
    const openAPromise = new Promise<{ ok: true; path: string }>((resolve) => {
      resolveOpenA = resolve;
    });
    const api = stubDesktopArtifactFiles({
      downloadFile: vi.fn(async () => ({
        code: "DOWNLOAD_FAILED" as const,
        ok: false as const,
      })),
      openWithDefaultApp: vi.fn(() => openAPromise),
      revealInFolder: vi.fn(async () => ({
        ok: true as const,
        path: "/Users/alice/Downloads/report.pdf",
        redownloaded: false,
      })),
    });
    const runtime = createDocumentTestRuntime();
    const { rerender } = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MessageFileAttachment
          documentId="doc_a"
          filename="a.pdf"
          mediaType="application/pdf"
          onOpen={vi.fn()}
          previewEnabled
        />
      </TeamHubRuntimeProvider>,
    );

    // Start open on A, switch to B, finish A's IPC while away, then return to A:
    // A's Open button must NOT remain stuck disabled with an infinite spinner.
    const openABtn = screen.getByRole("button", {
      name: "Open a.pdf with default app",
    });
    fireEvent.click(openABtn);
    expect(openABtn).toBeDisabled();

    rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MessageFileAttachment
          documentId="doc_b"
          filename="b.pdf"
          mediaType="application/pdf"
          onOpen={vi.fn()}
          previewEnabled
        />
      </TeamHubRuntimeProvider>,
    );
    resolveOpenA({ ok: true, path: "/Users/alice/cache/a.pdf" });
    await Promise.resolve();

    rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MessageFileAttachment
          documentId="doc_a"
          filename="a.pdf"
          mediaType="application/pdf"
          onOpen={vi.fn()}
          previewEnabled
        />
      </TeamHubRuntimeProvider>,
    );
    expect(
      screen.getByRole("button", { name: "Open a.pdf with default app" }),
    ).toBeEnabled();

    // Failing a download enters error state; succeeding via Show in Finder clears it.
    fireEvent.click(screen.getByRole("button", { name: "Download a.pdf" }));
    await waitFor(() =>
      expect(
        document.querySelector("[data-message-file-item]"),
      ).toHaveAttribute("data-download-status", "error"),
    );

    fireEvent.contextMenu(document.querySelector("[data-message-file-item]")!);
    fireEvent.click(screen.getByRole("menuitem", { name: "Show in Finder" }));
    await waitFor(() =>
      expect(
        document.querySelector("[data-message-file-item]"),
      ).toHaveAttribute("data-download-status", "done"),
    );
    expect(api.revealInFolder).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Download failed")).not.toBeInTheDocument();
  });

  it("hides Open with default app in both inline actions and right-click context menu for online documents", () => {
    stubDesktopArtifactFiles();
    const runtime = createDocumentTestRuntime();
    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MessageFileAttachment
          documentId="doc-online-1"
          filename="Architecture Spec"
          isOnlineDocument
          mediaType="text/markdown"
          onOpen={vi.fn()}
          previewEnabled
        />
      </TeamHubRuntimeProvider>,
    );

    expect(
      screen.queryByRole("button", { name: /Open .* with default app/i }),
    ).not.toBeInTheDocument();

    fireEvent.contextMenu(document.querySelector("[data-message-file-item]")!);
    expect(screen.getByRole("menu")).toBeVisible();
    expect(
      screen.queryByRole("menuitem", { name: "Open with default app" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: "Preview in Linger" }),
    ).toBeVisible();
  });
});
