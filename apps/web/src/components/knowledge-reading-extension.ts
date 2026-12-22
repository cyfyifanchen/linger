import { createExtension, type ExtensionOptions } from "@blocknote/core";
import {
  ENTITY_EMPTY_HIDEABLE_SECTIONS,
  ENTITY_SECTIONS,
} from "@linger/knowledge-format/sections";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";

import { documentEditorMessages } from "@/features/rooms/documents/document-editor.messages";
import {
  subscribeToLanguage,
  translate,
  type Translate,
  sourceTranslation,
} from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { headingAnchorSlug } from "./document-headings";
import { knowledgeReadingMessages as km } from "./knowledge-reading.messages";
import {
  isKnowledgeBasicInfoHeading,
  isKnowledgeChangeLogHeading,
  isKnowledgeClosedItemsHeading,
  isKnowledgeEmptyHideableHeading,
  isKnowledgeEmptySectionText,
  isKnowledgeHistoryHeading,
  isKnowledgeOpenItemsHeading,
  isKnowledgeProjectDirectionsHeading,
  KNOWLEDGE_HISTORY_VISIBLE_ENTRIES,
  knowledgeCitationRanges,
  stripKnowledgeCitations,
} from "./read-only-markdown-presentation";

type ItemsTab = "open" | "closed";
type ExpandableSectionKey = "history" | "open" | "closed";
type EntityHeading = (typeof ENTITY_EMPTY_HIDEABLE_SECTIONS)[number];

type PendingFocus =
  | { kind: "tab"; tab: ItemsTab }
  | { kind: "toggle"; sectionKey: ExpandableSectionKey };

interface FocusTracker {
  target: PendingFocus | null;
}

interface ReadingState {
  expanded: Readonly<Record<ExpandableSectionKey, boolean>>;
  itemsTab: ItemsTab;
  decorations: DecorationSet;
}

interface ReadingMeta {
  toggleSection?: ExpandableSectionKey;
  itemsTab?: ItemsTab;
  refresh?: boolean;
}

interface BlockEntry {
  node: ProseMirrorNode;
  pos: number;
}

interface ParsedSection {
  heading: BlockEntry;
  level: number;
  title: string;
  entries: BlockEntry[];
}

const readingKey = new PluginKey<ReadingState>("knowledgeReading");
export const KNOWLEDGE_READING_EXTENSION_KEY = "knowledgeReading";
const hidden = { style: "display: none" };
const hiddenHeadingInline = {
  style: "display: none",
  "data-heading-ignore": "true",
};
const datedEntryPattern =
  /^(\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2})?)(?:\s*[:：—–-]\s*|\s+)/u;
const kvEntryPattern = /^([^:：\n]{1,36})([:：]\s*)(.+)$/u;
const directionPrefixPattern = /^Direction:\s*/iu;
const directionLastUpdatedPattern = /^Last updated:\s*(.+)$/iu;
const directionMetaPattern = /^(Owner|Outcome)(:\s*)/iu;
const currentGoalPrefixPattern = /^(Current goal)(:\s*)/iu;

const entityHeadingMessages: Readonly<Record<EntityHeading, Message<string>>> =
  {
    [ENTITY_SECTIONS.basicInfo]: km.sectionBasicInfo,
    [ENTITY_SECTIONS.projectSummary]: km.sectionProjectSummary,
    [ENTITY_SECTIONS.projectDirections]: km.sectionProjectDirections,
    "Relationship Context": km.sectionRelationshipContext,
    "Collaboration Style": km.sectionCollaborationStyle,
    "Needs And Interests": km.sectionNeedsAndInterests,
    "Needs And Constraints": km.sectionNeedsAndConstraints,
    Overview: km.sectionOverview,
    "Current Understanding": km.sectionCurrentUnderstanding,
    [ENTITY_SECTIONS.related]: km.sectionRelated,
    [ENTITY_SECTIONS.openItems]: km.sectionOpenItems,
    [ENTITY_SECTIONS.closedItems]: km.sectionClosedItems,
    [ENTITY_SECTIONS.interactionHistory]: km.sectionInteractionHistory,
  };

