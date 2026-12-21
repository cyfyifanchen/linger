import {
  EMPTY_SECTION_TEXT,
  LEGACY_SESSION_SECTIONS,
  SESSION_ITEM_LABELS,
  SESSION_SECTIONS,
} from "@linger/knowledge-format/sections";
import {
  prepareReadOnlyMarkdown,
  stripKnowledgeCitations,
} from "@/components/read-only-markdown-presentation";

/** One Meeting Summary H3: its intro paragraph and every bullet under it. */
export interface MeetingTopic {
  title: string;
  /** The heading's representative time range, such as `00:00:33 - 00:03:51`. */
  time: string | null;
  intro: string | null;
  points: Array<{ text: string; children: string[] }>;
}

/** A Decision, Completed result or Action, with the rest of its line. */
export interface MeetingOutcome {
  label: "Decision" | "Completed" | "Action" | null;
  text: string;
  children: string[];
}

/** One focused post-meeting action rendered in the v4.6.2 Next steps section. */
export interface MeetingNextStep {
  title: string;
  owner: string | null;
  deadline: string | null;
  details: string | null;
}

/**
 * A Session page as the reader shows it, in page order:
 * - Current v4.6.2 pages (`## Meeting Notes`) show clean single-body notes
 *   (opening overview + flat H3 blocks) plus optional bold Next steps cards
 *   at the end (omitted when empty).
 * - Legacy pages (`## Meeting Summary` / `## Main Topics`) keep their topic
 *   cards, keywords, outcome lists, and Pattern view unchanged.
 * The stored Markdown never changes.
 */
export type MeetingSummaryBlock =
  | { kind: "overview"; markdown: string }
  | { kind: "markdown"; markdown: string }
  | { kind: "keywords"; title: string; keywords: string[] }
  | { kind: "topics"; topics: MeetingTopic[] }
  | { kind: "outcomes"; title: string; outcomes: MeetingOutcome[] }
  | { kind: "nextSteps"; steps: MeetingNextStep[] };

/** The title the reader gives Action Items; it follows the stored Session language. */
export const TODO_LIST_TITLE = "To-do list";

export interface MeetingDownloadLabels {
  nextSteps: string;
  formatMeta: (meta: string) => string;
  metaSeparator: string;
}

export function parseMeetingSummary(markdown: string): MeetingSummaryBlock[] {
  const parsed = sections(markdown);
  const meetingNotesSection = parsed.find(
    (section) => section.title === SESSION_SECTIONS.meetingNotes,
  );
  if (meetingNotesSection) {
    return parseV4MeetingNotes(parsed, meetingNotesSection);
  }
  const blocks: MeetingSummaryBlock[] = [];
  const pushMarkdown = (text: string) => {
    const last = blocks.at(-1);
    if (last?.kind === "markdown") last.markdown += `\n${text}`;
    else blocks.push({ kind: "markdown", markdown: text });
  };
  for (const section of parsed) {
    if (section.title === null) {
      pushMarkdown(section.lines.join("\n"));
      continue;
    }
    // Citations and evidence markers go the way the document drops them.
    const body = prepareReadOnlyMarkdown(
      section.lines.slice(1).join("\n"),
      "knowledge",
    ).split("\n");
    const name = section.title;
    if (name === LEGACY_SESSION_SECTIONS.keywords) {
      const keywords = keywordList(body);
      if (keywords.length)
        blocks.push({ kind: "keywords", title: section.title, keywords });
      continue;
    }
    if (name === LEGACY_SESSION_SECTIONS.meetingSummary) {
      const topics = topicList(body);
      if (topics.length) {
        blocks.push({ kind: "topics", topics });
        continue;
      }
    }
    if (
      name === LEGACY_SESSION_SECTIONS.decisionsAndOutcomes ||
      name === SESSION_SECTIONS.actionItems
    ) {
      const outcomes = listItems(body)
        .concat(paragraphs(body).map((text) => ({ text, children: [] })))
        .map(outcome);
      // Action Items reads as the meeting's to-do list and, like Pattern,
      // always shows, saying None observed when empty.
      if (name === SESSION_SECTIONS.actionItems)
        blocks.push({ kind: "outcomes", title: TODO_LIST_TITLE, outcomes });
      else if (outcomes.length)
        blocks.push({ kind: "outcomes", title: section.title, outcomes });
      continue;
    }
    const kept = section.lines.filter(
      (line) => !isEmpty(stripKnowledgeCitations(inline(listText(line)))),
    );
    if (kept.slice(1).some((line) => line.trim()))
      pushMarkdown(kept.join("\n"));
    else if (name === LEGACY_SESSION_SECTIONS.pattern)
      pushMarkdown(`${section.lines[0]}\n\n${EMPTY_SECTION_TEXT}`);
  }
  return blocks;
}

