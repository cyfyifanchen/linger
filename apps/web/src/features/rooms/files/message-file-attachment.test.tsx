import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createDocumentTestRuntime,
  seedRoomUpload,
} from "@/test/document-scenarios";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import type { TestRouteRequest } from "@/test/teamhub-test-server";
import * as loader from "./artifact-preview-loader";
import { MessageFileAttachment } from "./message-file-attachment";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

async function fixture() {
  const runtime = createDocumentTestRuntime();

  const document = await seedRoomUpload(runtime, "inline-image", {
    representationFormat: "png",
    file: new File(["image bytes"], "photo.png", { type: "image/png" }),
  });
  const versionId = document.current_version!.id;
  const createUrl = vi.fn(() => "blob:photo");
  const revokeUrl = vi.fn();
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = createUrl;
      static override revokeObjectURL = revokeUrl;
    },
  );
  const onOpen = vi.fn();
  const props = {
    documentId: document.id,
    versionId,
    filename: "photo.png",
    mediaType: "image/png",
    onOpen,
  };
  const element = (overrides = {}) => (
    <TeamHubRuntimeProvider runtime={runtime}>
      <MessageFileAttachment {...props} {...overrides} />
    </TeamHubRuntimeProvider>
  );
  return {
    runtime,
    document,
    versionId,
    createUrl,
    revokeUrl,
    onOpen,
    element,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("MessageFileAttachment", () => {
  it("shows the exact image Version in the chat and enlarges it in a viewer", async () => {
    const f = await fixture();
    const getVersion = countVersionReads(f.runtime);
    const view = render(f.element());
    expect(
      await screen.findByRole("img", { name: "photo.png" }),
    ).toHaveAttribute("src", "blob:photo");
    expect(getVersion).toHaveBeenCalledWith(
      expect.objectContaining({ params: { documentVersionId: f.versionId } }),
    );
    // The image itself, not a file item with a thumbnail.
    expect(screen.queryByText("photo.png")).not.toBeInTheDocument();
    expect(screen.queryByText("Image")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Preview photo.png" }));
    expect(f.onOpen).not.toHaveBeenCalled();
    const viewer = screen.getByRole("dialog", { name: "Image photo.png" });
    expect(viewer.querySelector("img")).toHaveAttribute("src", "blob:photo");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(f.createUrl).toHaveBeenCalledOnce();
    expect(f.revokeUrl).not.toHaveBeenCalled();
    view.unmount();
    expect(f.revokeUrl).toHaveBeenCalledExactlyOnceWith("blob:photo");
  });

  it("downloads a file under its stored name and shows completed status", async () => {
    const f = await fixture();
    const blob = new Blob(["report"]);
    const download = vi
      .spyOn(f.runtime.client, "downloadLatestDocument")
      .mockResolvedValue({ blob, mediaType: "application/pdf" });
    const save = vi
      .spyOn(loader, "triggerArtifactDownload")
      .mockImplementation(() => {});
    render(
      f.element({
        downloadFilename: "Q3: report.pdf",
        filename: "Q3 report",
        mediaType: "application/pdf",
        sizeBytes: 1024,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Download Q3 report" }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledExactlyOnceWith(blob, "Q3- report.pdf"),
    );
    expect(download).toHaveBeenCalledExactlyOnceWith(
      f.document.id,
      expect.objectContaining({
        onProgress: expect.any(Function),
        signal: expect.any(AbortSignal),
      }),
    );
    expect(screen.getByRole("status")).toHaveTextContent("Downloaded");
    expect(screen.getByRole("status").closest("button")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Download Q3 report again" }),
    ).toBeVisible();
  });

  it("shows preparing and determinate progress, and cancels cleanly", async () => {
    const f = await fixture();
    let capturedOnProgress:
      | ((progress: {
          loadedBytes: number;
          phase: "preparing" | "downloading";
          progress?: number;
          totalBytes?: number;
        }) => void)
      | undefined;
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(f.runtime.client, "downloadLatestDocument").mockImplementation(
      (_documentId, options) => {
        capturedOnProgress = options?.onProgress;
        capturedSignal = options?.signal;
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            reject(
              new DOMException("File download was cancelled.", "AbortError"),
            );
          });
        });
      },
    );

    render(
      f.element({
        filename: "source.m4a",
        mediaType: "audio/mp4",
        sizeBytes: 100 * 1024,
      }),
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Download source.m4a" }),
    );
    expect(screen.getByText("Downloading...")).toBeVisible();

    act(() => {
      capturedOnProgress?.({
        loadedBytes: 0,
        phase: "preparing",
        totalBytes: 100 * 1024,
      });
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Preparing download...",
    );

    act(() => {
      capturedOnProgress?.({
        loadedBytes: 42 * 1024,
        phase: "downloading",
        progress: 0.42,
        totalBytes: 100 * 1024,
      });
    });
    expect(screen.getByText("42% · 42 KB / 100 KB")).toBeVisible();
    expect(
      screen.getByRole("progressbar", {
        name: "Download progress for source.m4a",
      }),
    ).toHaveAttribute("aria-valuenow", "42");

    fireEvent.click(
      screen.getByRole("button", { name: "Cancel downloading source.m4a" }),
    );
    expect(capturedSignal?.aborted).toBe(true);
    expect(screen.getByText("Audio · 100 KB")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Download source.m4a" }),
    ).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows inline failure status and recovers on retry", async () => {
    const f = await fixture();
    const blob = new Blob(["audio bytes"]);
    vi.spyOn(f.runtime.client, "downloadLatestDocument")
      .mockRejectedValueOnce(new Error("Network offline"))
      .mockResolvedValueOnce({ blob, mediaType: "audio/mp4" });
    const save = vi
      .spyOn(loader, "triggerArtifactDownload")
      .mockImplementation(() => {});

    render(
      f.element({
        filename: "source.m4a",
        mediaType: "audio/mp4",
        sizeBytes: 107 * 1024,
      }),
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Download source.m4a" }),
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Download failed");
    expect(alert.closest("button")).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "Retry downloading source.m4a" }),
    );
    await waitFor(() =>
      expect(save).toHaveBeenCalledExactlyOnceWith(blob, "source.m4a"),
    );
    expect(screen.getByRole("status")).toHaveTextContent("Downloaded");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps keyboard focus on the download button across state transitions and handles save errors", async () => {
    const f = await fixture();
    let finish!: (value: { blob: Blob; mediaType: string }) => void;
    vi.spyOn(f.runtime.client, "downloadLatestDocument")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValueOnce({
        blob: new Blob([]),
        mediaType: "audio/mp4",
      });
    const save = vi
      .spyOn(loader, "triggerArtifactDownload")
      .mockImplementationOnce(() => {
        throw new Error("Disk full");
      })
      .mockImplementationOnce(() => {});

    const view = render(
      f.element({
        filename: "source.m4a",
        mediaType: "audio/mp4",
        sizeBytes: 12,
      }),
    );

    const downloadButton = screen.getByRole("button", {
      name: "Download source.m4a",
    });
    downloadButton.focus();
    fireEvent.click(downloadButton);
    const cancelButton = screen.getByRole("button", {
      name: "Cancel downloading source.m4a",
    });
    expect(cancelButton).toBe(downloadButton);
    expect(document.activeElement).toBe(downloadButton);

    await act(async () => {
      finish({ blob: new Blob(["ok"]), mediaType: "audio/mp4" });
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Download failed",
    );
    expect(document.activeElement).toBe(downloadButton);

    // Retry with an empty 0-byte export: completed status must not inherit stale 12 B.
    fireEvent.click(downloadButton);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("status")).toHaveTextContent("Downloaded");
    expect(screen.queryByText(/12 B/)).not.toBeInTheDocument();

    // Switching to another document resets to idle immediately on first render.
    view.rerender(
      f.element({
        documentId: "other-doc",
        filename: "other.m4a",
        mediaType: "audio/mp4",
        sizeBytes: 512,
      }),
    );
    expect(screen.queryByText("Downloaded")).not.toBeInTheDocument();
    expect(screen.getByText("Audio · 512 B")).toBeVisible();
  });

  it("aborts and resets cleanly when download availability toggles off and back on", async () => {
    const f = await fixture();
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(f.runtime.client, "downloadLatestDocument").mockImplementation(
      (_documentId, options) => {
        capturedSignal = options?.signal;
        return new Promise(() => {});
      },
    );

    const view = render(
      f.element({
        filename: "source.m4a",
        mediaType: "audio/mp4",
        sizeBytes: 1024,
      }),
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Download source.m4a" }),
    );
    expect(
      screen.getByRole("button", { name: "Cancel downloading source.m4a" }),
    ).toBeVisible();

    view.rerender(
      f.element({
        disabled: true,
        filename: "source.m4a",
        mediaType: "audio/mp4",
        sizeBytes: 1024,
      }),
    );
    expect(capturedSignal?.aborted).toBe(true);

    view.rerender(
      f.element({
        disabled: false,
        filename: "source.m4a",
        mediaType: "audio/mp4",
        sizeBytes: 1024,
      }),
    );
    expect(
      screen.getByRole("button", { name: "Download source.m4a" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Cancel downloading source.m4a" }),
    ).not.toBeInTheDocument();
  });

  it("flushes throttled unknown-length byte progress after the window elapses", async () => {
    vi.useFakeTimers();
    try {
      const f = await fixture();
      let capturedOnProgress:
        | ((progress: {
            loadedBytes: number;
            phase: "preparing" | "downloading";
            progress?: number;
            totalBytes?: number;
          }) => void)
        | undefined;
      vi.spyOn(f.runtime.client, "downloadLatestDocument").mockImplementation(
        (_documentId, options) => {
          capturedOnProgress = options?.onProgress;
          return new Promise(() => {});
        },
      );

      render(
        f.element({
          filename: "archive.zip",
          mediaType: "application/zip",
        }),
      );

      fireEvent.click(
        screen.getByRole("button", { name: "Download archive.zip" }),
      );
      act(() => {
        capturedOnProgress?.({ loadedBytes: 0, phase: "downloading" });
        capturedOnProgress?.({ loadedBytes: 64 * 1024, phase: "downloading" });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60);
      });
      expect(screen.getByText("Downloading · 64 KB")).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers no download for an unavailable file", async () => {
    const f = await fixture();
    render(f.element({ disabled: true, mediaType: "application/pdf" }));
    expect(
      screen.queryByRole("button", { name: /^Download/ }),
    ).not.toBeInTheDocument();
  });

  it.each([
    { disabled: true },
    { previewEnabled: false },
    { sizeBytes: 51 * 1024 * 1024 },
    { mediaType: "text/html" },
    { versionId: undefined },
    { filename: "page.html", mediaType: "text/html" },
    { filename: "diagram.svg", mediaType: "image/svg+xml" },
  ])(
    "keeps non-previewable attachments as icon items without fetching: %j",
    async (overrides) => {
      const f = await fixture();
      const getVersion = countVersionReads(f.runtime);
      render(f.element(overrides));
      expect(screen.queryByRole("img")).not.toBeInTheDocument();
      expect(screen.getByText(overrides.filename ?? "photo.png")).toBeVisible();
      expect(getVersion).not.toHaveBeenCalled();
    },
  );

  it.each(["download", "decode", "oversize"])(
    "falls back to the file icon on %s failure",
    async (failure) => {
      const f = await fixture();
      if (failure === "download")
        vi.spyOn(f.runtime.client, "downloadDocumentVersion").mockRejectedValue(
          new Error("unavailable"),
        );
      if (failure === "oversize") {
        const version = await readDocumentVersion(
          f.runtime.client,
          f.versionId,
        );
        f.runtime.server.on(
          "GET",
          "/v0/document-versions/{documentVersionId}",
          () => ({
            ...version,
            size_bytes: 51 * 1024 * 1024,
          }),
        );
      }
      render(f.element());
      if (failure === "decode") fireEvent.error(await screen.findByRole("img"));
      expect(await screen.findByText("photo.png")).toBeVisible();
      expect(screen.queryByRole("img")).not.toBeInTheDocument();
      fireEvent.click(
        screen.getByRole("button", { name: "Preview photo.png" }),
      );
      expect(f.onOpen).toHaveBeenCalledOnce();
    },
  );

  it("defers the transfer until near the viewport and disconnects the observer", async () => {
    const f = await fixture();
    let enter: () => void = () => {};
    const disconnect = vi.fn();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback) {
          enter = () =>
            callback(
              [{ isIntersecting: true } as IntersectionObserverEntry],
              this as unknown as IntersectionObserver,
            );
        }
        observe = vi.fn();
        disconnect = disconnect;
      },
    );
    const getVersion = countVersionReads(f.runtime);
    render(f.element());
    expect(getVersion).not.toHaveBeenCalled();
    act(() => enter());
    expect(await screen.findByRole("img")).toBeVisible();
    expect(disconnect).toHaveBeenCalled();
  });

  it("keeps a transfer across unrelated rerenders and disposes a late response after unmount", async () => {
    const f = await fixture();
    const version = await readDocumentVersion(f.runtime.client, f.versionId);
    let finish!: (preview: loader.LoadedArtifactPreview) => void;
    const load = vi.spyOn(loader, "loadArtifactPreview").mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const dispose = vi.fn();
    const view = render(f.element());
    view.rerender(f.element({ onOpen: vi.fn(), subtitle: "new label" }));
    expect(load).toHaveBeenCalledOnce();
    const signal = load.mock.calls[0]![0].signal;
    view.unmount();
    expect(signal.aborted).toBe(true);
    await act(async () =>
      finish({
        decision: { kind: "image" },
        dispose,
        objectUrl: "blob:late",
        version,
      }),
    );
    await waitFor(() => expect(dispose).toHaveBeenCalledOnce());
  });

  it("releases the previous image when its Version changes", async () => {
    const f = await fixture();
    const version = await readDocumentVersion(f.runtime.client, f.versionId);
    f.runtime.server.on(
      "GET",
      "/v0/document-versions/{documentVersionId}",
      ({ params }) => ({ ...version, id: params.documentVersionId }),
    );
    const content = await f.runtime.client.downloadDocumentVersion(f.versionId);
    vi.spyOn(f.runtime.client, "downloadDocumentVersion").mockResolvedValue(
      content,
    );
    const view = render(f.element());
    await screen.findByRole("img");
    view.rerender(f.element({ versionId: "version-next" }));
    await screen.findByRole("img");
    expect(f.revokeUrl).toHaveBeenCalledExactlyOnceWith("blob:photo");
    expect(f.createUrl).toHaveBeenCalledTimes(2);
  });

  it("plays a video in the chat from its content URL without downloading it", async () => {
    const f = await fixture();
    const download = vi.spyOn(f.runtime.client, "downloadDocumentVersion");
    render(f.element({ filename: "clip.mp4", mediaType: "video/mp4" }));
    const video = await screen.findByLabelText("clip.mp4");
    await waitFor(() =>
      expect(video).toHaveAttribute(
        "src",
        expect.stringContaining(`/v0/document-versions/${f.versionId}/content`),
      ),
    );
    expect(video).toHaveAttribute("controls");
    expect(video).toHaveAttribute("preload", "metadata");
    expect(screen.queryByText("clip.mp4")).not.toBeInTheDocument();
    expect(download).not.toHaveBeenCalled();

    fireEvent.error(video);
    expect(await screen.findByText("clip.mp4")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Preview clip.mp4" }));
    expect(f.onOpen).toHaveBeenCalledOnce();
  });

  it("keeps audio as a file item", async () => {
    const f = await fixture();
    render(f.element({ filename: "song.mp3", mediaType: "audio/mpeg" }));
    expect(screen.getByText("song.mp3")).toBeVisible();
    expect(screen.queryByLabelText("song.mp3")).not.toBeInTheDocument();
  });

  it("renders watercolor cover cards for file attachments and pure-white cards for online documents", async () => {
    const f = await fixture();
    const { container, rerender } = render(
      f.element({
        filename: "architecture-spec.pdf",
        mediaType: "application/pdf",
        sizeBytes: 2048,
      }),
    );
    const pdfCard = container.querySelector("[data-message-file-item]");
    expect(pdfCard).toHaveAttribute("data-file-variant", "attachment");
    expect(pdfCard).toHaveClass("card-file-watercolor");
    expect(pdfCard?.parentElement).toHaveClass(
      "w-(--chat-card-file-width)",
      "max-w-full",
      "min-w-0",
    );
    expect(
      pdfCard?.querySelectorAll(".card-file-glow-layers img"),
    ).toHaveLength(4);
    expect(
      pdfCard?.querySelector('.card-file-cover-stage[data-kind="pdf"]'),
    ).not.toBeNull();

    rerender(
      f.element({
        actionLabel: "Open",
        filename: "untitled",
        isOnlineDocument: true,
        mediaType: "text/markdown",
        typeLabel: "Online document",
      }),
    );
    const docCard = container.querySelector("[data-message-file-item]");
    expect(docCard).toHaveAttribute("data-file-variant", "online-document");
    expect(docCard).toHaveClass("card-online-doc");
    expect(docCard).not.toHaveClass("card-file-watercolor");
    expect(docCard?.parentElement).toHaveClass(
      "w-(--chat-card-width)",
      "max-w-full",
      "min-w-0",
    );
  });

  it("derives cover palettes from resolved file kind and real extensions", async () => {
    const f = await fixture();
    const { container, rerender } = render(
      f.element({
        filename: "key",
        mediaType: "application/octet-stream",
        sizeBytes: 128,
      }),
    );
    expect(
      container.querySelector(
        '.card-file-cover-stage[data-cover-palette="default"]',
      ),
    ).not.toBeNull();

    rerender(
      f.element({
        filename: "md",
        mediaType: "application/octet-stream",
        sizeBytes: 128,
      }),
    );
    expect(
      container.querySelector(
        '.card-file-cover-stage[data-cover-palette="default"]',
      ),
    ).not.toBeNull();

    rerender(
      f.element({
        filename: "quarterly-deck",
        mediaType:
          "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        sizeBytes: 4096,
      }),
    );
    expect(
      container.querySelector(
        '.card-file-cover-stage[data-kind="presentation"][data-cover-palette="pptx"]',
      ),
    ).not.toBeNull();

    rerender(
      f.element({
        filename: "quarterly-brief",
        mediaType:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        sizeBytes: 4096,
      }),
    );
    expect(
      container.querySelector(
        '.card-file-cover-stage[data-cover-palette="docx"]',
      ),
    ).not.toBeNull();
  });
});

// Serves the seeded Version and records each metadata read.
function countVersionReads(runtime: TestTeamHubRuntime) {
  const read = vi.fn(({ params }: TestRouteRequest) =>
    runtime.seed.documentVersions.get(params.documentVersionId!),
  );
  runtime.server.on("GET", "/v0/document-versions/{documentVersionId}", read);
  return read;
}

function readDocumentVersion(client: TeamHubClient, documentVersionId: string) {
  return teamHubData(
    client.api.GET("/v0/document-versions/{documentVersionId}", {
      params: { path: { documentVersionId } },
    }),
  );
}