const basicInfoFieldMessages: Readonly<Record<string, Message<string>>> = {
  organization: km.fieldOrganization,
  role: km.fieldRole,
  aliases: km.fieldAliases,
  email: km.fieldEmail,
  "work email": km.fieldWorkEmail,
  phone: km.fieldPhone,
  mobile: km.fieldMobile,
  office: km.fieldOffice,
  address: km.fieldAddress,
  company: km.fieldCompany,
  department: km.fieldDepartment,
  location: km.fieldLocation,
  "relationship type": km.fieldRelationshipType,
  background: km.fieldBackground,
  lifecycle: km.fieldLifecycle,
  "current phase": km.fieldCurrentPhase,
  "relationship health": km.fieldRelationshipHealth,
};

function isEntityHeading(value: string): value is EntityHeading {
  return Object.hasOwn(entityHeadingMessages, value);
}

function localizeEntityHeading(title: string, t: Translate): string {
  const trimmed = title.trim();
  return isEntityHeading(trimmed) ? t(entityHeadingMessages[trimmed]) : trimmed;
}

function localizeBasicInfoField(label: string, t: Translate): string {
  const message = basicInfoFieldMessages[label.trim().toLowerCase()];
  return message ? t(message) : label;
}

const initialExpanded: Readonly<Record<ExpandableSectionKey, boolean>> = {
  history: false,
  open: false,
  closed: false,
};

/**
 * Wiki reading projection drawn with ProseMirror decorations only: citation
 * labels, Change Log, inactive Open/Closed Items tabs, and older Interaction
 * History / Open Items / Closed Items entries are hidden, never removed, so
 * the collaborative Y.Doc and stored Markdown keep their provenance.
 */
export const createKnowledgeReadingExtension = createExtension(
  ({ options }: ExtensionOptions<{ pageT: Translate } | undefined>) => {
    const pageT = options?.pageT ?? sourceTranslation.t;
    const focusTracker: FocusTracker = { target: null };
    return {
      key: KNOWLEDGE_READING_EXTENSION_KEY,
      prosemirrorPlugins: [
        new Plugin<ReadingState>({
          key: readingKey,
          state: {
            init: (_, state) => ({
              expanded: initialExpanded,
              itemsTab: "open",
              decorations: readingDecorations(
                state.doc,
                initialExpanded,
                "open",
                focusTracker,
                pageT,
              ),
            }),
            apply: (tr, value, _, state) => {
              const meta = tr.getMeta(readingKey) as ReadingMeta | undefined;
              if (!meta && !tr.docChanged) return value;
              const expanded = meta?.toggleSection
                ? {
                    ...value.expanded,
                    [meta.toggleSection]: !value.expanded[meta.toggleSection],
                  }
                : value.expanded;
              const itemsTab = meta?.itemsTab ?? value.itemsTab;
              return {
                expanded,
                itemsTab,
                decorations: readingDecorations(
                  state.doc,
                  expanded,
                  itemsTab,
                  focusTracker,
                  pageT,
                ),
              };
            },
          },
          props: {
            decorations: (state) => readingKey.getState(state)?.decorations,
          },
          view: (editorView) => {
            const unsubscribe = subscribeToLanguage(() => {
              if (!editorView.isDestroyed) {
                editorView.dispatch(
                  editorView.state.tr.setMeta(readingKey, { refresh: true }),
                );
              }
            });
            return { destroy: unsubscribe };
          },
        }),
      ],
    };
  },
);