/**
 * Formats the downloadable `summary.md`. Current v4.6.2 Session pages export
 * clean reader-facing Markdown (title, optional date/time line, notes body,
 * and optional Next steps without frontmatter, citations, or background
 * index sections); legacy pages export their raw stored Markdown unchanged.
 */
export function formatDownloadableMeetingSummary(options: {
  rawContent: string;
  summaryMarkdown: string;
  title: string;
  whenLabel?: string;
  labels: MeetingDownloadLabels;
}): string {
  const parsed = sections(options.summaryMarkdown);
  const meetingNotesSection = parsed.find(
    (section) => section.title === SESSION_SECTIONS.meetingNotes,
  );
  if (!meetingNotesSection) return options.rawContent;
  const blocks = parseV4MeetingNotes(parsed, meetingNotesSection);
  const parts: string[] = [];
  const heading = options.title.trim();
  if (heading) parts.push(`# ${heading}`);
  if (options.whenLabel?.trim()) parts.push(options.whenLabel.trim());
  for (const block of blocks) {
    if (block.kind === "overview" || block.kind === "markdown") {
      const cleanBody = prepareReadOnlyMarkdown(
        block.markdown,
        "knowledge",
      ).trim();
      if (cleanBody) parts.push(cleanBody);
    } else if (block.kind === "nextSteps" && block.steps.length > 0) {
      const lines = block.steps.map((step) => {
        const metaParts = [step.owner, step.deadline].filter(
          (value): value is string => Boolean(value),
        );
        const meta =
          metaParts.length > 0
            ? options.labels.formatMeta(
                metaParts.join(options.labels.metaSeparator),
              )
            : "";
        return step.details
          ? `- **${step.title}**${meta}\n  ${step.details}`
          : `- **${step.title}**${meta}`;
      });
      parts.push(`### ${options.labels.nextSteps}\n\n${lines.join("\n")}`);
    }
  }
  return `${parts.join("\n\n")}\n`;
}

function parseV4MeetingNotes(
  parsed: Array<{ title: string | null; lines: string[] }>,
  meetingNotesSection: { title: string | null; lines: string[] },
): MeetingSummaryBlock[] {
  const blocks: MeetingSummaryBlock[] = [];
  const notesBody = sectionBody(meetingNotesSection.lines);
  if (notesBody) {
    const split = splitLeadBeforeFirstH3(notesBody);
    if (split) {
      blocks.push({ kind: "overview", markdown: split.lead });
      blocks.push({ kind: "markdown", markdown: split.rest });
    } else {
      blocks.push({ kind: "markdown", markdown: notesBody });
    }
  }
  const actionSection = parsed.find(
    (section) => section.title === SESSION_SECTIONS.actionItems,
  );
  if (actionSection) {
    const body = prepareReadOnlyMarkdown(
      actionSection.lines.slice(1).join("\n"),
      "knowledge",
    ).split("\n");
    const steps = parseNextSteps(body);
    if (steps.length > 0) {
      blocks.push({ kind: "nextSteps", steps });
    }
  }
  return blocks;
}

function sectionBody(lines: string[]): string {
  const kept = lines
    .slice(1)
    .filter(
      (line) => !isEmpty(stripKnowledgeCitations(inline(listText(line)))),
    );
  return kept.join("\n").trim();
}

