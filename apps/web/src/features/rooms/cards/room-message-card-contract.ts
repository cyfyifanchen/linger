import type { TeamHubMessageCard } from "@/features/teamhub/teamhub-types";

export type DecisionMessageCard = Extract<
  TeamHubMessageCard,
  { intent: "decision_requested" }
>;

type Kind = DecisionMessageCard["kind"];

// A new TeamHub kind needs an explicit renderer before it can take actions.
export const decisionFields = {
  connector_write: "connector_write",
  agent_change: "agent_change",
  runtime_permission: "runtime_permission",
  room_creation: "room_creation",
  profile_setup_apps: "profile_setup",
  profile_setup_web_search: "profile_setup",
  profile_setup_sources: "profile_setup",
  question: "question",
  connection_auth: "connection_auth",
  browser_connection: "browser_connection",
  computer_permission: "computer_permission",
  web_site_auth: "web_site_auth",
  provider_key: "provider_key",
  search_key: "search_key",
} as const satisfies Record<Kind, keyof TeamHubMessageCard>;

type KnownCard = {
  [K in Kind]: DecisionMessageCard & { kind: K } & Required<
      Pick<TeamHubMessageCard, (typeof decisionFields)[K]>
    >;
}[Kind];

const viewFields = new Set(Object.values(decisionFields));

/** Only a known kind with its matching view can replace the original message. */
export function knownRoomMessageCard(card: TeamHubMessageCard | undefined) {
  if (
    card?.intent !== "decision_requested" ||
    !Object.hasOwn(decisionFields, card.kind)
  )
    return;
  const key = decisionFields[card.kind];
  if (!card[key]) return;
  for (const other of viewFields) {
    if (other !== key && card[other]) return;
  }
  return card as KnownCard;
}

export interface DecisionProps {
  card: DecisionMessageCard;
  currentActorId?: string;
  messageId: string;
  onDecision: (decision: RoomCardDecision) => Promise<void> | void;
  roomMemberDecisionAllowed?: boolean;
  /** When expanded from a collapsed 40px receipt, answered views stay visible. */
  showSettled?: boolean;
}

export interface RoomMessageCardProps extends DecisionProps {
  actorDisplayNames?: Readonly<Record<string, string>>;
  roomId: string;
  tenantId: string;
}

export interface RoomCardDecision {
  approvalScope?: "once" | "task" | "always";
  connectionId?: string;
  answers?: Record<string, string | string[]>;
  attachmentUploadIds?: string[];
  decision: "approve" | "connected" | "deny" | "done" | "skipped" | "submit";
  expectedVersion: number;
  feedback?: string;
  links?: string[];
  messageId: string;
  remember?: boolean;
  /** The decision the card names. */
  requestId: string;
}