function readingDecorations(
  doc: ProseMirrorNode,
  expanded: Readonly<Record<ExpandableSectionKey, boolean>>,
  itemsTab: ItemsTab,
  focusTracker: FocusTracker,
  pageT: Translate,
): DecorationSet {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    if (node.type.spec.code) return false;
    const text = inlineText(node, { maskCode: true });
    for (const [start, end] of knowledgeCitationRanges(text)) {
      decorations.push(
        Decoration.inline(
          pos + 1 + start,
          pos + 1 + end,
          node.type.name === "heading" ? hiddenHeadingInline : hidden,
        ),
      );
    }
    return false;
  });
  decorations.push(
    ...sectionDecorations(doc, expanded, itemsTab, focusTracker, pageT),
  );
  return DecorationSet.create(doc, decorations);
}

function isEmptyHideableSection(section: ParsedSection): boolean {
  if (!isKnowledgeEmptyHideableHeading(section.title)) return false;
  if (section.entries.length === 0) return true;
  if (section.entries.length !== 1) return false;
  const entry = section.entries[0]!;
  if (entry.node.childCount > 1) return false;
  const content = entry.node.firstChild;
  if (!content?.isTextblock) return false;
  return isKnowledgeEmptySectionText(
    stripKnowledgeCitations(content.textContent),
  );
}

function sectionDecorations(
  doc: ProseMirrorNode,
  expanded: Readonly<Record<ExpandableSectionKey, boolean>>,
  itemsTab: ItemsTab,
  focusTracker: FocusTracker,
  pageT: Translate,
): Decoration[] {
  const group = doc.firstChild;
  if (!group) return [];
  const blocks: BlockEntry[] = [];
  group.forEach((node, offset) => blocks.push({ node, pos: 1 + offset }));

  const sections = parseTopLevelSections(blocks);
  const nonEmptySections = sections.filter(
    (section) => !isEmptyHideableSection(section),
  );
  const openSection = nonEmptySections.find((section) =>
    isKnowledgeOpenItemsHeading(section.title),
  );
  const closedSection = nonEmptySections.find((section) =>
    isKnowledgeClosedItemsHeading(section.title),
  );
  const combinedItems = Boolean(openSection && closedSection);

  const decorations: Decoration[] = [];
  if (combinedItems && openSection && closedSection) {
    const tabPos = Math.min(openSection.heading.pos, closedSection.heading.pos);
    const openLabel = localizeEntityHeading(openSection.title, pageT);
    const closedLabel = localizeEntityHeading(closedSection.title, pageT);
    const tabListLabel = translate(km.itemsTabListLabel);
    decorations.push(
      Decoration.widget(
        tabPos,
        (view) =>
          itemsTabsWidget(
            view,
            itemsTab,
            openLabel,
            openSection.entries.length,
            closedLabel,
            closedSection.entries.length,
            tabListLabel,
            focusTracker,
          ),
        {
          ignoreSelection: true,
          key: `items-tabs-${tabPos}-${itemsTab}-${openLabel}-${openSection.entries.length}-${closedLabel}-${closedSection.entries.length}`,
          side: -1,
          stopEvent: () => true,
        },
      ),
    );
  }

  for (const section of nonEmptySections) {
    if (isKnowledgeChangeLogHeading(section.title)) {
      decorations.push(hideBlock(section.heading));
      for (const entry of section.entries) decorations.push(hideBlock(entry));
      continue;
    }

    const skipHeadingLocalization =
      combinedItems &&
      (isKnowledgeOpenItemsHeading(section.title) ||
        isKnowledgeClosedItemsHeading(section.title));
    if (!skipHeadingLocalization) {
      decorations.push(
        ...localizeHeadingBlock(section.heading, section.title, pageT),
      );
    }

    if (section.title.trim() === ENTITY_SECTIONS.projectSummary) {
      decorations.push(...decorateProjectSummary(section.entries, pageT));
      continue;
    }

    if (isKnowledgeBasicInfoHeading(section.title)) {
      decorations.push(...decorateBasicInfo(section.entries, pageT));
      continue;
    }

    if (isKnowledgeProjectDirectionsHeading(section.title)) {
      decorations.push(
        ...decorateProjectDirections(section.entries, section.level, pageT),
      );
      continue;
    }

    if (isKnowledgeOpenItemsHeading(section.title)) {
      if (combinedItems) {
        decorations.push(hideBlock(section.heading));
      }
      if (combinedItems && itemsTab !== "open") {
        for (const entry of section.entries) decorations.push(hideBlock(entry));
      } else {
        decorations.push(
          ...decorateTruncatedSection(
            section.entries,
            "open",
            expanded.open,
            decorateDatedBullet,
            focusTracker,
          ),
        );
      }
      continue;
    }

    if (isKnowledgeClosedItemsHeading(section.title)) {
      if (combinedItems) {
        decorations.push(hideBlock(section.heading));
      }
      if (combinedItems && itemsTab !== "closed") {
        for (const entry of section.entries) decorations.push(hideBlock(entry));
      } else {
        decorations.push(
          ...decorateTruncatedSection(
            section.entries,
            "closed",
            expanded.closed,
            decorateDatedBullet,
            focusTracker,
          ),
        );
      }
      continue;
    }

    if (isKnowledgeHistoryHeading(section.title)) {
      decorations.push(
        ...decorateTruncatedSection(
          section.entries,
          "history",
          expanded.history,
          decorateDatedBullet,
          focusTracker,
        ),
      );
    }
  }
  return decorations;
}

