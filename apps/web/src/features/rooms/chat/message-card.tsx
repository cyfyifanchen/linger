import type { ReactNode } from "react";
import { Link } from "react-router";

import { useT } from "@/i18n/use-translation";

import { CardBox } from "../cards/card-shell";
import { ActorAvatar } from "../members/actor-avatar";
import { chatMessages } from "./chat.messages";
import { useProfileCardContent } from "./profile-card-content";

interface ProfileCardInfo {
  actorId: string;
  wikiPath: string;
  subtitle?: string;
  tenantId: string;
  roomId: string;
  authorId: string;
}

interface MessageCardProps {
  children: ReactNode;
  /** The Message's file items, or nothing when it has none. */
  files?: ReactNode;
  profile?: ProfileCardInfo;
  profileChildren?: ReactNode;
  title: string;
  wide?: boolean;
}

export function MessageCard(props: MessageCardProps) {
  return props.profile ? (
    <ProfileCardCandidate {...props} profile={props.profile} />
  ) : (
    <MessageCardLayout {...props} />
  );
}

function ProfileCardCandidate(
  props: MessageCardProps & { profile: ProfileCardInfo },
) {
  const content = useProfileCardContent({
    children: props.profileChildren ?? props.children,
    tenantId: props.profile.tenantId,
    roomId: props.profile.roomId,
    authorId: props.profile.authorId,
  });
  return (
    <MessageCardLayout
      {...props}
      profile={content.isOwnProfileDelivery ? props.profile : undefined}
      profileContent={content}
    />
  );
}

function MessageCardLayout({
  children,
  files,
  profile,
  title,
  wide,
  profileContent,
}: MessageCardProps & {
  profileContent?: ReturnType<typeof useProfileCardContent>;
}) {
  const t = useT();
  return (
    <CardBox
      label={title}
      wide={wide || Boolean(profile)}
      className="mt-0 flex flex-col gap-3"
      data-message-card
    >
      <header className="flex min-w-0 items-center gap-3">
        {profile ? (
          <ActorAvatar
            actorId={profile.actorId}
            kind="human"
            name={title}
            size="card"
          />
        ) : null}
        <div className="min-w-0 flex-1">
          <h3 className="card-title">{title}</h3>
          {profile?.subtitle ? (
            <p className="mt-0.5 text-xs text-app-muted [overflow-wrap:anywhere]">
              {profile.subtitle}
            </p>
          ) : null}
        </div>
        {profile ? (
          <Link
            className="card-secondary inline-flex min-h-9 max-w-[45%] shrink-0 items-center justify-center rounded-full px-3 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus"
            to={profile.wikiPath}
          >
            {t(chatMessages.viewProfile)}
          </Link>
        ) : null}
      </header>
      {profile || children ? (
        <div className="card-delivery-content min-w-0 text-sm text-app-ink [overflow-wrap:anywhere]">
          {profile ? profileContent?.body : children}
        </div>
      ) : null}
      {files ? (
        <div className="card-delivery-content flex min-w-0 flex-col gap-2">
          {files}
        </div>
      ) : null}
      {profile ? profileContent?.sources : null}
    </CardBox>
  );
}
