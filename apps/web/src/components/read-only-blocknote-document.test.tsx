import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { scrollToDocumentAnchor } from "./document-anchor-links";
import { extractRenderedDocumentHeadings } from "./document-headings";
import { ReadOnlyBlockNoteDocument } from "./read-only-blocknote-document";
import * as language from "@/i18n/language";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { serveMermaidRuntime } from "@/test/mermaid-runtime";

describe("ReadOnlyBlockNoteDocument", () => {
  beforeEach(() => {
    serveMermaidRuntime((source) =>
      source.startsWith("invalid")
        ? new Error("Invalid diagram")
        : '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 120"><text>Diagram</text></svg>',
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
  });
  afterEach(() => {
    resetLanguageForTest();
    cleanup();
    vi.unstubAllGlobals();
  });
  it("renders knowledge Mermaid as a diagram without source or editor chrome", async () => {
    const view = render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Wiki page"
        presentation="knowledge"
        markdown={"```mermaid\nsequenceDiagram\n  User->>Agent: Hi\n```"}
      />,
    );
    expect(await screen.findByTitle("Mermaid diagram preview")).toBeVisible();
    expect(view.container.querySelector(".mermaid-svg-preview")).toHaveStyle({
      aspectRatio: "320 / 120",
    });
    expect(
      view.container.querySelector(".room-document-mermaid__source"),
    ).not.toBeVisible();
    expect(screen.queryByRole("button", { name: "Source" })).toBeNull();
    expect(
      screen.queryByRole("combobox", { name: "Code block language" }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "Zoom diagram in" }),
    ).toBeVisible();
  });

  it("reports a Mermaid error without showing raw source in reading mode", async () => {
    const view = render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Wiki page"
        presentation="knowledge"
        markdown={"```mermaid\ninvalid diagram\n```"}
      />,
    );
    expect(
      await screen.findByText("Mermaid syntax error: Invalid diagram"),
    ).toBeVisible();
    expect(
      view.container.querySelector(".room-document-mermaid__source"),
    ).not.toBeVisible();
  });

  it("shows the newest five Interaction History entries as dated rows until View more, and hides Change Log", () => {
    const entries = Array.from(
      { length: 7 },
      (_, index) =>
        `- 2026-10-0${7 - index}: Call ${index + 1} [R${index + 1}].`,
    );
    const view = render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Wiki page"
        presentation="knowledge"
        markdown={[
          "Casey leads hardware [R1][R2]. Owns the hardware prototype [R3].",
          "",
          "## Interaction History",
          "",
          ...entries,
          "",
          "## Change Log",
          "",
          "- 2026-10-07 Update 1.",
          "- 2026-10-06 Update 2.",
        ].join("\n")}
      />,
    );
    const article = screen.getByRole("article", { name: "Wiki page" });
    expect(article.textContent).not.toMatch(/\[R\d/u);
    expect(screen.getByText(/Casey leads hardware\./u)).toBeVisible();
    expect(screen.getByText("Call 5.", { exact: false })).toBeVisible();
    expect(screen.getByText("Call 6.", { exact: false })).not.toBeVisible();
    expect(screen.getByText("Call 7.", { exact: false })).not.toBeVisible();
    expect(screen.queryByText("Change Log")).toBeNull();
    expect(screen.queryByText("Update 2.", { exact: false })).toBeNull();
    expect(
      view.container.querySelector(".knowledge-dated-date"),
    ).toHaveTextContent("2026-10-07");
    expect(
      view.container.querySelectorAll(".knowledge-dated-date"),
    ).toHaveLength(5);
    expect(screen.getAllByRole("button", { name: "View more" })).toHaveLength(
      1,
    );

    act(() => screen.getByRole("button", { name: "View more" }).click());
    expect(screen.getByText("Call 7.", { exact: false })).toBeVisible();
    expect(
      view.container.querySelectorAll(".knowledge-dated-date"),
    ).toHaveLength(7);
    act(() => screen.getByRole("button", { name: "Show less" }).click());
    expect(screen.getByText("Call 7.", { exact: false })).not.toBeVisible();
  });

  it("renders Basic Info, Project Directions, Related, and interactive Open/Closed Items tabs", () => {
    const view = render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Project page"
        presentation="knowledge"
        markdown={[
          "# Linger Voice",
          "",
          "## Basic Info",
          "",
          "Coordinates realtime voice architecture.",
          "",
          "- Organization: SimplexAI",
          "- Role: Staff Audio Engineer",
          "",
          "## Project Directions",
          "",
          "##### Direction: Cascaded Live Architecture",
          "",
          "Keep latency under 800ms.",
          "",
          "Owner: Zheng",
          "",
          "Outcome: Median latency dropped to 740ms.",
          "",
          "Last updated: 2026-12-10",
          "",
          "## Related",
          "",
          "- [Northstar Labs](../clients/northstar.md): Pilot partner.",
          "",
          "## Open Items",
          "",
          "- Verify speakerphone echo cancellation.",
          "- Add Windows microphone reconnect handling.",
          "",
          "## Closed Items",
          "",
          "- 2026-12-10: Shipped async watermark compaction.",
          "- 2026-12-09: Unified voice settings tabs.",
          "",
          "## Collaboration Style",
          "",
          "None observed.",
          "",
          "## Change Log",
          "",
          "- 2026-12-10 Updated Project Directions.",
        ].join("\n")}
      />,
    );

    // Basic Info KV rows
    expect(
      view.container.querySelectorAll(".bn-block-outer.knowledge-kv-item"),
    ).toHaveLength(2);
    expect(screen.getByText("Organization: SimplexAI")).toBeVisible();

    // Project Directions: stripped prefix, heading date widget, muted meta
    const directionHeading = view.container.querySelector(
      ".knowledge-direction-heading",
    );
    expect(directionHeading).not.toBeNull();
    expect(
      directionHeading?.querySelector(".knowledge-direction-date"),
    ).toHaveTextContent("2026-12-10");
    expect(screen.getByText("Last updated: 2026-12-10")).not.toBeVisible();
    expect(
      view.container.querySelectorAll(".knowledge-direction-meta"),
    ).toHaveLength(2);

    // Related stays a clean bullet list with unified dark body text
    expect(screen.getByText("Northstar Labs: Pilot partner.")).toBeVisible();

    // Empty entity section and Change Log omitted
    expect(screen.queryByText("Collaboration Style")).toBeNull();
    expect(screen.queryByText("Change Log")).toBeNull();

    // Open / Closed Items tabs switch without altering underlying content
    const openTab = screen.getByRole("tab", { name: /Open Items \(2\)/u });
    const closedTab = screen.getByRole("tab", { name: /Closed Items \(2\)/u });
    expect(openTab).toHaveAttribute("aria-selected", "true");
    expect(closedTab).toHaveAttribute("aria-selected", "false");
    expect(
      screen.getByText("Verify speakerphone echo cancellation."),
    ).toBeVisible();
    expect(
      screen.getByText("Shipped async watermark compaction.", { exact: false }),
    ).not.toBeVisible();

    act(() => closedTab.click());
    expect(
      screen.getByRole("tab", { name: /Open Items \(2\)/u }),
    ).toHaveAttribute("aria-selected", "false");
    expect(
      screen.getByRole("tab", { name: /Closed Items \(2\)/u }),
    ).toHaveAttribute("aria-selected", "true");
    expect(
      screen.getByText("Verify speakerphone echo cancellation."),
    ).not.toBeVisible();
    expect(
      screen.getByText("Shipped async watermark compaction.", { exact: false }),
    ).toBeVisible();
    expect(
      view.container.querySelector(".knowledge-dated-date"),
    ).toHaveTextContent("2026-12-10");
  });

  it("shows the newest five Open Items and Closed Items by default with independent View more toggles", () => {
    const openEntries = Array.from(
      { length: 7 },
      (_, index) => `- 2026-12-0${index + 1}: Open task ${index + 1}.`,
    );
    const closedEntries = Array.from(
      { length: 6 },
      (_, index) => `- 2026-11-0${index + 1}: Closed outcome ${index + 1}.`,
    );
    render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Long project page"
        presentation="knowledge"
        markdown={[
          "# Linger",
          "",
          "## Open Items",
          "",
          ...openEntries,
          "",
          "## Closed Items",
          "",
          ...closedEntries,
        ].join("\n")}
      />,
    );

    expect(
      screen.getByRole("tab", { name: /Open Items \(7\)/u }),
    ).toHaveAttribute("aria-selected", "true");
    // Reversed to newest-first: tasks 7..3 visible, 2 and 1 hidden behind View more
    expect(screen.getByText("Open task 7.", { exact: false })).toBeVisible();
    expect(screen.getByText("Open task 3.", { exact: false })).toBeVisible();
    expect(
      screen.getByText("Open task 2.", { exact: false }),
    ).not.toBeVisible();
    expect(
      screen.getByText("Open task 1.", { exact: false }),
    ).not.toBeVisible();

    act(() => screen.getByRole("button", { name: "View more" }).click());
    expect(screen.getByText("Open task 1.", { exact: false })).toBeVisible();
    expect(screen.getByRole("button", { name: "Show less" })).toBeVisible();

    // Switching to Closed Items keeps its own collapsed state (newest 5: 6..2 visible, 1 hidden)
    act(() => screen.getByRole("tab", { name: /Closed Items \(6\)/u }).click());
    expect(
      screen.getByText("Closed outcome 6.", { exact: false }),
    ).toBeVisible();
    expect(
      screen.getByText("Closed outcome 2.", { exact: false }),
    ).toBeVisible();
    expect(
      screen.getByText("Closed outcome 1.", { exact: false }),
    ).not.toBeVisible();

    act(() => screen.getByRole("button", { name: "View more" }).click());
    expect(
      screen.getByText("Closed outcome 1.", { exact: false }),
    ).toBeVisible();
    act(() => screen.getByRole("button", { name: "Show less" }).click());
    expect(
      screen.getByText("Closed outcome 1.", { exact: false }),
    ).not.toBeVisible();
  });

  it("preserves the stored Wiki headings across language switches and reopening", async () => {
    const page = (
      <ReadOnlyBlockNoteDocument
        ariaLabel="English page"
        presentation="knowledge"
        markdown={[
          "## Basic Info",
          "",
          "- Organization: Alpha",
          "",
          "## Open Items",
          "",
          "- Follow up.",
          "",
          "## Closed Items",
          "",
          "- Done.",
        ].join("\n")}
      />
    );
    const mounted = render(page);
    await act(async () => {
      await setLanguage("zh-CN");
    });
    expect(screen.getByText("Basic Info")).toBeVisible();
    expect(screen.getByRole("tab", { name: "Open Items (1)" })).toBeVisible();
    mounted.unmount();
    render(page);
    expect(screen.getByText("Basic Info")).toBeVisible();
    expect(screen.getByText("Organization: Alpha")).toBeVisible();
    expect(screen.getByRole("tab", { name: "Closed Items (1)" })).toBeVisible();
  });

  const localizedPage = (
    <ReadOnlyBlockNoteDocument
      ariaLabel="Project page"
      presentation="knowledge"
      markdown={
        '---\n{"type":"Project","language":"zh-CN"}\n---\n\n## Basic Info\n\n- Organization: Alpha'
      }
    />
  );

  it("waits for the page catalog before mounting the editor", async () => {
    render(localizedPage);
    expect(screen.queryByRole("article")).toBeNull();
    expect(await screen.findByText("\u57fa\u672c\u4fe1\u606f")).toBeVisible();
    expect(language.getLanguage()).toBe("en");
  });

  it("opens another page in the same language with its localized headings on the first render", async () => {
    const first = render(localizedPage);
    const heading = "\u57fa\u672c\u4fe1\u606f";
    expect(await screen.findByText(heading)).toBeVisible();
    first.unmount();

    render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Another project"
        presentation="knowledge"
        markdown={
          "---\nlanguage: zh-CN\n---\n\n## Basic Info\n\n- Organization: Beta"
        }
      />,
    );
    expect(screen.getByText(heading)).toBeVisible();
    expect(screen.getByText("Beta", { exact: false })).toBeVisible();
  });

  it("falls back to source labels on a catalog error and retries on reopening", async () => {
    vi.spyOn(language, "loadTranslation").mockRejectedValueOnce(
      new Error("Offline"),
    );
    const first = render(localizedPage);
    expect(await screen.findByText("Basic Info")).toBeVisible();
    first.unmount();
    render(localizedPage);
    expect(await screen.findByText("\u57fa\u672c\u4fe1\u606f")).toBeVisible();
  });

  it("renders fixed markers using the stored language across interface changes", async () => {
    const view = render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Localized page"
        presentation="knowledge"
        markdown={[
          "---",
          '{"type":"Project","language":"zh-CN"}',
          "---",
          "",
          "## Basic Info",
          "",
          "- Organization: SimplexAI",
          "- Email: owner@example.com",
          "",
          "## Project Directions",
          "",
          "##### Direction: Voice Runtime",
          "",
          "Owner: Zheng",
          "",
          "## Open Items",
          "",
          "- Verify audio reconnect.",
          "",
          "## Closed Items",
          "",
          "- 2026-12-10: Shipped compaction.",
        ].join("\n")}
      />,
    );

    expect(await screen.findByText("\u57fa\u672c\u4fe1\u606f")).toBeVisible();
    await act(async () => {
      await setLanguage("zh-CN");
    });
    await act(async () => {
      await setLanguage("en");
    });
    expect(view.container).toHaveTextContent("SimplexAI");
    expect(view.container).toHaveTextContent("Verify audio reconnect.");

    // Basic Info -> \u57fa\u672c\u4fe1\u606f, Organization -> \u7ec4\u7ec7, Email -> \u90ae\u7bb1
    expect(screen.getByText("\u57fa\u672c\u4fe1\u606f")).toBeVisible();
    expect(screen.getByText("\u7ec4\u7ec7")).toBeVisible();
    expect(screen.getByText("\u90ae\u7bb1")).toBeVisible();
    // Owner: -> \u8d1f\u8d23\u4eba\uff1a
    expect(screen.getByText("\u8d1f\u8d23\u4eba\uff1a")).toBeVisible();
    // Open Items (1) -> \u5f85\u5904\u7406 (1), Closed Items (1) -> \u5df2\u5b8c\u7ed3 (1)
    expect(
      screen.getByRole("tab", { name: /\u5f85\u5904\u7406 \(1\)/u }),
    ).toBeVisible();
    expect(
      screen.getByRole("tab", { name: /\u5df2\u5b8c\u7ed3 \(1\)/u }),
    ).toBeVisible();

    // TOC extraction skips hidden source labels & direction dates while canonical anchors still resolve
    const headings = extractRenderedDocumentHeadings(view.container);
    expect(headings.map((h) => h.text)).toEqual([
      "\u57fa\u672c\u4fe1\u606f",
      "\u9879\u76ee\u65b9\u5411",
      "Voice Runtime",
    ]);
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    expect(scrollToDocumentAnchor(view.container, "#basic-info")).toBe(true);
    expect(
      scrollToDocumentAnchor(view.container, "#direction-voice-runtime"),
    ).toBe(true);
    expect(scroll).toHaveBeenCalledTimes(2);
    scroll.mockRestore();
  });

  it("preserves whitespace for case-variant English prefixes and ignores H1 titles matching section names", () => {
    const view = render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Overview page"
        presentation="knowledge"
        markdown={[
          "# Overview",
          "",
          "## Project Summary",
          "",
          "Current Goal: Launch v2.",
          "",
          "## Project Directions",
          "",
          "##### Direction: Latency Tuning",
          "",
          "owner: Zheng",
          "",
          "Last updated: 2026-12-10",
          "",
          "## Related",
          "",
          "- [Voice](voice.md)",
          "",
          "## Change Log",
          "",
          "- 2026-12-10 Internal write.",
        ].join("\n")}
      />,
    );

    expect(screen.getByText("Current Goal: Launch v2.")).toBeVisible();
    expect(screen.getByText("owner: Zheng")).toBeVisible();
    expect(screen.getByText("Voice")).toBeVisible();
    expect(screen.queryByText("Internal write.")).toBeNull();
    expect(
      extractRenderedDocumentHeadings(view.container).map((h) => h.text),
    ).toEqual([
      "Overview",
      "Project Summary",
      "Project Directions",
      "Latency Tuning",
      "Related",
    ]);
  });

  it("supports keyboard navigation and preserves focus across Open/Closed tabs and View more toggles", async () => {
    const openEntries = Array.from(
      { length: 6 },
      (_, index) => `- 2026-12-0${index + 1}: Open task ${index + 1}.`,
    );
    render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Keyboard tabs page"
        presentation="knowledge"
        markdown={[
          "## Open Items",
          "",
          ...openEntries,
          "",
          "## Closed Items",
          "",
          "- 2026-11-01: Closed task 1.",
        ].join("\n")}
      />,
    );

    const tablist = screen.getByRole("tablist", {
      name: "Open and closed items",
    });
    expect(tablist).toBeVisible();
    const openTab = screen.getByRole("tab", { name: /Open Items \(6\)/u });
    const closedTab = screen.getByRole("tab", { name: /Closed Items \(1\)/u });
    expect(openTab).toHaveAttribute("tabindex", "0");
    expect(closedTab).toHaveAttribute("tabindex", "-1");

    act(() => {
      openTab.focus();
      fireEvent.keyDown(openTab, { key: "ArrowRight" });
    });
    await act(async () => {
      await Promise.resolve();
    });
    const activeClosedTab = screen.getByRole("tab", {
      name: /Closed Items \(1\)/u,
    });
    expect(activeClosedTab).toHaveAttribute("aria-selected", "true");
    expect(activeClosedTab).toHaveAttribute("tabindex", "0");
    expect(document.activeElement).toBe(activeClosedTab);

    act(() => {
      fireEvent.keyDown(activeClosedTab, { key: "ArrowLeft" });
    });
    await act(async () => {
      await Promise.resolve();
    });
    const activeOpenTab = screen.getByRole("tab", {
      name: /Open Items \(6\)/u,
    });
    expect(activeOpenTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(activeOpenTab);

    const viewMore = screen.getByRole("button", { name: "View more" });
    act(() => {
      viewMore.focus();
      viewMore.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    const showLess = screen.getByRole("button", { name: "Show less" });
    expect(document.activeElement).toBe(showLess);
  });

  it("renders Markdown through BlockNote without editable UI", () => {
    render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Shared document"
        markdown={
          "# Architecture\n\n- TeamHub owns state\n- Web renders projections"
        }
      />,
    );

    const document = screen.getByRole("article", { name: "Shared document" });
    expect(document).toHaveAttribute("data-content-renderer", "blocknote");
    expect(document).toHaveAttribute("data-editable", "false");
    expect(document.querySelector('[contenteditable="true"]')).toBeNull();
    expect(screen.getByRole("heading", { name: "Architecture" })).toBeVisible();
    expect(screen.getByText("TeamHub owns state")).toBeVisible();
  });

  it("does not create network-capable media from untrusted Markdown", () => {
    render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Safe document"
        markdown={"![Customer chart](https://tracker.example.test/pixel.png)"}
      />,
    );

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByText("Customer chart")).toBeVisible();
  });

  it.each(["png", "jpeg", "gif", "webp"])(
    "renders embedded Base64 %s images without a preview base URL",
    (format) => {
      const url = `data:image/${format};base64,aGVsbG8=`;
      render(
        <ReadOnlyBlockNoteDocument
          ariaLabel="Embedded document"
          markdown={`![Embedded chart](${url})`}
        />,
      );
      expect(
        screen.getByRole("img", { name: "Embedded chart" }),
      ).toHaveAttribute("src", url);
    },
  );

  it.each([
    "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
    "data:text/html;base64,PGgxPkhlbGxvPC9oMT4=",
    "data:image/png,plain-text",
    "data:image/png;base64,invalid!",
    "data:image/png;base64,a",
  ])("omits unsupported or malformed embedded image %s", (url) => {
    render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Embedded document"
        markdown={`![Rejected chart](${url})`}
      />,
    );
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
  });

  it("loads only relative images inside the Room preview snapshot", () => {
    render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Room document"
        assetBaseUrl="https://preview.example.test/v0/document-previews/token/readme.md"
        markdown={
          "![Local chart](./images/chart.png)\n\n![Outside](../../healthz)\n\n[Guide](./guide.md) [Escape](../../healthz)"
        }
      />,
    );

    expect(screen.getByRole("img", { name: "Local chart" })).toHaveAttribute(
      "src",
      "https://preview.example.test/v0/document-previews/token/images/chart.png",
    );
    expect(screen.queryByRole("img", { name: "Outside" })).toBeNull();
    expect(screen.getByText("Outside")).toBeVisible();
    expect(screen.getByRole("link", { name: "Guide" })).toHaveAttribute(
      "href",
      "https://preview.example.test/v0/document-previews/token/guide.md",
    );
    expect(screen.queryByRole("link", { name: "Escape" })).toBeNull();
    expect(screen.getByText("Escape")).toBeVisible();
  });

  it("keeps single-tilde ranges literal while rendering double-tilde strikethrough", () => {
    const view = render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Range document"
        markdown={"Forecast 13~23℃, takes 1~2 hours, drop ~~deprecated~~."}
      />,
    );

    const strikes = view.container.querySelectorAll("s, del");
    expect(strikes).toHaveLength(1);
    expect(strikes[0]).toHaveTextContent("deprecated");
    expect(
      screen.getByText("Forecast 13~23℃, takes 1~2 hours, drop", {
        exact: false,
      }),
    ).toBeVisible();
  });
});