function isDecoratedSectionHeading(title: string): boolean {
  return isKnowledgeChangeLogHeading(title) || isEntityHeading(title.trim());
}

function localizeHeadingBlock(
  heading: BlockEntry,
  title: string,
  t: Translate,
): Decoration[] {
  const trimmed = title.trim();
  const localized = localizeEntityHeading(trimmed, t);
  if (localized === trimmed) return [];
  const content = heading.node.firstChild;
  if (!content?.isTextblock || content.content.size === 0) return [];
  const start = heading.pos + 2;
  return [
    Decoration.node(heading.pos, heading.pos + heading.node.nodeSize, {
      "data-anchor-slug": headingAnchorSlug(trimmed),
    }),
    Decoration.inline(start, start + content.content.size, hiddenHeadingInline),
    Decoration.widget(
      start,
      () => {
        const span = document.createElement("span");
        span.textContent = localized;
        return span;
      },
      {
        ignoreSelection: true,
        key: `heading-${heading.pos}-${localized}`,
        side: -1,
      },
    ),
  ];
}

function localizeInlinePrefix(
  entry: BlockEntry,
  match: RegExpExecArray,
  localized: string,
  keyPrefix: string,
): Decoration[] {
  const matchedLabel = match[1]!;
  if (localized.toLowerCase() === `${matchedLabel.toLowerCase()}:`) return [];
  // Full-width colons absorb the following ASCII space; ASCII colons keep the
  // original whitespace in the document so spacing stays intact.
  const replaceLength = localized.endsWith("\uFF1A")
    ? match[0].length
    : matchedLabel.length + 1;
  const start = entry.pos + 2;
  return [
    Decoration.inline(start, start + replaceLength, hidden),
    Decoration.widget(
      start,
      () => {
        const span = document.createElement("span");
        span.textContent = localized;
        return span;
      },
      {
        ignoreSelection: true,
        key: `${keyPrefix}-${entry.pos}-${localized}`,
        side: -1,
      },
    ),
  ];
}

function decorateProjectSummary(
  entries: readonly BlockEntry[],
  t: Translate,
): Decoration[] {
  const decorations: Decoration[] = [];
  for (const entry of entries) {
    const content = entry.node.firstChild;
    if (!content?.isTextblock || content.type.name !== "paragraph") continue;
    const text = inlineText(content);
    const match = currentGoalPrefixPattern.exec(text);
    if (!match) continue;
    decorations.push(
      ...localizeInlinePrefix(entry, match, t(km.metaCurrentGoal), "goal"),
    );
  }
  return decorations;
}

