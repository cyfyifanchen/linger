import {
  useProfileSources,
  WikiProfileSourcesRow,
} from "./wiki-profile-sources";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams, useSearchParams } from "react-router";
import { ReadOnlyBlockNoteDocument } from "@/components/read-only-blocknote-document";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  personalProfileQueryKey,
  personalProfileQueryOptions,
} from "@/features/settings/personal-profile-queries";
import { accountProfileQueryOptions } from "@/features/settings/account-profile-queries";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { teamHubIdentityQueryOptions } from "@/features/rooms/room-queries";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubPersonalProfileDocument,
  TeamHubPersonalProfileModule,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { WikiProfileIntro } from "./wiki-get-started";
import {
  useAnotherMeActorId,
  WikiWorkingCenter,
  WikiWorkingLine,
} from "./wiki-working-card";
import { WikiProfileEditor } from "./wiki-profile-editor";
import {
  formatTimelinePeriod,
  sanitizeProfileText,
  timelineGroups,
  type TimelineGroup,
} from "./wiki-profile-timeline";
import { wikiMessages as m } from "./wiki.messages";
import "./wiki-profile-page.css";

type ProfilePart =
  | { key: string; kind: "markdown"; markdown: string }
  | { key: string; kind: "timeline"; groups: TimelineGroup[] };

// Profile fields are plain text; escape Markdown syntax so field content can
// never change the article structure.
function plainMarkdown(text: string): string {
  return sanitizeProfileText(text)
    .replace(/\s*\n\s*/g, " ")
    .trim()
    .replace(/([\\`*_{}[\]<>#|!~])/g, "\\$1")
    .replace(/^([-+])(\s)/, "\\$1$2")
    .replace(/^(\d+)([.)]\s)/, "$1\\$2");
}

function pointsMarkdown(points: TeamHubPersonalProfileModule["points"]) {
  return points.flatMap((point) => {
    const text = point.text.trim();
    return [
      `- **${plainMarkdown(point.title)}**${text ? `: ${plainMarkdown(text)}` : ""}`,
      ...point.items.map((item) => `  - ${plainMarkdown(item)}`),
    ];
  });
}

// The infobox already titles the page with the account name, so the article
// renders each non-empty module as a level-2 section; each point is one
// "**Title**: text" bullet with its items nested under it. Background shows
// its overview first, then its Timeline and points. Empty modules are omitted
// so incremental chat-grown profiles stay clean without placeholder headings.
function profileArticleParts(
  profile: TeamHubPersonalProfileDocument,
  t: Translate,
): ProfilePart[] {
  const { background } = profile;
  const parts: ProfilePart[] = [];
  const hasBackground =
    Boolean(background.overview.trim()) ||
    background.timeline.length > 0 ||
    background.points.length > 0;
  if (hasBackground) {
    parts.push({
      key: "background-heading",
      kind: "markdown",
      markdown: `## ${plainMarkdown(t(m.background))}`,
    });
    if (background.overview.trim())
      parts.push({
        key: "background-overview",
        kind: "markdown",
        markdown: plainMarkdown(background.overview),
      });
    if (background.timeline.length)
      parts.push({
        key: "background-timeline",
        kind: "timeline",
        groups: timelineGroups(background.timeline, t),
      });
    if (background.points.length)
      parts.push({
        key: "background-points",
        kind: "markdown",
        markdown: pointsMarkdown(background.points).join("\n"),
      });
  }
  for (const [key, label, module] of [
    [
      "communication-style",
      t(m.communicationStyle),
      profile.communication_style,
    ],
    ["working-style", t(m.workingStyle), profile.working_style],
    ["preferences", t(m.preferences), profile.preferences],
    ["writing-style", t(m.writingStyle), profile.writing_style],
  ] as const) {
    const overview = module.overview.trim();
    if (!overview && module.points.length === 0) continue;
    parts.push({
      key,
      kind: "markdown",
      markdown: [
        `## ${plainMarkdown(label)}`,
        ...(overview ? ["", plainMarkdown(overview)] : []),
        ...(module.points.length ? ["", ...pointsMarkdown(module.points)] : []),
      ].join("\n"),
    });
  }
  return parts.filter(
    (part) => part.kind === "timeline" || part.markdown.trim(),
  );
}