function parseNextSteps(body: string[]): MeetingNextStep[] {
  const items = listItems(body).concat(
    paragraphs(body).map((text) => ({ text, children: [] })),
  );
  const actionPrefix = `${SESSION_ITEM_LABELS.action}: `;
  const ownerPrefix = `${SESSION_ITEM_LABELS.owner}: `;
  const deadlinePrefix = `${SESSION_ITEM_LABELS.deadline}: `;
  const detailsPrefix = `${SESSION_ITEM_LABELS.details}: `;
  const resourcesPrefix = `${SESSION_ITEM_LABELS.resources}: `;
  const priorityPrefix = `${SESSION_ITEM_LABELS.priority}: `;
  return items.flatMap((item): MeetingNextStep[] => {
    const title = (
      item.text.startsWith(actionPrefix)
        ? item.text.slice(actionPrefix.length)
        : item.text
    )
      .replace(/\*\*/gu, "")
      .trim();
    if (!title || isEmpty(title)) return [];
    let owner: string | null = null;
    let deadline: string | null = null;
    const detailParts: string[] = [];
    for (const child of item.children) {
      if (child.startsWith(ownerPrefix)) {
        owner = child.slice(ownerPrefix.length).trim() || null;
      } else if (child.startsWith(deadlinePrefix)) {
        deadline = child.slice(deadlinePrefix.length).trim() || null;
      } else if (child.startsWith(detailsPrefix)) {
        const value = child.slice(detailsPrefix.length).trim();
        if (value) detailParts.push(value);
      } else if (child.startsWith(resourcesPrefix)) {
        const value = child.slice(resourcesPrefix.length).trim();
        if (value) detailParts.push(value);
      } else if (!child.startsWith(priorityPrefix)) {
        const value = child.trim();
        if (value) detailParts.push(value);
      }
    }
    return [
      {
        title,
        owner,
        deadline,
        details: detailParts.length > 0 ? detailParts.join(" · ") : null,
      },
    ];
  });
}

function nextFenceState(
  fence: string | undefined,
  line: string,
): { fence: string | undefined; isFenceLine: boolean } {
  const marker = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
  if (!fence && !marker) {
    return { fence: undefined, isFenceLine: false };
  }
  if (!fence) {
    return { fence: marker, isFenceLine: true };
  }
  if (
    marker &&
    marker[0] === fence[0] &&
    marker.length >= fence.length &&
    line.trim() === marker
  ) {
    return { fence: undefined, isFenceLine: true };
  }
  return { fence, isFenceLine: true };
}

function splitLeadBeforeFirstH3(
  notesBody: string,
): { lead: string; rest: string } | null {
  const lines = notesBody.split("\n");
  let fence: string | undefined;
  let firstH3Line = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const state = nextFenceState(fence, lines[index]!);
    fence = state.fence;
    if (!state.isFenceLine && /^ {0,3}###[\t ]+\S/u.test(lines[index]!)) {
      firstH3Line = index;
      break;
    }
  }
  if (firstH3Line <= 0) {
    return null;
  }
  const lead = lines.slice(0, firstH3Line).join("\n").trim();
  const rest = lines.slice(firstH3Line).join("\n").trim();
  if (
    !lead ||
    !rest ||
    /^(?:#{1,6}\s|(?:[-*+]|\d+[.)])\s|`{3,}|~{3,})/u.test(lead)
  ) {
    return null;
  }
  return { lead, rest };
}

/** Splits at H2 headings outside code fences; the lead has no title. */
function sections(markdown: string) {
  const result: Array<{ title: string | null; lines: string[] }> = [
    { title: null, lines: [] },
  ];
  let fence: string | undefined;
  for (const line of markdown.split("\n")) {
    const state = nextFenceState(fence, line);
    fence = state.fence;
    if (!state.isFenceLine) {
      const heading = /^\s{0,3}##\s+(.+?)\s*#*\s*$/u.exec(line);
      if (heading) {
        result.push({ title: inline(heading[1]!), lines: [line] });
        continue;
      }
    }
    result.at(-1)!.lines.push(line);
  }
  return result.filter(
    (section) =>
      section.title !== null || section.lines.some((line) => line.trim()),
  );
}

