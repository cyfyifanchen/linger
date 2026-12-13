import { useId, useMemo, useState } from "react";

import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import {
  buildDocumentSearchIndex,
  buildSkillSearchIndex,
  buildSkillTokenMap,
  findDocumentCandidates,
  findMessageSkillQuery,
  findSkillCandidates,
  type MessageDocumentOption,
  type MessageSkillOption,
  type MessageSkillQuery,
} from "./message-composer-references";
import {
  findMessageMentionCandidates,
  findMessageMentionQuery,
  type MessageMentionQuery,
} from "./message-mentions";
import type { ComposerDraft } from "./use-composer-draft";

const mentionTabs = ["all", "people", "docs"] as const;
const peopleMentionTabs = ["all", "people"] as const;
const EMPTY_ACTORS: TeamHubActorRef[] = [];
const EMPTY_DOCUMENTS: MessageDocumentOption[] = [];
const EMPTY_AT_PICKER_ITEMS: AtPickerItem[] = [];
const EMPTY_SKILLS: MessageSkillOption[] = [];
const EMPTY_TOKEN_MAP: ReadonlyMap<string, string> = new Map();
export type MentionTab = (typeof mentionTabs)[number];

export type AtPickerItem =
  | { actor: TeamHubActorRef; kind: "actor" }
  | { document: MessageDocumentOption; kind: "document" };

export interface ComposerPickerInput {
  defaultSkillAgent?: TeamHubActorRef;
  documentMentionsEnabled: boolean;
  draft: ComposerDraft;
  mentionOptions: TeamHubActorRef[];
  onDocumentQueryChange?: (query: string | null) => void;
  skillOptions: MessageSkillOption[];
}

