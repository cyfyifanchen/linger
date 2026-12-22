import { cn } from "@/lib/cn";
import { PlusSignIcon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useId, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { AppLogo } from "@/features/apps/app-logo";
import {
  activeExternalConnections,
  externalConnectionNeedsAttention,
  accountIdentityText,
} from "@/features/apps/connection-state";
import {
  externalAppsQueryOptions,
  externalConnectionsQueryOptions,
} from "@/features/apps/connected-apps-queries";
import { DisconnectAccountDialog } from "@/features/settings/account-disconnect-dialogs";
import type { SourcePane } from "@/features/settings/account-more-dialog";
import { profileSourcePolicy } from "@/features/settings/profile-source-policy";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubExternalConnection } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { wikiMessages as m } from "./wiki.messages";

// Add source is a large flow; load it only when the Human opens it.
const AccountMoreDialog = lazy(async () => {
  const { AccountMoreDialog } =
    await import("@/features/settings/account-more-dialog");
  return { default: AccountMoreDialog };
});

interface ProfileSource {
  id: string;
  app: string;
  label: string;
  logoUrl?: string;
  provider: string;
  state: "connected" | "connect" | "reconnect";
  connection?: TeamHubExternalConnection;
}

type SourcesView =
  | { kind: "add"; pane?: SourcePane; startWith?: string }
  | { kind: "disconnect"; connection: TeamHubExternalConnection };

export function useProfileSources(client: TeamHubClient) {
  const apps = useQuery(externalAppsQueryOptions(client));
  const connections = useQuery(externalConnectionsQueryOptions(client));
  const [view, setView] = useState<SourcesView | null>(null);
  const t = useT();
  const catalog = apps.data?.apps ?? [];
  const sources: ProfileSource[] = catalog
    .filter(
      (app) =>
        app.capabilities.includes("personal_wiki_import") &&
        profileSourcePolicy(app.key).selection !== "unsupported",
    )
    .flatMap((app): ProfileSource[] => {
      const own = (connections.data?.connections ?? []).filter(
        (connection) => connection.provider === app.key,
      );
      const active = activeExternalConnections(own);
      const reconnect = own.some(externalConnectionNeedsAttention);
      const reconnectSource: ProfileSource = {
        app: app.display_name,
        id: app.key,
        label: t(m.reconnectSource, { app: app.display_name }),
        logoUrl: app.logo_url,
        provider: app.key,
        state: "reconnect",
      };
      if (active.length) {
        // An account that needs reconnecting stays visible beside active ones.
        return [
          ...active.map(
            (connection): ProfileSource => ({
              app: app.display_name,
              connection,
              id: connection.id,
              label: t(m.connectedSource, {
                account:
                  accountIdentityText(app.key, connection.identity_label, t) ??
                  t(m.connectedAccount),
                app: app.display_name,
              }),
              logoUrl: app.logo_url,
              provider: app.key,
              state: "connected",
            }),
          ),
          ...(reconnect ? [reconnectSource] : []),
        ];
      }
      return [
        reconnect
          ? reconnectSource
          : {
              app: app.display_name,
              id: app.key,
              label: t(m.connectSource, { app: app.display_name }),
              logoUrl: app.logo_url,
              provider: app.key,
              state: "connect",
            },
      ];
    })
    .sort(
      (left, right) =>
        Number(left.state !== "connected") -
        Number(right.state !== "connected"),
    );

  const hasExternalAccount = sources.some(
    (source) => source.state !== "connect",
  );

  return {
    sources,
    view,
    setView,
    // Until both load, whether a first source is needed is unknown.
    pending: apps.isPending || connections.isPending,
    // Files and Another AI are always available in the picker even with an empty catalog.
    needsFirstSource:
      apps.isSuccess && connections.isSuccess && !hasExternalAccount,
  };
}

/** Connected profile source accounts come first in the infobox. */
export function WikiProfileSourcesRow({
  client,
  tenantId,
  sourcePicker,
}: {
  client: TeamHubClient;
  tenantId: string;
  sourcePicker: ReturnType<typeof useProfileSources>;
}) {
  const { sources, view, setView } = sourcePicker;
  const hintId = useId();
  const t = useT();
  return (
    <div className="wiki-profile-infobox-row">
      <dt>
        <span className="wiki-profile-sources-label">
          <span aria-describedby={hintId}>{t(m.sources)}</span>
          <span className="wiki-profile-source-tip" id={hintId} role="tooltip">
            {t(m.sourcesHint)}
          </span>
        </span>
      </dt>
      <dd className="wiki-profile-sources">
        <ul aria-label={t(m.profileSources)} className="flex items-center">
          {sources.map((source) => (
            <li className="wiki-profile-source group/source" key={source.id}>
              <button
                aria-label={source.label}
                className="wiki-profile-source-chip"
                onClick={() =>
                  setView(
                    source.connection
                      ? { connection: source.connection, kind: "disconnect" }
                      : { kind: "add", startWith: source.provider },
                  )
                }
                type="button"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "grid size-full place-items-center",
                    source.state !== "connected" &&
                      "opacity-45 grayscale group-hover/source:opacity-70",
                  )}
                  data-testid="source-logo"
                >
                  <AppLogo
                    appKey={source.provider}
                    name={source.app}
                    size="profile"
                    url={source.logoUrl}
                  />
                </span>
              </button>
              <span aria-hidden="true" className="wiki-profile-source-tip">
                {source.label}
              </span>
            </li>
          ))}
          <li className="wiki-profile-source">
            <button
              aria-label={t(m.addSource)}
              className="wiki-profile-source-chip text-muted-foreground"
              onClick={() => setView({ kind: "add" })}
              type="button"
            >
              <Icon icon={PlusSignIcon} size={14} />
            </button>
            <span aria-hidden="true" className="wiki-profile-source-tip">
              {t(m.addSource)}
            </span>
          </li>
        </ul>
      </dd>
      {view?.kind === "add" ? (
        <Suspense fallback={null}>
          <AccountMoreDialog
            client={client}
            onClose={() => setView(null)}
            startPane={view.pane}
            startWith={view.startWith}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
      {view?.kind === "disconnect" ? (
        <DisconnectAccountDialog
          client={client}
          connection={view.connection}
          onClose={() => setView(null)}
        />
      ) : null}
    </div>
  );
}
