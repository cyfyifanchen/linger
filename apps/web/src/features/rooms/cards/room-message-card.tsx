import { lazy, Suspense } from "react";

import {
  decisionFields,
  knownRoomMessageCard,
  type RoomMessageCardProps,
} from "./room-message-card-contract";

const views = {
  question: lazy(async () => ({
    default: (await import("./decision-question-view")).QuestionDecision,
  })),
  profile_setup: lazy(async () => ({
    default: (await import("./decision-profile-setup-view"))
      .ProfileSetupDecision,
  })),
  connection_auth: lazy(async () => ({
    default: (await import("./decision-connection-auth-view"))
      .ConnectionAuthDecision,
  })),
  provider_key: lazy(async () => ({
    default: (await import("./decision-provider-key-view")).ProviderKeyDecision,
  })),
  search_key: lazy(async () => ({
    default: (await import("./decision-search-key-view")).SearchKeyDecision,
  })),
  browser_connection: lazy(async () => ({
    default: (await import("./decision-browser-connection-view"))
      .BrowserConnectionDecision,
  })),
  computer_permission: lazy(async () => ({
    default: (await import("./decision-computer-permission-view"))
      .ComputerPermissionDecision,
  })),
  web_site_auth: lazy(async () => ({
    default: (await import("./decision-web-site-auth-view"))
      .WebSiteAuthDecision,
  })),
  agent_change: lazy(async () => ({
    default: (await import("./decision-agent-change-view")).AgentChangeDecision,
  })),
  connector_write: lazy(async () => ({
    default: (await import("./decision-connector-write-view"))
      .ConnectorWriteDecision,
  })),
  room_creation: lazy(async () => ({
    default: (await import("./decision-room-creation-view"))
      .RoomCreationDecision,
  })),
  runtime_permission: lazy(async () => ({
    default: (await import("./decision-runtime-permission-view"))
      .RuntimePermissionDecision,
  })),
};

export function RoomMessageCard(props: RoomMessageCardProps) {
  const card = knownRoomMessageCard(props.card);
  if (!card) return null;
  const View = views[decisionFields[card.kind]];
  // Search key requests can bump version on the same decision_id to switch
  // providers; isolate search_key state per version without disturbing other
  // cards' local draft inputs.
  const viewKey =
    card.kind === "search_key"
      ? `${card.decision_id}:${card.version}`
      : card.decision_id;
  return (
    <Suspense key={viewKey} fallback={null}>
      <View {...props} card={card} />
    </Suspense>
  );
}