function ProfileTimeline({ groups }: { groups: TimelineGroup[] }) {
  const t = useT();
  const hasAnyPeriod = groups.some((group) =>
    group.entries.some(({ entry }) =>
      Boolean(formatTimelinePeriod(entry.period)),
    ),
  );
  return (
    <div
      className={
        hasAnyPeriod
          ? "wiki-profile-timeline-groups"
          : "wiki-profile-timeline-groups wiki-profile-timeline-groups-undated"
      }
    >
      {groups.map((group) => (
        <section className="wiki-profile-timeline-group" key={group.key}>
          {group.heading ? (
            <h3 className="wiki-profile-timeline-heading">{group.heading}</h3>
          ) : null}
          <ol aria-label={group.label} className="wiki-profile-timeline">
            {group.entries.map(({ key, entry }) => {
              const period = formatTimelinePeriod(entry.period, t);
              return (
                <li className="wiki-profile-timeline-entry" key={key}>
                  {hasAnyPeriod ? (
                    <span
                      aria-hidden={period ? undefined : true}
                      className="wiki-profile-timeline-period"
                    >
                      {period}
                    </span>
                  ) : null}
                  <div className="min-w-0">
                    <p className="wiki-profile-timeline-organization">
                      {entry.place
                        ? `${sanitizeProfileText(entry.organization)} · ${sanitizeProfileText(entry.place)}`
                        : sanitizeProfileText(entry.organization)}
                    </p>
                    {entry.role ? (
                      <p className="wiki-profile-timeline-role">
                        {sanitizeProfileText(entry.role)}
                      </p>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ol>
        </section>
      ))}
    </div>
  );
}

export function WikiProfilePage() {
  const { tenantId = "" } = useParams();
  const { client } = useTeamHubRuntime();
  const t = useT();
  const sourcePicker = useProfileSources(client);
  const profile = useQuery(personalProfileQueryOptions(client, tenantId));
  const account = useQuery(accountProfileQueryOptions(client, tenantId));
  // The Actor ID seeds the initials tint, so this avatar matches the rail's.
  const actorId = useQuery(
    teamHubIdentityQueryOptions(client),
  ).data?.actors.find((actor) => actor.tenant_id === tenantId)?.id;
  const anotherMe = useAnotherMeActorId(tenantId);
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const editing = searchParams.get("edit") === "1";
  const setEditing = (next: boolean) =>
    setSearchParams(next ? { edit: "1" } : {});
  const save = useMutation({
    mutationFn: (input: Parameters<typeof client.replacePersonalProfile>[1]) =>
      client.replacePersonalProfile(tenantId, input),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: personalProfileQueryKey(tenantId),
      });
      setEditing(false);
    },
  });
  const saveError =
    save.error instanceof TeamHubError && save.error.status === 409
      ? t(m.profileChanged)
      : (save.error?.message ?? null);
  if (profile.isPending || account.isPending)
    return (
      <p
        className="flex items-center gap-2 text-sm text-app-muted"
        role="status"
      >
        <Spinner size={16} />
        {t(m.loadingProfile)}
      </p>
    );
  if (profile.error || account.error)
    return (
      <div role="alert">
        <p>{profile.error?.message ?? account.error?.message}</p>
        <Button
          tone="secondary"
          onClick={() => {
            void profile.refetch();
            void account.refetch();
          }}
        >
          {t(m.retryProfile)}
        </Button>
      </div>
    );
  const current = profile.data.current;
  const building = Boolean(profile.data.building_since);
  const person = account.data;
  const parts = current ? profileArticleParts(current.profile, t) : [];
  // The infobox title already names the person.
  const details = [
    { key: "organization", label: m.organization, value: person.organization },
    { key: "email", label: m.email, value: person.email },
  ].filter((detail) => detail.value);
  return (
    <div className="wiki-profile mx-auto w-full max-w-[1000px] pb-4">
      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_320px] xl:gap-8">
        <aside
          aria-label={t(m.profileDetails)}
          className="wiki-profile-infobox xl:sticky xl:top-6 xl:order-2"
        >
          <h2 className="wiki-profile-infobox-title">{person.name}</h2>
          <div className="wiki-profile-infobox-avatar flex justify-center px-4 py-4">
            {person.avatar_image ? (
              <img
                alt={t(commonMessages.avatar, { name: person.name })}
                className="size-24 rounded-lg object-cover"
                src={person.avatar_image}
              />
            ) : (
              <ActorAvatar
                actorId={actorId}
                kind="human"
                name={person.name}
                size="lg"
              />
            )}
          </div>
          <dl>
            {details.map((detail) => (
              <div className="wiki-profile-infobox-row" key={detail.key}>
                <dt>{t(detail.label)}</dt>
                <dd>{detail.value}</dd>
              </div>
            ))}
            <WikiProfileSourcesRow
              client={client}
              tenantId={tenantId}
              sourcePicker={sourcePicker}
            />
          </dl>
        </aside>
        <div className="wiki-profile-body min-w-0 xl:order-1">
          {building && parts.length ? (
            <WikiWorkingLine
              actorId={anotherMe}
              className="mb-6"
              text={t(m.updatingProfile)}
            />
          ) : null}
          {current && editing ? (
            <WikiProfileEditor
              error={saveError}
              markdown={current.markdown}
              onCancel={() => {
                save.reset();
                setEditing(false);
              }}
              onSave={(markdown) =>
                save.mutate({ base_revision_id: current.id, markdown })
              }
              pending={save.isPending}
            />
          ) : parts.length ? (
            <div
              aria-label={t(m.profileContent)}
              className="wiki-profile-article"
              data-editable="false"
              role="article"
            >
              {parts.map((part) =>
                part.kind === "timeline" ? (
                  <ProfileTimeline groups={part.groups} key={part.key} />
                ) : (
                  <ReadOnlyBlockNoteDocument
                    ariaLabel={t(m.profileSection)}
                    key={part.key}
                    markdown={part.markdown}
                    presentation="knowledge"
                    documentTitle={t(m.profileTab)}
                  />
                ),
              )}
            </div>
          ) : building ? (
            <WikiWorkingCenter
              actorId={anotherMe}
              title={t(m.gettingToKnowYou)}
            />
          ) : sourcePicker.pending ? null : sourcePicker.needsFirstSource ? (
            <WikiProfileIntro
              accounts={sourcePicker.sources.length > 0}
              onPick={(pane) => sourcePicker.setView({ kind: "add", pane })}
              tenantId={tenantId}
            />
          ) : (
            <p className="text-sm text-app-muted">{t(m.profileEmpty)}</p>
          )}
        </div>
      </div>
    </div>
  );
}