function parseTopLevelSections(blocks: readonly BlockEntry[]): ParsedSection[] {
  const sections: ParsedSection[] = [];
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index]!;
    const level = headingLevel(block.node);
    if (level !== 2) continue;
    const title = block.node.firstChild?.textContent ?? "";
    if (!isDecoratedSectionHeading(title)) continue;
    const entries: BlockEntry[] = [];
    let next = index + 1;
    for (; next < blocks.length; next += 1) {
      const nextLevel = headingLevel(blocks[next]!.node);
      if (nextLevel !== undefined && nextLevel <= level) break;
      if (blocks[next]!.node.textContent.trim()) entries.push(blocks[next]!);
    }
    sections.push({ heading: block, level, title, entries });
    index = next - 1;
  }
  return sections;
}

function decorateBasicInfo(
  entries: readonly BlockEntry[],
  t: Translate,
): Decoration[] {
  const decorations: Decoration[] = [];
  for (const entry of entries) {
    const content = entry.node.firstChild;
    if (!content?.isTextblock || content.type.name !== "bulletListItem")
      continue;
    const text = inlineText(content);
    const match = kvEntryPattern.exec(text);
    if (!match) continue;
    const label = match[1]!;
    const textStart = entry.pos + 2;
    const localized = localizeBasicInfoField(label, t);
    decorations.push(addBlockClass(entry, "knowledge-kv-item"));
    if (localized.toLowerCase() !== label.trim().toLowerCase()) {
      decorations.push(
        Decoration.inline(textStart, textStart + label.length, hidden),
        Decoration.widget(
          textStart,
          () => {
            const span = document.createElement("span");
            span.textContent = localized;
            return span;
          },
          {
            ignoreSelection: true,
            key: `kv-${entry.pos}-${localized}`,
            side: -1,
          },
        ),
      );
    }
  }
  return decorations;
}

function decorateProjectDirections(
  entries: readonly BlockEntry[],
  sectionLevel: number,
  t: Translate,
): Decoration[] {
  const decorations: Decoration[] = [];
  const groups: Array<{ heading: BlockEntry; body: BlockEntry[] }> = [];
  let current: { heading: BlockEntry; body: BlockEntry[] } | null = null;

  for (const entry of entries) {
    const level = headingLevel(entry.node);
    if (level !== undefined && level > sectionLevel) {
      current = { heading: entry, body: [] };
      groups.push(current);
      continue;
    }
    if (current) current.body.push(entry);
  }

  for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
    const { heading, body } = groups[groupIndex]!;
    const headingContent = heading.node.firstChild;
    let lastUpdatedDate: string | undefined;

    for (const item of body) {
      const content = item.node.firstChild;
      if (!content?.isTextblock || content.type.name !== "paragraph") continue;
      const cleanText = stripKnowledgeCitations(content.textContent).trim();
      const updated = directionLastUpdatedPattern.exec(cleanText);
      if (updated) {
        lastUpdatedDate = updated[1]!.trim();
        decorations.push(hideBlock(item));
        continue;
      }
      const metaMatch = directionMetaPattern.exec(inlineText(content));
      if (metaMatch) {
        decorations.push(addBlockClass(item, "knowledge-direction-meta"));
        const rawKey = metaMatch[1]!.toLowerCase();
        const message = rawKey === "owner" ? km.metaOwner : km.metaOutcome;
        decorations.push(
          ...localizeInlinePrefix(item, metaMatch, t(message), "dir-meta"),
        );
      }
    }

    const classes = ["knowledge-direction-heading"];
    if (groupIndex === 0) classes.push("knowledge-direction-heading--first");
    if (lastUpdatedDate) classes.push("knowledge-direction-heading--dated");

    const headingAttrs: Record<string, string> = {
      class: classes.join(" "),
    };
    if (headingContent?.isTextblock) {
      const cleanSourceTitle = stripKnowledgeCitations(
        headingContent.textContent,
      ).trim();
      if (cleanSourceTitle) {
        headingAttrs["data-anchor-slug"] = headingAnchorSlug(cleanSourceTitle);
      }
    }
    decorations.push(
      Decoration.node(
        heading.pos,
        heading.pos + heading.node.nodeSize,
        headingAttrs,
      ),
    );

    if (headingContent?.isTextblock) {
      const text = inlineText(headingContent);
      const prefix = directionPrefixPattern.exec(text);
      if (prefix) {
        decorations.push(
          Decoration.inline(
            heading.pos + 2,
            heading.pos + 2 + prefix[0].length,
            hiddenHeadingInline,
          ),
        );
      }
      if (lastUpdatedDate) {
        const dateLabel = lastUpdatedDate;
        decorations.push(
          Decoration.widget(
            heading.pos + 2 + headingContent.content.size,
            () => {
              const span = document.createElement("span");
              span.className = "knowledge-direction-date";
              span.setAttribute("data-heading-ignore", "true");
              span.textContent = dateLabel;
              return span;
            },
            {
              ignoreSelection: true,
              key: `direction-date-${heading.pos}-${dateLabel}`,
              side: 1,
            },
          ),
        );
      }
    }
  }

  return decorations;
}

