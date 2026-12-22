import type { TeamHubPersonalProfileTimelineEntry } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { wikiMessages as m } from "./wiki.messages";

export interface TimelineDisplayEntry {
  key: string;
  entry: TeamHubPersonalProfileTimelineEntry;
}

export interface TimelineGroup {
  key: string;
  heading?: string;
  label: string;
  entries: TimelineDisplayEntry[];
}

interface TimelineSortKey {
  tier: number;
  primary: number;
  secondary: number;
}

const UPPER_BOUND_MARKER = /[≤≦]|<=/;
const RANGE_UPPER_BOUND = /(\d{4}(?:[./-]\d{1,2})?)\s*[–—-]\s*(?:[≤≦]|<=)\s*/g;
const LEADING_UPPER_BOUND = /^(?:[–—-]\s*)?(?:[≤≦]|<=)\s*/;
const PERIOD_RANGE_START =
  /^\d{4}(?:[./-]\d{1,2})?\s*[–—-]\s*(?:\d{4}|[A-Za-z])/;
const SAME_YEAR_RANGE = /^(\d{4})\s*[–—-]\s*\1$/;
const ONGOING_PERIOD = /\bpresent\b/i;
const PROSE_RANGE_UPPER_BOUND =
  /\b((?:19|20)\d{2}(?:[./-]\d{1,2})?)\s*[–—-]\s*(?:[≤≦]|<=)\s*((?:19|20)\d{2})\b/g;
const PROSE_YEAR_UPPER_BOUND = /(?:[≤≦]|<=)\s*((?:19|20)\d{2})\b/g;

// Removes legacy date/year upper-bound markers (2019–≤2023, ≤2020, <=2020)
// from non-period Profile prose while preserving legitimate non-date
// quantities such as "≤ 3 bullets" or "SLA - <= 50ms".
export function sanitizeProfileText(text: string): string {
  if (!UPPER_BOUND_MARKER.test(text)) return text;
  return text
    .replace(PROSE_RANGE_UPPER_BOUND, "$1–$2")
    .replace(PROSE_YEAR_UPPER_BOUND, "$1");
}

// Strips legacy upper-bound qualifiers (≤ / <=) and collapses identical
// start/end years (2018–2018 → 2018). Empty periods stay blank.
export function formatTimelinePeriod(period: string, t?: Translate): string {
  let formatted = period.trim();
  if (UPPER_BOUND_MARKER.test(formatted)) {
    formatted = formatted.replace(RANGE_UPPER_BOUND, "$1–");
    if (LEADING_UPPER_BOUND.test(formatted)) {
      const stripped = formatted.replace(LEADING_UPPER_BOUND, "");
      formatted =
        /^\d{4}/.test(stripped) && !PERIOD_RANGE_START.test(stripped)
          ? `–${stripped}`
          : stripped;
    }
    formatted = formatted.replace(/(?:[≤≦]|<=)\s*/g, "");
  }
  const sameYear = SAME_YEAR_RANGE.exec(formatted);
  if (sameYear) return sameYear[1]!;
  // Sorting uses the canonical period. Localize only the reader's label.
  return t
    ? formatted.replace(ONGOING_PERIOD, () => t(m.ongoingPeriod))
    : formatted;
}

// Orders entries newest first, whatever order the model wrote: ongoing roles
// come first, then finished entries from most recent to oldest, with undated
// entries last in their original order.
export function newestFirst(
  entries: TeamHubPersonalProfileTimelineEntry[],
): TeamHubPersonalProfileTimelineEntry[] {
  const rank = (period: string): TimelineSortKey => {
    const normalized = formatTimelinePeriod(period).trim();
    const years = [...normalized.matchAll(/\d{4}/g)].map((match) =>
      Number(match[0]),
    );
    const firstYear = years[0];
    const lastYear = years[years.length - 1];
    if (ONGOING_PERIOD.test(normalized)) {
      return {
        tier: 2,
        primary: firstYear ?? Infinity,
        secondary: 0,
      };
    }
    if (firstYear === undefined || lastYear === undefined) {
      return { tier: 0, primary: -Infinity, secondary: -Infinity };
    }
    const endsHere = /^[–—-]\s*\d{4}/.test(normalized);
    if (years.length >= 2) {
      return { tier: 1, primary: lastYear, secondary: firstYear * 10 + 1 };
    }
    return {
      tier: 1,
      primary: firstYear,
      secondary: firstYear * 10 + (endsHere ? 0 : 1),
    };
  };
  return entries
    .map((entry, index) => ({ entry, index, key: rank(entry.period) }))
    .sort((left, right) => {
      if (left.key.tier !== right.key.tier)
        return right.key.tier - left.key.tier;
      if (left.key.primary !== right.key.primary)
        return right.key.primary - left.key.primary;
      if (left.key.secondary !== right.key.secondary)
        return right.key.secondary - left.key.secondary;
      return left.index - right.index;
    })
    .map(({ entry }) => entry);
}

function toDisplayEntries(
  entries: TeamHubPersonalProfileTimelineEntry[],
): TimelineDisplayEntry[] {
  const entryCounts = new Map<string, number>();
  return newestFirst(entries).map((entry) => {
    const base = `${entry.period}|${entry.organization}|${entry.role}`;
    const seen = (entryCounts.get(base) ?? 0) + 1;
    entryCounts.set(base, seen);
    return { key: `${base}#${seen}`, entry };
  });
}

// Separates Employment and Education when entries carry a structured kind;
// legacy untyped timelines render as one unheaded list without guessing.
export function timelineGroups(
  entries: TeamHubPersonalProfileTimelineEntry[],
  t: Translate,
): TimelineGroup[] {
  const employment: TeamHubPersonalProfileTimelineEntry[] = [];
  const education: TeamHubPersonalProfileTimelineEntry[] = [];
  const untyped: TeamHubPersonalProfileTimelineEntry[] = [];
  for (const entry of entries) {
    if (entry.kind === "employment") employment.push(entry);
    else if (entry.kind === "education") education.push(entry);
    else untyped.push(entry);
  }
  if (!employment.length && !education.length) {
    return [
      {
        key: "timeline",
        label: t(m.timeline),
        entries: toDisplayEntries(untyped),
      },
    ];
  }
  const groups: TimelineGroup[] = [];
  if (employment.length) {
    const label = t(m.employment);
    groups.push({
      key: "employment",
      heading: label,
      label,
      entries: toDisplayEntries(employment),
    });
  }
  if (education.length) {
    const label = t(m.education);
    groups.push({
      key: "education",
      heading: label,
      label,
      entries: toDisplayEntries(education),
    });
  }
  if (untyped.length) {
    const label = t(m.timeline);
    groups.push({
      key: "timeline",
      heading: label,
      label,
      entries: toDisplayEntries(untyped),
    });
  }
  return groups;
}
