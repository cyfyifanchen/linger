import { UserGroupIcon } from "@hugeicons/core-free-icons";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { RichMessage, useT } from "@/i18n/use-translation";

import { cardsMessages } from "./cards.messages";
import { CreationMessagePreview } from "./creation-message-preview";
import { ApprovalFooter } from "./approval-card";
import { decisionCardHeading } from "./card-prompts";
import { CardBox, CardHeader } from "./card-shell";
import { useCardDecision } from "./use-card-decision";
import type {
  DecisionMessageCard,
  RoomMessageCardProps,
} from "./room-message-card-contract";

type RoomCreationView = NonNullable<DecisionMessageCard["room_creation"]>;

const emptyActorDisplayNames: Readonly<Record<string, string>> = {};

export function RoomCreationDecision(props: RoomMessageCardProps) {
  const t = useT();
  const decision = useCardDecision(props);
  const { card } = decision;
  const view = card.room_creation;
  if (!view) return null;
  return (
    <CardBox
      label={t(cardsMessages.labelRoomCreation)}
      context={
        <CardHeader
          icon={<Icon icon={UserGroupIcon} size={19} />}
          iconVariant="system"
          subtitle={t(cardsMessages.roomRequest)}
          title={decisionCardHeading(card, t)}
        />
      }
    >
      <div className="mt-3">
        <RoomCreationDecisionView
          view={view}
          actorDisplayNames={props.actorDisplayNames}
        />
      </div>
      <ApprovalFooter
        decision={decision}
        reasonMode="required"
        words={{
          approve: cardsMessages.createRoom,
          approved: cardsMessages.created,
          deny: cardsMessages.dontCreate,
          denied: cardsMessages.notCreated,
          running: cardsMessages.creating,
        }}
      >
        {view.created_room_id ? (
          <OpenCreatedRoomLink
            roomId={view.created_room_id}
            tenantId={props.tenantId}
          />
        ) : null}
      </ApprovalFooter>
    </CardBox>
  );
}

/**
 * The Room an Agent asked to create, as TeamHub froze it: its members and
 * first message.
 */
function RoomCreationDecisionView({
  actorDisplayNames = emptyActorDisplayNames,
  view,
}: {
  actorDisplayNames?: Readonly<Record<string, string>>;
  view: RoomCreationView;
}) {
  const t = useT();
  return (
    <div className="space-y-1.5 text-sm text-app-body">
      <p className="[overflow-wrap:anywhere]">
        <RichMessage
          message={cardsMessages.membersLine}
          tags={{
            label: (text) => (
              <span className="mr-2 text-app-muted">{text}</span>
            ),
          }}
          values={{
            names: view.member_ids
              .map((actorId) => actorDisplayNames[actorId] ?? actorId)
              .join(t(cardsMessages.listSeparator)),
          }}
        />
      </p>
      <CreationMessagePreview
        actorDisplayNames={actorDisplayNames}
        segments={view.initial_message_segments}
      />
    </div>
  );
}

/** The link to a Room TeamHub created from an approved request. */
function OpenCreatedRoomLink({
  roomId,
  tenantId,
}: {
  roomId: string;
  tenantId: string;
}) {
  const t = useT();
  return (
    <Link
      className="card-link card-secondary max-w-[50%]"
      to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(
        roomId,
      )}/chat`}
    >
      <Icon icon={UserGroupIcon} size={14} />
      {t(cardsMessages.openRoom)}
    </Link>
  );
}