const entryLeadingDatePattern = /^(\d{4}-\d{2}(?:-\d{2})?)/u;

function decorateTruncatedSection(
  entries: readonly BlockEntry[],
  sectionKey: ExpandableSectionKey,
  expanded: boolean,
  decorateVisible: (entry: BlockEntry) => Decoration[],
  focusTracker: FocusTracker,
): Decoration[] {
  const decorations: Decoration[] = [];
  const shouldTruncate =
    !expanded && entries.length > KNOWLEDGE_HISTORY_VISIBLE_ENTRIES;
  const keepLast =
    shouldTruncate && sectionKey !== "history" && isAscendingDated(entries);

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    const isHidden = shouldTruncate
      ? keepLast
        ? index < entries.length - KNOWLEDGE_HISTORY_VISIBLE_ENTRIES
        : index >= KNOWLEDGE_HISTORY_VISIBLE_ENTRIES
      : false;
    if (isHidden) {
      decorations.push(hideBlock(entry));
      continue;
    }
    decorations.push(...decorateVisible(entry));
  }

  if (entries.length > KNOWLEDGE_HISTORY_VISIBLE_ENTRIES) {
    const last = entries.at(-1)!;
    const toggleLabel = translate(
      expanded
        ? documentEditorMessages.showLess
        : documentEditorMessages.viewMore,
    );
    decorations.push(
      Decoration.widget(
        last.pos + last.node.nodeSize,
        (view) =>
          sectionToggle(view, sectionKey, expanded, toggleLabel, focusTracker),
        {
          ignoreSelection: true,
          key: `${sectionKey}-${last.pos}-${expanded}-${toggleLabel}`,
          side: -1,
          stopEvent: () => true,
        },
      ),
    );
  }
  return decorations;
}

function isAscendingDated(entries: readonly BlockEntry[]): boolean {
  if (entries.length < 2) return false;
  const first = entryLeadingDatePattern.exec(
    entries[0]!.node.textContent.trim(),
  )?.[1];
  const last = entryLeadingDatePattern.exec(
    entries.at(-1)!.node.textContent.trim(),
  )?.[1];
  return Boolean(first && last && first < last);
}

function decorateDatedBullet(entry: BlockEntry): Decoration[] {
  const content = entry.node.firstChild;
  if (!content?.isTextblock) return [];
  const text = inlineText(content);
  const match = datedEntryPattern.exec(text);
  if (!match) return [];
  const datePart = match[1]!;
  const textStart = entry.pos + 2;
  return [
    Decoration.inline(textStart, textStart + datePart.length, {
      class: "knowledge-dated-date",
    }),
  ];
}