/** The `@` mention picker and the `/` Skill picker opened from the caret. */
export function useComposerPicker({
  defaultSkillAgent,
  documentMentionsEnabled,
  draft: { documentOptions, selectedMentionsRef },
  mentionOptions,
  onDocumentQueryChange,
  skillOptions,
}: ComposerPickerInput) {
  const [mentionQuery, setMentionQuery] = useState<MessageMentionQuery | null>(
    null,
  );
  const [mentionSelection, setMentionSelection] = useState(0);
  const [mentionTab, setMentionTab] = useState<MentionTab>("all");
  const [skillQuery, setSkillQuery] = useState<MessageSkillQuery | null>(null);
  const mentionListId = useId();
  const hasNonEmptyMentionQuery = Boolean(mentionQuery?.query);
  const matchingRoomMentions = useMemo(() => {
    if (!mentionQuery || mentionTab === "docs") return EMPTY_ACTORS;
    return findMessageMentionCandidates(mentionQuery, mentionOptions);
  }, [mentionOptions, mentionQuery, mentionTab]);
  const needsDocumentSearchIndex =
    documentMentionsEnabled &&
    mentionTab !== "people" &&
    hasNonEmptyMentionQuery &&
    documentOptions.length > 0;
  const documentSearchIndex = useMemo(
    () =>
      needsDocumentSearchIndex
        ? buildDocumentSearchIndex(documentOptions)
        : null,
    [documentOptions, needsDocumentSearchIndex],
  );
  const matchingDocuments = useMemo(() => {
    if (!documentMentionsEnabled || !mentionQuery || mentionTab === "people") {
      return EMPTY_DOCUMENTS;
    }
    if (!mentionQuery.query) {
      return documentOptions;
    }
    return findDocumentCandidates(
      mentionQuery,
      documentOptions,
      documentSearchIndex ?? undefined,
    );
  }, [
    documentMentionsEnabled,
    documentOptions,
    documentSearchIndex,
    mentionQuery,
    mentionTab,
  ]);
  const availableMentionTabs = documentMentionsEnabled
    ? mentionTabs
    : peopleMentionTabs;
  const atPickerItems = useMemo<AtPickerItem[]>(() => {
    if (!mentionQuery) return EMPTY_AT_PICKER_ITEMS;
    const items: AtPickerItem[] = [];
    if (mentionTab !== "docs") {
      for (const actor of matchingRoomMentions) {
        items.push({ actor, kind: "actor" });
      }
    }
    if (mentionTab !== "people") {
      for (const document of matchingDocuments) {
        items.push({ document, kind: "document" });
      }
    }
    return items;
  }, [matchingDocuments, matchingRoomMentions, mentionQuery, mentionTab]);
  const hasSkillQuery = skillQuery !== null;
  const hasNonEmptySkillQuery = Boolean(skillQuery?.query);
  const skillTokenMap = useMemo(
    () =>
      hasSkillQuery && skillOptions.length > 0
        ? buildSkillTokenMap(skillOptions)
        : EMPTY_TOKEN_MAP,
    [hasSkillQuery, skillOptions],
  );
  const skillSearchIndex = useMemo(
    () =>
      hasNonEmptySkillQuery && skillOptions.length > 0
        ? buildSkillSearchIndex(skillOptions, skillTokenMap)
        : null,
    [hasNonEmptySkillQuery, skillOptions, skillTokenMap],
  );
  const matchingSkills = useMemo(() => {
    if (!skillQuery) return EMPTY_SKILLS;
    return findSkillCandidates(
      skillQuery,
      skillOptions,
      skillSearchIndex ?? undefined,
    );
  }, [skillOptions, skillQuery, skillSearchIndex]);
  const selectablePickerIndices = useMemo(
    () =>
      hasSkillQuery
        ? matchingSkills.map((_, index) => index)
        : atPickerItems.flatMap((item, index) =>
            isAtPickerItemSelectable(item) ? [index] : [],
          ),
    [atPickerItems, hasSkillQuery, matchingSkills],
  );
  const activePickerLength = selectablePickerIndices.length;
  const activeMentionIndex =
    selectablePickerIndices[mentionSelection] === mentionSelection ||
    selectablePickerIndices.includes(mentionSelection)
      ? mentionSelection
      : (selectablePickerIndices[0] ?? 0);

  /** Opens or closes the `@` picker and reports the Document query to the owner. */
  function applyMentionQuery(nextMentionQuery: MessageMentionQuery | null) {
    setMentionQuery((current) =>
      current &&
      nextMentionQuery &&
      current.start === nextMentionQuery.start &&
      current.end === nextMentionQuery.end &&
      current.query === nextMentionQuery.query
        ? current
        : nextMentionQuery,
    );
    onDocumentQueryChange?.(
      documentMentionsEnabled && nextMentionQuery
        ? nextMentionQuery.query
        : null,
    );
  }

  function updateMentionQuery(nextBody: string, cursor: number) {
    const nextMentionQuery = findMessageMentionQuery(nextBody, cursor);
    applyMentionQuery(nextMentionQuery);
    const nextSkillQuery = nextMentionQuery
      ? null
      : findMessageSkillQuery(
          nextBody,
          cursor,
          selectedMentionsRef.current,
          defaultSkillAgent,
        );
    const validSkillQuery =
      nextSkillQuery &&
      skillOptions.some((skill) => skill.agent.id === nextSkillQuery.agent.id)
        ? nextSkillQuery
        : null;
    setSkillQuery((current) =>
      current &&
      validSkillQuery &&
      current.start === validSkillQuery.start &&
      current.end === validSkillQuery.end &&
      current.query === validSkillQuery.query &&
      current.agent.id === validSkillQuery.agent.id
        ? current
        : validSkillQuery,
    );
    setMentionSelection(0);
    // A fresh query opens the picker on the first tab, and so does jumping to
    // a different @ token. Narrowing or editing the same open query keeps the
    // tab the user chose — the tabs are clickable mid-query, and losing the
    // choice on every keystroke makes the Docs tab useless.
    if (nextMentionQuery && mentionQuery?.start !== nextMentionQuery.start)
      setMentionTab("all");
  }

  function closePicker() {
    applyMentionQuery(null);
    setSkillQuery(null);
  }

  return {
    activeMentionIndex,
    activePickerLength,
    applyMentionQuery,
    atPickerItems,
    availableMentionTabs,
    closePicker,
    matchingSkills,
    mentionListId,
    mentionQuery,
    mentionTab,
    selectablePickerIndices,
    setMentionSelection,
    setMentionTab,
    setSkillQuery,
    skillQuery,
    skillTokenMap,
    updateMentionQuery,
  };
}

export type ComposerPicker = ReturnType<typeof useComposerPicker>;

export function adjacentSelectableIndex(
  indices: number[],
  current: number,
  direction: -1 | 1,
) {
  const position =
    indices[current] === current
      ? current
      : Math.max(0, indices.indexOf(current));
  return indices[
    Math.min(indices.length - 1, Math.max(0, position + direction))
  ]!;
}

export function adjacentMentionTab(
  current: MentionTab,
  direction: -1 | 1,
  tabs: readonly MentionTab[],
) {
  const index = tabs.indexOf(current);
  return tabs[(index + direction + tabs.length) % tabs.length]!;
}

function isAtPickerItemSelectable(item: AtPickerItem) {
  return item.kind === "actor" || item.kind === "document";
}