/** Meeting Summary H3 topics; a topic without content gets no card. */
function topicList(body: string[]): MeetingTopic[] {
  const raw: Array<{ title: string; lines: string[] }> = [];
  for (const line of body) {
    const heading = /^\s{0,3}###\s+(.+?)\s*#*\s*$/u.exec(line);
    if (heading) raw.push({ title: inline(heading[1]!), lines: [] });
    else raw.at(-1)?.lines.push(line);
  }
  return raw.flatMap((topic): MeetingTopic[] => {
    const lines = topic.lines.filter((line) => !/^\s{0,3}#{1,6}\s/u.test(line));
    const intro = paragraphs(lines).join(" ") || null;
    const points = listItems(lines);
    const time = timeRange.exec(topic.title);
    const title = topic.title.replace(timeRange, "").trim();
    return title && (intro || points.length > 0)
      ? [
          {
            title,
            time: time ? time[1]!.replace(/\s*[-–—~]\s*/u, " – ") : null,
            intro,
            points,
          },
        ]
      : [];
  });
}

/** Keywords written as a list, or separated by semicolons or commas. */
function keywordList(body: string[]): string[] {
  return body
    .flatMap((line) => listText(line).split(/[;；,，、]/u))
    .map((keyword) => inline(keyword).replace(/\*\*/gu, "").trim())
    .filter((keyword) => keyword && !isEmpty(keyword))
    .filter((keyword, index, all) => all.indexOf(keyword) === index);
}

const outcomeLabels = [
  SESSION_ITEM_LABELS.decision,
  SESSION_ITEM_LABELS.completed,
  SESSION_ITEM_LABELS.action,
] as const;

function outcome(item: { text: string; children: string[] }): MeetingOutcome {
  const label = outcomeLabels.find((candidate) =>
    item.text.startsWith(`${candidate}: `),
  );
  if (!label) return { label: null, ...item };
  return {
    label,
    text: item.text.slice(label.length + 2),
    children: item.children,
  };
}

/** A list item's text without its marker; other lines unchanged. */
function listText(line: string): string {
  return line.replace(/^\s*(?:[-+*]|\d+[.)])\s+/u, "");
}

const timeRange =
  /\s*[[(（]\s*(\d{1,2}:\d{2}(?::\d{2})?\s*[-–—~]\s*\d{1,2}:\d{2}(?::\d{2})?)\s*[\])）]\s*$/u;

/**
 * Top-level list items; deeper items become children of the item above.
 * Evidence and None observed items are dropped with their children.
 */
function listItems(lines: string[]): MeetingTopic["points"] {
  const matches = lines.map((line) =>
    /^(\s*)(?:[-+*]|\d+[.)])\s+(.*)$/u.exec(line),
  );
  const indents = matches.flatMap((match) =>
    match ? [match[1]!.replace(/\t/gu, "    ").length] : [],
  );
  if (indents.length === 0) return [];
  const top = Math.min(...indents);
  const items: MeetingTopic["points"] = [];
  let parent: MeetingTopic["points"][number] | undefined;
  matches.forEach((match) => {
    if (!match) return;
    const text = inline(match[2]!);
    const kept = text && !isEvidence(text) && !isEmpty(text);
    if (match[1]!.replace(/\t/gu, "    ").length === top) {
      parent = kept ? { text, children: [] } : undefined;
      if (parent) items.push(parent);
    } else if (kept) parent?.children.push(text);
  });
  return items;
}

/** Plain paragraphs, skipping list items and headings. */
function paragraphs(lines: string[]): string[] {
  const result: string[] = [];
  let current: string[] = [];
  const flush = () => {
    const text = inline(current.join(" "));
    if (text && !isEmpty(text)) result.push(text);
    current = [];
  };
  for (const line of lines) {
    if (
      !line.trim() ||
      /^\s*(?:[-+*]|\d+[.)])\s/u.test(line) ||
      /^\s{0,3}(?:#{1,6}\s|>|\|)/u.test(line)
    )
      flush();
    else current.push(line.trim());
  }
  flush();
  return result;
}

/** Markdown inline syntax reduced to readable text; `**bold**` is kept. */
function inline(text: string): string {
  return text
    .replace(/\[\[source:[^\]]*\]\]/gu, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/`([^`]*)`/gu, "$1")
    .replace(/(?<!\*)\*(?!\*)([^*\n]+)(?<!\*)\*(?!\*)/gu, "$1")
    .replace(/\s+/gu, " ")
    .trim();
}

/** The exact body the generator writes for a section with no content. */
function isEmpty(text: string): boolean {
  return text === EMPTY_SECTION_TEXT;
}

function isEvidence(text: string): boolean {
  return text.startsWith(`${SESSION_ITEM_LABELS.evidence}: `);
}