function inlineText(
  node: ProseMirrorNode,
  options: { maskCode?: boolean } = {},
): string {
  // One character per position keeps string offsets aligned with the doc;
  // non-text inline nodes (and optionally inline code) use placeholders.
  let text = "";
  node.forEach((child) => {
    const maskedCode =
      options.maskCode && child.marks.some((mark) => mark.type.spec.code);
    text +=
      child.isText && !maskedCode
        ? child.text!
        : "\uFFFC".repeat(child.nodeSize);
  });
  return text;
}

function hideBlock(entry: BlockEntry): Decoration {
  return Decoration.node(entry.pos, entry.pos + entry.node.nodeSize, hidden);
}

function addBlockClass(entry: BlockEntry, className: string): Decoration {
  return Decoration.node(entry.pos, entry.pos + entry.node.nodeSize, {
    class: className,
  });
}

function headingLevel(block: ProseMirrorNode): number | undefined {
  const content = block.firstChild;
  return content?.type.name === "heading"
    ? Number(content.attrs.level)
    : undefined;
}

function scheduleFocusRestore(button: HTMLButtonElement) {
  queueMicrotask(() => {
    if (button.isConnected) button.focus();
  });
}

function itemsTabsWidget(
  view: EditorView,
  activeTab: ItemsTab,
  openLabel: string,
  openCount: number,
  closedLabel: string,
  closedCount: number,
  tabListLabel: string,
  focusTracker: FocusTracker,
) {
  const bar = document.createElement("div");
  bar.className = "knowledge-items-tabs";
  bar.setAttribute("role", "tablist");
  bar.setAttribute("aria-label", tabListLabel);
  bar.contentEditable = "false";

  const activateTab = (tab: ItemsTab) => {
    focusTracker.target = { kind: "tab", tab };
    view.dispatch(view.state.tr.setMeta(readingKey, { itemsTab: tab }));
  };

  const makeTab = (tab: ItemsTab, label: string, count: number) => {
    const selected = activeTab === tab;
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("role", "tab");
    button.setAttribute("aria-selected", String(selected));
    button.tabIndex = selected ? 0 : -1;
    button.className = selected
      ? "knowledge-items-tab knowledge-items-tab--active"
      : "knowledge-items-tab";
    button.append(document.createTextNode(`${label} `));
    const countSpan = document.createElement("span");
    countSpan.className = "knowledge-items-tab-count";
    countSpan.textContent = `(${count})`;
    button.append(countSpan);
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      activateTab(tab);
    });
    button.addEventListener("keydown", (event) => {
      if (
        event.key === "ArrowRight" ||
        event.key === "ArrowLeft" ||
        event.key === "Home" ||
        event.key === "End"
      ) {
        event.preventDefault();
        event.stopPropagation();
        const nextTab: ItemsTab =
          event.key === "Home"
            ? "open"
            : event.key === "End"
              ? "closed"
              : tab === "open"
                ? "closed"
                : "open";
        activateTab(nextTab);
      }
    });
    if (
      focusTracker.target?.kind === "tab" &&
      focusTracker.target.tab === tab
    ) {
      focusTracker.target = null;
      scheduleFocusRestore(button);
    }
    return button;
  };

  bar.append(
    makeTab("open", openLabel, openCount),
    makeTab("closed", closedLabel, closedCount),
  );
  return bar;
}

function sectionToggle(
  view: EditorView,
  sectionKey: ExpandableSectionKey,
  expanded: boolean,
  label: string,
  focusTracker: FocusTracker,
) {
  const wrapper = document.createElement("div");
  wrapper.className = "knowledge-section-toggle";
  wrapper.contentEditable = "false";
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.setAttribute("aria-expanded", String(expanded));
  button.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    focusTracker.target = { kind: "toggle", sectionKey };
    view.dispatch(
      view.state.tr.setMeta(readingKey, { toggleSection: sectionKey }),
    );
  });
  if (
    focusTracker.target?.kind === "toggle" &&
    focusTracker.target.sectionKey === sectionKey
  ) {
    focusTracker.target = null;
    scheduleFocusRestore(button);
  }
  wrapper.append(button);
  return wrapper;
}
