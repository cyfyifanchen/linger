import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TeamHubRuntimeProvider,
  type TeamHubDocumentPreviewTarget,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubArtifactTreePreviewItem,
  TeamHubMessageArtifactTreeSegment,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  folderBadgeTone,
  folderHasMixedTypes,
  resetDesktopArtifactZipStoreForTests,
  safeZipDownloadName,
} from "./desktop-artifact-folders";
import { FolderFanCard } from "./folder-fan-card";

function makeItems(count: number, ext = "md", mediaType = "text/markdown") {
  const list: TeamHubArtifactTreePreviewItem[] = [];
  for (let i = 0; i < count; i++) {
    const prefix = String(i).padStart(2, "0");
    list.push({
      document_id: `doc_${i}`,
      document_version_id: `ver_${i}`,
      excerpt: `Summary line for item ${prefix}.`,
      media_type: mediaType,
      name: `${prefix}-section.${ext}`,
      relative_path: `${prefix}-section.${ext}`,
      size_bytes: (12 + i) * 1024,
    });
  }
  return list;
}

function renderCard(
  segment: TeamHubMessageArtifactTreeSegment,
  options: {
    onOpenArtifact?: (document: TeamHubDocumentPreviewTarget) => void;
    roomId?: string;
    runtime?: ReturnType<typeof createTestTeamHubRuntime>;
  } = {},
) {
  const runtime = options.runtime ?? createTestTeamHubRuntime();
  const onOpenArtifact =
    options.onOpenArtifact ??
    vi.fn<(document: TeamHubDocumentPreviewTarget) => void>();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <FolderFanCard
          onOpenArtifact={onOpenArtifact}
          roomId={options.roomId ?? "room_1"}
          segment={segment}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { onOpenArtifact, runtime, ...view };
}

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  vi.restoreAllMocks();
});

