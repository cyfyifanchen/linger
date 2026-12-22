import { describe, expect, it, vi } from "vitest";

import {
  chooseDocumentBaseName,
  isMarkdownDocument,
  markdownToPrintHtml,
  renderMarkdownDocument,
} from "./imessage-document-render.js";

describe("imessage-document-render", () => {
  it.each([
    ["backtick run", "x" + "`".repeat(200_000) + "a"],
    ["unclosed labels", "[a".repeat(100_000)],
    ["unclosed URLs", "[a](".repeat(50_000)],
    ["unclosed emphasis", "**a ".repeat(50_000)],
    ["whitespace-heavy heading", "# a" + " ".repeat(200_000) + "a"],
  ])(
    "renders an adversarial %s in linear time on the main thread",
    (_label, line) => {
      const start = performance.now();
      markdownToPrintHtml(line, "Report");
      // Quadratic backtracking needs seconds here; linear matching needs ms.
      expect(performance.now() - start).toBeLessThan(1_000);
    },
  );

  it("renders links, code, and emphasis without rewriting hrefs", () => {
    const html = markdownToPrintHtml(
      "See [Kyoto](https://en.wikipedia.org/wiki/Kyoto_(city)) and [spec](https://example.com/my_file_v2), ``a`b`` and **bold** _em_ ~~old~~ <b>x</b>",
      "Report",
    );
    expect(html).toContain(
      '<a href="https://en.wikipedia.org/wiki/Kyoto_(city)">Kyoto</a>',
    );
    expect(html).toContain('<a href="https://example.com/my_file_v2">spec</a>');
    expect(html).toContain("<code>a`b</code>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<em>em</em>");
    expect(html).toContain("<del>old</del>");
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(html).not.toContain("<b>x</b>");
  });

  it("detects Markdown documents by media type or file extension", () => {
    expect(isMarkdownDocument("latest.md", "text/markdown")).toBe(true);
    expect(isMarkdownDocument("notes.MARKDOWN")).toBe(true);
    expect(isMarkdownDocument("export", "text/markdown; charset=utf-8")).toBe(
      true,
    );
    expect(isMarkdownDocument("report.pdf", "application/pdf")).toBe(false);
    expect(isMarkdownDocument("photo.png", "image/png")).toBe(false);
  });

  it("prefers the document title over generic projection filenames like latest.md", () => {
    expect(chooseDocumentBaseName("latest.md", "Trip Plan")).toBe("Trip Plan");
    expect(chooseDocumentBaseName("latest.md", "notes.md")).toBe("notes");
    expect(chooseDocumentBaseName("quarterly-summary.md", "Summary")).toBe(
      "quarterly-summary",
    );
    expect(chooseDocumentBaseName("", "")).toBe("document");
  });

  it("builds self-contained escaped HTML from Markdown", () => {
    const html = markdownToPrintHtml(
      [
        "## Overview",
        "",
        "Bring a **coat** and see [Forecast](https://example.com).",
        "",
        "- Item 1",
        "- <script>alert(1)</script>",
        "",
        "| Day | Temp |",
        "| --- | --- |",
        "| Tue | 14C |",
      ].join("\n"),
      "Weather Guide",
    );

    expect(html).toContain("<h1>Weather Guide</h1>");
    expect(html).toContain("<h2>Overview</h2>");
    expect(html).toContain("<strong>coat</strong>");
    expect(html).toContain('<a href="https://example.com">Forecast</a>');
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain("<table><thead><tr><th>Day</th><th>Temp</th></tr>");
  });

  it("preserves underscores in link hrefs without corrupting them into <em> tags and caps oversized Markdown", async () => {
    const html = markdownToPrintHtml(
      "See [Spec](https://example.com/my_file_v2_final) and _emphasized_.",
      "Links",
    );
    expect(html).toContain(
      '<a href="https://example.com/my_file_v2_final">Spec</a>',
    );
    expect(html).toContain("<em>emphasized</em>");

    const renderer = vi.fn(async () => new TextEncoder().encode("%PDF-1.7\n"));
    const huge = "a".repeat(2 * 1024 * 1024 + 10);
    const out = await renderMarkdownDocument(
      {
        markdown: huge,
        downloadedFilename: "big.md",
        label: "Big",
      },
      renderer,
    );
    expect(renderer).not.toHaveBeenCalled();
    expect(out.format).toBe("txt");
    expect(out.filename).toBe("big.txt");
  });

  it("renders Markdown to PDF when renderer succeeds", async () => {
    const pdfBytes = new TextEncoder().encode("%PDF-1.7\nbody");
    const renderer = vi.fn(async () => pdfBytes);

    const out = await renderMarkdownDocument(
      {
        markdown: "# Plan\n\n- Step one",
        downloadedFilename: "latest.md",
        label: "Weekend Plan",
      },
      renderer,
    );

    expect(renderer).toHaveBeenCalledTimes(1);
    expect(out.format).toBe("pdf");
    expect(out.filename).toBe("Weekend Plan.pdf");
    expect(out.mediaType).toBe("application/pdf");
    expect(out.bytes).toBe(pdfBytes);
  });

  it("falls back to readable .txt when PDF rendering fails or is absent", async () => {
    const failing = vi.fn(async () => {
      throw new Error("print failed");
    });

    const out = await renderMarkdownDocument(
      {
        markdown: "# Weather\n\n**Sunny** all day.",
        downloadedFilename: "latest.md",
        label: "Weather Note",
      },
      failing,
    );

    expect(out.format).toBe("txt");
    expect(out.filename).toBe("Weather Note.txt");
    expect(out.mediaType).toBe("text/plain; charset=utf-8");
    expect(new TextDecoder().decode(out.bytes)).toBe(
      "Weather\n\nSunny all day.",
    );
  });

  it("handles Unicode line separators in headings and deeply nested blockquotes without hanging or overflowing", () => {
    const htmlLs = markdownToPrintHtml("# Title\u2028Subheading", "Doc");
    expect(htmlLs).toContain("<h1>Title</h1>");
    expect(htmlLs).toContain("<p>Subheading</p>");

    const htmlPs = markdownToPrintHtml("## Heading\u2029Next line", "Doc");
    expect(htmlPs).toContain("<h2>Heading</h2>");
    expect(htmlPs).toContain("<p>Next line</p>");

    const deepQuote = `${"> ".repeat(50)}deep text`;
    const htmlQuote = markdownToPrintHtml(deepQuote, "Deep");
    expect(htmlQuote).toContain("deep text");
    expect(htmlQuote).toContain("<blockquote>");
    expect(chooseDocumentBaseName("latest.md", "Q1/Q2 Strategy")).toBe(
      "Q1-Q2 Strategy",
    );
  });
});
