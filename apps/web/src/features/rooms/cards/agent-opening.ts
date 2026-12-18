import type {
  TeamHubMessage,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import {
  SOURCE_LANGUAGE,
  type Language,
  type Translate,
} from "@/i18n/language";

import { agentOpeningMessages as m } from "./agent-opening.messages";
import { cardPromptsMessages } from "./card-prompts.messages";
import type { DecisionMessageCard } from "./room-message-card-contract";

type Question = NonNullable<
  DecisionMessageCard["question"]
>["questions"][number];
type OpeningOption = Extract<keyof typeof m, `opening_${string}`>;

const openingOptions = (Object.keys(m) as (keyof typeof m)[]).filter(
  (key): key is OpeningOption => key.startsWith("opening_"),
);

function openingOptionKeys(card: DecisionMessageCard) {
  const [question] = card.question?.questions ?? [];
  if (
    card.kind !== "question" ||
    card.expires_at ||
    card.question?.questions.length !== 1 ||
    question?.id !== "q1" ||
    question.input !== "radio" ||
    question.options?.length !== 3
  ) {
    return;
  }
  const keys = question.options.map(({ id, label }, index) =>
    openingOptions.find(
      (key) =>
        key === id ||
        // Older openings assigned their IDs by position.
        (card.title === m.title.source &&
          question.prompt === m.question.source &&
          id === `o${index + 1}` &&
          m[key].source === label),
    ),
  );
  if (keys.every((key) => key !== undefined) && new Set(keys).size === 3)
    return keys;
}

export function isBlankAgentOpeningCard(card: DecisionMessageCard): boolean {
  return openingOptionKeys(card) !== undefined;
}

/** The display copy keeps the original IDs, including in answered notices. */
export function displayAgentOpeningQuestion(
  card: DecisionMessageCard,
  question: Question,
  t: Translate,
): Question {
  const keys = openingOptionKeys(card);
  if (!keys) return question;
  return {
    ...question,
    prompt: t(m.question),
    options: question.options.map((option, index) => ({
      ...option,
      label: t(m[keys[index]!]),
    })),
  };
}

/**
 * Blank Agent openings are stored in canonical English. When a Human clicks a
 * preset option in another UI language, submit the localized label so TeamHub
 * hands off that language to the Agent.
 */
export function openingSubmissionAnswers(
  card: DecisionMessageCard,
  answers: Record<string, string | string[]>,
  language: Language,
  t: Translate,
): Record<string, string | string[]> {
  if (language === SOURCE_LANGUAGE) return answers;
  const keys = openingOptionKeys(card);
  const question = card.question?.questions[0];
  if (!keys || !question) return answers;
  const chosen = answers[question.id];
  if (typeof chosen !== "string") return answers;
  const index = question.options?.findIndex((option) => option.id === chosen);
  if (index === undefined || index < 0) return answers;
  return { ...answers, [question.id]: t(m[keys[index]!]) };
}

function greetingName(body: string, template: string): string | undefined {
  const [start, end] = template.split("{name}") as [string, string];
  if (!body.startsWith(start) || !body.endsWith(end)) return;
  const name = body.slice(start.length, -end.length);
  if (name && !/[\s@]/u.test(name)) return name;
}

/** Both opening messages are posted together. The adjacent card identifies
 * the template even after the Agent is renamed or the card is answered. */
export function displayAgentOpeningGreeting(
  message: TeamHubMessage,
  next: TeamHubMessage | undefined,
  directPeerId: string | undefined,
  t: Translate,
): string | undefined {
  // The greeting only needs the adjacent decision identity, even in a partial history.
  const opening = next?.card;
  const segment = message.segments[0];
  if (
    !directPeerId ||
    opening?.intent !== "decision_requested" ||
    next?.room_id !== message.room_id ||
    next.author.id !== directPeerId ||
    opening.requester?.id !== directPeerId ||
    message.author.id !== directPeerId ||
    message.author.kind !== "agent" ||
    message.message_kind !== "conversation" ||
    message.card ||
    message.card_title ||
    message.attachments.length ||
    message.context_messages?.length ||
    message.reply_to_message_id ||
    message.segments.length !== 1 ||
    segment?.type !== "text"
  ) {
    return;
  }

  const body = segment.content;
  if (opening.kind === "profile_setup_apps") {
    const name = greetingName(body, m.anotherMeGreeting.source);
    if (name === "there") return t(m.anotherMeGreetingUnnamed);
    if (name) return t(m.anotherMeGreeting, { name });
  }
  if (isBlankAgentOpeningCard(opening)) {
    const name = greetingName(body, m.blankGreeting.source);
    if (name === "there") return t(m.blankGreetingUnnamed);
    if (name) return t(m.blankGreeting, { name });
  }
}

/**
 * Localizes TeamHub's built-in opening card prompts and greetings in a Direct
 * Room's latest-message preview (sidebar rows and desktop notices), while
 * leaving ordinary messages untouched.
 */
export function displayRoomLatestMessage(
  room: Pick<TeamHubRoomListItem, "kind" | "direct_peer" | "latest_message">,
  t: Translate,
): string {
  const latest = room.latest_message;
  if (!latest) return "";
  const raw = latest.raw_message;
  if (
    room.kind !== "direct" ||
    latest.author.kind !== "agent" ||
    (room.direct_peer &&
      (room.direct_peer.kind !== "agent" ||
        latest.author.id !== room.direct_peer.id))
  ) {
    return raw;
  }
  if (raw === m.title.source && latest.room_seq <= 2) return t(m.title);
  if (raw === cardPromptsMessages.profileSetupApps.source) {
    return t(cardPromptsMessages.profileSetupApps);
  }
  if (raw === cardPromptsMessages.profileSetupSources.source) {
    return t(cardPromptsMessages.profileSetupSources);
  }
  if (latest.room_seq === 1) {
    const blankName = greetingName(raw, m.blankGreeting.source);
    if (blankName === "there") return t(m.blankGreetingUnnamed);
    if (blankName) return t(m.blankGreeting, { name: blankName });
    const anotherMeName = greetingName(raw, m.anotherMeGreeting.source);
    if (anotherMeName === "there") return t(m.anotherMeGreetingUnnamed);
    if (anotherMeName) return t(m.anotherMeGreeting, { name: anotherMeName });
  }
  return raw;
}