describe("FolderFanCard", () => {
  it("keeps homogeneous folder badges neutral and tints only mixed file types", () => {
    const mdOnly = makeItems(3, "md", "text/markdown");
    expect(folderHasMixedTypes(mdOnly)).toBe(false);
    expect(folderBadgeTone("MD", false)).toBe("neutral");

    const mixed: TeamHubArtifactTreePreviewItem[] = [
      mdOnly[0]!,
      { ...mdOnly[1]!, media_type: "application/pdf", name: "spec.pdf" },
    ];
    expect(folderHasMixedTypes(mixed)).toBe(true);
    expect(folderBadgeTone("PDF", true)).toBe("pdf");
    expect(folderBadgeTone("MD", true)).toBe("neutral");
    expect(safeZipDownloadName("room/sub/map:v3?.8")).toBe("map_v3_.8.zip");
  });

  it("renders sculpted 3-card fan pocket, expands horizontal rail, selects single doc preview, and steps across 10 files", async () => {
    const allItems = makeItems(10);
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/document-publication-groups/{publicationGroupId}/items",
      () => ({
        file_count: allItems.length,
        items: allItems,
        publication_group_id: "document_publication_group_map",
        root_path: "linger-test-map-v3.8",
        total_bytes: 238 * 1024,
      }),
    );

    const segment: TeamHubMessageArtifactTreeSegment = {
      content: "linger-test-map-v3.8",
      directory_count: 1,
      file_count: 10,
      preview_items: allItems.slice(0, 3),
      publication_group_id: "document_publication_group_map",
      root_path: "linger-test-map-v3.8",
      total_bytes: 238 * 1024,
      type: "artifact_tree",
    };

    const { container, onOpenArtifact } = renderCard(segment, { runtime });

    // Collapsed fan puts item 0 in the center sheet, 1 left, 2 right, all neutral MD.
    const trigger = screen.getByRole("button", {
      name: "Expand folder linger-test-map-v3.8",
    });
    expect(trigger).not.toHaveAttribute("data-legacy-fan");
    expect(
      container.querySelector(
        ".folder-fan-sheet.is-mid .folder-fan-mini-title",
      ),
    ).toHaveTextContent("00-section");
    expect(
      container.querySelector(
        ".folder-fan-sheet.is-left .folder-fan-mini-title",
      ),
    ).toHaveTextContent("01-section");
    expect(
      container.querySelector(
        ".folder-fan-sheet.is-right .folder-fan-mini-title",
      ),
    ).toHaveTextContent("02-section");
    expect(
      container.querySelector(".folder-fan-mini-badge[class*='tone-']"),
    ).toBeNull();

    // Expand horizontal rail and wait for all 10 files.
    fireEvent.click(trigger);
    const ninth = await screen.findByRole("button", {
      name: "Open 09-section.md",
    });
    expect(ninth).toBeInTheDocument();
    expect(screen.getByText("1\u20133 / 10")).toBeVisible();

    // Step forward by 2 cards.
    fireEvent.click(screen.getByRole("button", { name: "Next files" }));
    expect(screen.getByText("3\u20135 / 10")).toBeVisible();

    // Clicking a single card opens preview in the right panel and highlights the card.
    const thirdCard = screen.getByRole("button", {
      name: "Open 02-section.md",
    });
    fireEvent.click(thirdCard);
    expect(onOpenArtifact).toHaveBeenCalledWith({
      current_version: { id: "ver_2" },
      id: "doc_2",
      title: "02-section.md",
    });
    expect(thirdCard).toHaveClass("is-selected");
    expect(thirdCard).toHaveAttribute("aria-pressed", "true");

    // Web gracefully degrades primary footer action to Browse folder modal.
    fireEvent.click(screen.getByRole("button", { name: "Browse folder" }));
    const dialog = await screen.findByRole("dialog", {
      name: "linger-test-map-v3.8",
    });
    const filter = within(dialog).getByRole("searchbox", {
      name: "Filter files\u2026",
    });
    fireEvent.change(filter, { target: { value: "08-section" } });
    fireEvent.click(
      within(dialog).getByRole("button", { name: /08-section\.md/ }),
    );
    expect(onOpenArtifact).toHaveBeenLastCalledWith({
      current_version: { id: "ver_8" },
      id: "doc_8",
      title: "08-section.md",
    });
  });

  it("hides stepper when <= 3 files and routes Desktop primary action to Finder and ZIP download", async () => {
    const items = makeItems(3);
    const openFolder = vi.fn(async () => ({
      ok: true as const,
      path: "/Users/alice/artifact-folders/g1/briefs",
    }));
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      artifactFolders: { openFolder },
      platform: "darwin",
    };

    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on(
        "GET",
        "/v0/document-publication-groups/{publicationGroupId}/items",
        () => ({
          file_count: 3,
          items,
          publication_group_id: "document_publication_group_small",
          root_path: "briefs",
          total_bytes: 36 * 1024,
        }),
      )
      .on(
        "GET",
        "/v0/document-publication-groups/{publicationGroupId}/archive.zip",
        () =>
          new Response(new Uint8Array([0x50, 0x4b, 0x05, 0x06]), {
            headers: { "content-type": "application/zip" },
            status: 200,
          }),
      );

    const createObjectURL = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:http://localhost/briefs-zip");
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    renderCard(
      {
        content: "briefs",
        directory_count: 1,
        file_count: 3,
        preview_items: items,
        publication_group_id: "document_publication_group_small",
        root_path: "briefs",
        total_bytes: 36 * 1024,
        type: "artifact_tree",
      },
      { roomId: "room_9", runtime },
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Expand folder briefs" }),
    );
    await screen.findByRole("button", { name: "Open 02-section.md" });

    // <= 3 items hides stepper controls and range counter.
    expect(screen.queryByRole("button", { name: "Previous files" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Next files" })).toBeNull();

    // Primary ink button opens in Finder on macOS desktop.
    fireEvent.click(screen.getByRole("button", { name: "Open in Finder" }));
    await waitFor(() =>
      expect(openFolder).toHaveBeenCalledWith({
        publicationGroupId: "document_publication_group_small",
        roomId: "room_9",
        rootPath: "briefs",
      }),
    );

    // Secondary soft button downloads ZIP archive.
    fireEvent.click(screen.getByRole("button", { name: "Download ZIP" }));
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledOnce());
  });

  it("degrades legacy messages without preview_items to paper-lines fan cards and fetches on expand", async () => {
    const items = makeItems(2);
    const runtime = createTestTeamHubRuntime();
    const fetchSpy = vi.fn(() => ({
      file_count: 2,
      items,
      publication_group_id: "document_publication_group_legacy",
      root_path: "old-export",
      total_bytes: 25 * 1024,
    }));
    runtime.server.on(
      "GET",
      "/v0/document-publication-groups/{publicationGroupId}/items",
      fetchSpy,
    );

    const { container } = renderCard(
      {
        content: "old-export",
        directory_count: 1,
        file_count: 2,
        publication_group_id: "document_publication_group_legacy",
        root_path: "old-export",
        total_bytes: 25 * 1024,
        type: "artifact_tree",
      },
      { runtime },
    );

    const trigger = screen.getByRole("button", {
      name: "Expand folder old-export",
    });
    expect(trigger).toHaveAttribute("data-legacy-fan", "true");
    expect(container.querySelectorAll(".folder-fan-mini-title")).toHaveLength(
      0,
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    fireEvent.click(trigger);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledOnce());
    expect(
      await screen.findByRole("button", { name: "Open 00-section.md" }),
    ).toBeVisible();
  });

  it("shows an inline error and Retry action when /items fails even with embedded preview_items", async () => {
    const allItems = makeItems(10);
    const runtime = createTestTeamHubRuntime();
    let attempt = 0;
    runtime.server.on(
      "GET",
      "/v0/document-publication-groups/{publicationGroupId}/items",
      () => {
        attempt += 1;
        if (attempt === 1) {
          return new Response(JSON.stringify({ message: "boom" }), {
            headers: { "content-type": "application/json" },
            status: 500,
          });
        }
        return {
          file_count: allItems.length,
          items: allItems,
          publication_group_id: "document_publication_group_partial",
          root_path: "reports",
          total_bytes: 120 * 1024,
        };
      },
    );

    renderCard(
      {
        content: "reports",
        directory_count: 1,
        file_count: 10,
        preview_items: allItems.slice(0, 3),
        publication_group_id: "document_publication_group_partial",
        root_path: "reports",
        total_bytes: 120 * 1024,
        type: "artifact_tree",
      },
      { runtime },
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Expand folder reports" }),
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toBeVisible();
    // Embedded previews remain clickable while the error banner offers Retry.
    expect(
      screen.getByRole("button", { name: "Open 00-section.md" }),
    ).toBeVisible();
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByRole("button", { name: "Open 09-section.md" }),
    ).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("omits Binary file label for empty text excerpts and keeps it for non-text files", async () => {
    const runtime = createTestTeamHubRuntime();
    const mixed: TeamHubArtifactTreePreviewItem[] = [
      {
        document_id: "doc_empty_md",
        document_version_id: "ver_empty_md",
        media_type: "text/markdown",
        name: "empty.md",
        relative_path: "empty.md",
        size_bytes: 0,
      },
      {
        document_id: "doc_bin_png",
        document_version_id: "ver_bin_png",
        media_type: "image/png",
        name: "diagram.png",
        relative_path: "diagram.png",
        size_bytes: 4096,
      },
    ];
    runtime.server.on(
      "GET",
      "/v0/document-publication-groups/{publicationGroupId}/items",
      () => ({
        file_count: 2,
        items: mixed,
        publication_group_id: "document_publication_group_excerpts",
        root_path: "mixed",
        total_bytes: 4096,
      }),
    );

    renderCard(
      {
        content: "mixed",
        directory_count: 1,
        file_count: 2,
        preview_items: mixed,
        publication_group_id: "document_publication_group_excerpts",
        root_path: "mixed",
        total_bytes: 4096,
        type: "artifact_tree",
      },
      { runtime },
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Expand folder mixed" }),
    );
    const mdCard = await screen.findByRole("button", { name: "Open empty.md" });
    const pngCard = screen.getByRole("button", { name: "Open diagram.png" });
    expect(mdCard).not.toHaveTextContent("Binary file");
    expect(pngCard).toHaveTextContent("Binary file");
  });

  it("steps through every file when the rail fits only one preview", async () => {
    const items = makeItems(3);
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/document-publication-groups/{publicationGroupId}/items",
      () => ({
        file_count: items.length,
        items,
        publication_group_id: "narrow",
        root_path: "briefs",
        total_bytes: 2048,
      }),
    );
    const { container } = renderCard(
      {
        content: "briefs",
        directory_count: 1,
        file_count: items.length,
        preview_items: items,
        publication_group_id: "narrow",
        root_path: "briefs",
        total_bytes: 2048,
        type: "artifact_tree",
      },
      { runtime },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Expand folder briefs" }),
    );
    await screen.findByRole("button", { name: "Open 02-section.md" });
    const rail = container.querySelector(".folder-deck-rail-viewport")!;
    Object.defineProperties(rail, {
      clientWidth: { value: 264 },
      scrollWidth: { value: 476 },
    });
    fireEvent.scroll(rail);
    const next = screen.getByRole("button", { name: "Next files" });
    expect(screen.getByText("1 / 3")).toBeVisible();
    fireEvent.click(next);
    expect(screen.getByText("2 / 3")).toBeVisible();
    fireEvent.click(next);
    fireEvent.scroll(rail, { target: { scrollLeft: 212 } });
    expect(screen.getByText("3 / 3")).toBeVisible();
    expect(next).toBeDisabled();
  });

  it("expands safely without TeamHubRuntimeProvider and disables Download ZIP", async () => {
    const previews = makeItems(2);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <FolderFanCard
          onOpenArtifact={vi.fn()}
          segment={{
            content: "offline-folder",
            directory_count: 1,
            file_count: 2,
            preview_items: previews,
            publication_group_id: "document_publication_group_noruntime",
            root_path: "offline-folder",
            total_bytes: 2048,
            type: "artifact_tree",
          }}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Expand folder offline-folder" }),
    );
    expect(
      await screen.findByRole("button", { name: "Open 00-section.md" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Download ZIP" })).toBeDisabled();
  });

  it("downloads Desktop ZIP, persists Show ZIP in Finder across collapse, and handles redownloaded reveal", async () => {
    resetDesktopArtifactZipStoreForTests();
    const items = makeItems(3);
    const downloadZip = vi.fn(async () => ({
      ok: true as const,
      path: "/Users/alice/Downloads/release-bundle.zip",
    }));
    const revealZip = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true as const,
        path: "/Users/alice/Downloads/release-bundle.zip",
        redownloaded: false,
      })
      .mockResolvedValueOnce({
        ok: true as const,
        path: "/Users/alice/Downloads/release-bundle.zip",
        redownloaded: true,
      });
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      artifactFolders: {
        downloadZip,
        openFolder: vi.fn(async () => ({
          ok: true as const,
          path: "/Users/alice/artifact-folders/g-zip/release-bundle",
        })),
        revealZip,
      },
      platform: "darwin",
    };

    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/document-publication-groups/{publicationGroupId}/items",
      () => ({
        file_count: 3,
        items,
        publication_group_id: "document_publication_group_desktop_zip",
        root_path: "release-bundle",
        total_bytes: 24 * 1024,
      }),
    );

    renderCard(
      {
        content: "release-bundle",
        directory_count: 1,
        file_count: 3,
        preview_items: items,
        publication_group_id: "document_publication_group_desktop_zip",
        root_path: "release-bundle",
        total_bytes: 24 * 1024,
        type: "artifact_tree",
      },
      { roomId: "room_zip", runtime },
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Expand folder release-bundle" }),
    );
    await screen.findByRole("button", { name: "Open 00-section.md" });

    fireEvent.click(screen.getByRole("button", { name: "Download ZIP" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Show ZIP in Finder" }),
      ).toBeInTheDocument(),
    );
    expect(downloadZip).toHaveBeenCalledWith({
      publicationGroupId: "document_publication_group_desktop_zip",
      roomId: "room_zip",
      rootPath: "release-bundle",
    });
    expect(
      screen.getByText("Downloaded release-bundle.zip"),
    ).toBeInTheDocument();

    // Collapsing and re-expanding preserves the downloaded ZIP state.
    fireEvent.click(
      screen.getByRole("button", { name: "Collapse folder release-bundle" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Expand folder release-bundle" }),
    );
    const showZipBtn = await screen.findByRole("button", {
      name: "Show ZIP in Finder",
    });

    fireEvent.click(showZipBtn);
    await waitFor(() =>
      expect(
        screen.getByText("Shown release-bundle.zip in Finder"),
      ).toBeInTheDocument(),
    );

    fireEvent.click(showZipBtn);
    await waitFor(() =>
      expect(
        screen.getByText(
          "Original ZIP was moved or deleted — re-downloaded and shown in Finder",
        ),
      ).toBeInTheDocument(),
    );
    expect(revealZip).toHaveBeenCalledTimes(2);
    resetDesktopArtifactZipStoreForTests();
  });
});
