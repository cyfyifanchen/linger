import { useQuery } from "@tanstack/react-query";
import { DesktopBarTitle } from "@/app/desktop-frame";
import { type MouseEvent, type ReactNode, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { ActionMenu } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { PluginLogo } from "@/features/local-computer/local-plugin-brand";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { teamHubIdentityQueryOptions } from "@/features/rooms/room-queries";
import { cn } from "@/lib/cn";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubPluginConnector,
  TeamHubExternalApp,
  TeamHubExternalAppKey,
  TeamHubExternalConnection,
  TeamHubLocalComputer,
  TeamHubLocalComputerPlugin,
} from "@/features/teamhub/teamhub-types";
import {
  connectedWebSearchBackends,
  shownWebSearchBackends,
  webSearchBackendsQueryOptions,
} from "@/features/web-search/web-search-backends";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { AppLogo } from "./app-logo";
import {
  ANOTHER_ME_ONLY_APPS,
  appSummary,
  groupCatalogApps,
  WEB_SEARCH_FILTER,
} from "./app-groups";
import {
  AppManageDialog,
  DisconnectConnectionDialog,
} from "./app-manage-dialog";
import {
  activeExternalConnections,
  externalConnectionNeedsAttention,
  openPendingExternalConnection,
  externalConnectionUnconfirmed,
} from "./connection-state";
import {
  externalAppsQueryOptions,
  externalConnectionsQueryOptions,
} from "./connected-apps-queries";
import { ConnectAppStatus, useConnectAppFlow } from "./connect-app-flow";
import { connectorMessages as m } from "./connectors.messages";
import { WebSearchSection } from "./web-search-connectors";

const APP_GRID_CLASS = "grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3";

function stopCardClick(event: MouseEvent) {
  event.stopPropagation();
}

export function ConnectedAppsPage() {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const { tenantId } = useParams<{ tenantId?: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedApp = searchParams.get("app");
  const requestedCategory = searchParams.get("category");
  const apps = useQuery(externalAppsQueryOptions(client));
  const connections = useQuery(externalConnectionsQueryOptions(client));
  const webSearch = useQuery(webSearchBackendsQueryOptions(client));
  const filter = requestedCategory ?? "all";
  const identity = useQuery({
    ...teamHubIdentityQueryOptions(client),
    enabled: !tenantId,
  });
  const activeTenantId = tenantId ?? identity.data?.actors[0]?.tenant_id;
  const localComputers = useQuery({
    ...localComputersQueryOptions(client, activeTenantId ?? ""),
    enabled: Boolean(activeTenantId),
  });
  const [connectedOnly, setConnectedOnly] = useState(false);

  function selectFilter(nextFilter: string) {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (nextFilter === "all") {
          next.delete("category");
        } else {
          next.set("category", nextFilter);
        }
        return next;
      },
      { replace: true },
    );
  }
  // TeamHub lists only Connections that are not revoked.
  const visibleConnections = connections.data?.connections ?? [];
  const allApps = apps.data?.apps ?? [];
  const groups = groupCatalogApps(allApps);
  const catalogApps = groups.flatMap((entry) => entry.apps);
  // Apps outside the groups are not offered, but an account already connected
  // to one stays reachable here so it can be managed or disconnected, unless
  // it is shared only with AnotherMe.
  const connectedApps = [
    ...catalogApps,
    ...allApps.filter((app) => !catalogApps.includes(app)),
  ].filter(
    (app) =>
      !ANOTHER_ME_ONLY_APPS.has(app.key) &&
      activeExternalConnections(
        visibleConnections.filter(
          (connection) => connection.provider === app.key,
        ),
      ).length > 0,
  );
  // One filter row: "all" shows every section, a group id shows that group's
  // apps, and Web search shows the search backends.
  const filters = [
    { id: "all", label: t(m.filterAll) },
    ...groups.map(({ group }) => ({ id: group.id, label: t(group.title) })),
    { id: WEB_SEARCH_FILTER.id, label: t(WEB_SEARCH_FILTER.label) },
  ];
  const effectiveFilter = filters.some((item) => item.id === filter)
    ? filter
    : "all";
  const searchFilter = effectiveFilter === WEB_SEARCH_FILTER.id;
  const selectedGroupApps = groups.find(
    (entry) => entry.group.id === effectiveFilter,
  )?.apps;
  // Connected only narrows whichever view is open; with All it is one grid.
  const connectedAppSet = new Set(connectedApps);
  const filteredApps = selectedGroupApps
    ? connectedOnly
      ? selectedGroupApps.filter((app) => connectedAppSet.has(app))
      : selectedGroupApps
    : connectedOnly
      ? connectedApps
      : undefined;
  const allSearchBackends = webSearch.data?.backends ?? [];
  const searchBackends = connectedOnly
    ? connectedWebSearchBackends(allSearchBackends)
    : shownWebSearchBackends(allSearchBackends);
  const showSearch =
    searchFilter ||
    (effectiveFilter === "all" &&
      (!connectedOnly ||
        searchBackends.length > 0 ||
        webSearch.isPending ||
        Boolean(webSearch.error)));
  const allPluginConnectors = (localComputers.data?.items ?? []).flatMap(
    (computer) =>
      (computer.local_plugins ?? [])
        .filter((plugin) => plugin.enabled)
        .flatMap((plugin) =>
          (plugin.connectors ?? []).map((connector) => ({
            computer,
            connector,
            plugin,
          })),
        ),
  );
  const visiblePluginConnectors = connectedOnly
    ? allPluginConnectors.filter(
        ({ computer, connector }) =>
          computer.status === "online" && connector.status === "ready",
      )
    : allPluginConnectors;
  const showPluginConnectors =
    effectiveFilter === "all" &&
    Boolean(activeTenantId) &&
    visiblePluginConnectors.length > 0;
  const showApps =
    !searchFilter &&
    (selectedGroupApps !== undefined ||
      !filteredApps ||
      filteredApps.length > 0 ||
      !showSearch);

  function renderApp(app: TeamHubExternalApp) {
    return (
      <CatalogAppCard
        app={app}
        connections={visibleConnections.filter(
          (connection) => connection.provider === app.key,
        )}
        key={app.key}
        selected={requestedApp === app.key}
        onOpen={() => openApp(app.key)}
      />
    );
  }

  // Groups decide only what the grid offers; the dialog opens for any app
  // TeamHub lists, so links like Agent Info's `?app=googledrive` still work.
  const selectedApp = apps.data?.apps.find((app) => app.key === requestedApp);

  function openApp(appKey: TeamHubExternalAppKey) {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set("app", appKey);
        return next;
      },
      { replace: true },
    );
  }

  function closeApp() {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("app");
        return next;
      },
      { replace: true },
    );
  }

  return (
    <main className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto bg-background [scrollbar-gutter:stable]">
      <div className="workspace-file-browser">
        <DesktopBarTitle>
          <h1 className="mb-5 text-2xl text-foreground">{t(m.title)}</h1>
        </DesktopBarTitle>
        {apps.isPending || connections.isPending ? (
          <PageMessage busy>{t(m.loadingConnectors)}</PageMessage>
        ) : apps.error || connections.error ? (
          <div className="py-10 text-center" role="alert">
            <p className="text-sm text-app-danger">
              {apps.error?.message ??
                connections.error?.message ??
                t(m.connectorsUnavailable)}
            </p>
            <Button
              className="mt-3"
              onClick={() =>
                void Promise.all([apps.refetch(), connections.refetch()])
              }
              size="compact"
            >
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : (
          <>
            <div className="mb-5 flex items-start gap-3">
              <div
                aria-label={t(m.connectorCategories)}
                className="flex min-w-0 flex-1 flex-wrap items-center gap-2"
                role="group"
              >
                {filters.map((item) => (
                  <button
                    aria-pressed={item.id === effectiveFilter}
                    className="select-pill shrink-0"
                    key={item.id}
                    onClick={() => selectFilter(item.id)}
                    type="button"
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <label
                className={cn(
                  "inline-flex h-7 shrink-0 cursor-pointer select-none items-center gap-2 text-sm transition-colors duration-150 motion-reduce:transition-none",
                  connectedOnly
                    ? "text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span>{t(m.connectedOnly)}</span>
                <input
                  checked={connectedOnly}
                  className="agent-connector-switch"
                  onChange={(event) => setConnectedOnly(event.target.checked)}
                  role="switch"
                  type="checkbox"
                />
              </label>
            </div>
            {!showApps ? null : filteredApps ? (
              filteredApps.length ? (
                <section
                  aria-label={t(m.applicationConnections)}
                  className={APP_GRID_CLASS}
                >
                  {filteredApps.map(renderApp)}
                </section>
              ) : !showPluginConnectors ? (
                <PageMessage>{t(m.noConnectedApps)}</PageMessage>
              ) : null
            ) : (
              <div aria-label={t(m.applicationConnections)} role="region">
                {groups.map(({ group, apps: groupApps }) => (
                  <section
                    aria-labelledby={`connector-group-${group.id}`}
                    className="mb-7 last:mb-0"
                    key={group.id}
                  >
                    <h2
                      className="mb-2.5 text-[14px] font-medium text-muted-foreground"
                      id={`connector-group-${group.id}`}
                    >
                      {t(group.title)}
                    </h2>
                    <div className={APP_GRID_CLASS}>
                      {groupApps.map(renderApp)}
                    </div>
                  </section>
                ))}
              </div>
            )}
            {showPluginConnectors && activeTenantId ? (
              <section
                aria-labelledby="connector-group-plugin-connectors"
                className={showApps ? "mt-7" : undefined}
              >
                <h2
                  className="mb-2.5 text-[14px] font-medium text-muted-foreground"
                  id="connector-group-plugin-connectors"
                >
                  {t(m.pluginConnectorsSection)}
                </h2>
                <div className={APP_GRID_CLASS}>
                  {visiblePluginConnectors.map(
                    ({ computer, connector, plugin }) => (
                      <PluginConnectorCard
                        computer={computer}
                        connector={connector}
                        plugin={plugin}
                        key={`${computer.computer_id}:${plugin.id}:${connector.id}`}
                        tenantId={activeTenantId}
                      />
                    ),
                  )}
                </div>
              </section>
            ) : null}
            {showSearch ? (
              <WebSearchSection
                backends={searchBackends}
                className={
                  showApps || showPluginConnectors ? "mt-7" : undefined
                }
                heading={!searchFilter}
                list={webSearch}
              />
            ) : null}
          </>
        )}
      </div>

      {selectedApp ? (
        <AppManageDialog
          app={selectedApp}
          connections={visibleConnections.filter(
            (connection) => connection.provider === selectedApp.key,
          )}
          onClose={closeApp}
        />
      ) : null}
    </main>
  );
}

function CatalogAppCard({
  app,
  connections,
  selected,
  onOpen,
}: {
  app: TeamHubExternalApp;
  connections: TeamHubExternalConnection[];
  selected: boolean;
  onOpen: () => void;
}) {
  const t = useT();
  const [disconnecting, setDisconnecting] =
    useState<TeamHubExternalConnection | null>(null);
  const connectFlow = useConnectAppFlow();
  const createConnection = connectFlow.connection;
  const active = activeExternalConnections(connections);
  const pending = openPendingExternalConnection(connections, app.key);
  const canConnect = app.availability === "available";
  const canStart = connectFlow.canStart(app);
  const needsReconnecting = connections.filter(
    externalConnectionNeedsAttention,
  ).length;
  const connectedLabel = !active.length
    ? null
    : active.length === 1
      ? needsReconnecting
        ? t(m.connectedNeedsReconnecting, { count: needsReconnecting })
        : t(m.connected)
      : needsReconnecting
        ? t(m.accountsNeedReconnecting, {
            accounts: active.length,
            count: needsReconnecting,
          })
        : t(m.accountCount, { count: active.length });
  const authorizing =
    createConnection.isPending || Boolean(createConnection.blockedConnectUrl);
  const unconfirmed = connections.some(externalConnectionUnconfirmed);
  const unavailable =
    connectFlow.configured && app.availability === "unavailable";
  const showNeedsReconnecting =
    !connectedLabel && !unavailable && !authorizing && needsReconnecting > 0;
  const summary = unavailable
    ? t(m.unavailable)
    : authorizing
      ? t(m.authorizing)
      : needsReconnecting > 0
        ? needsReconnecting === 1
          ? t(m.needsReconnecting)
          : t(m.needReconnectingCount, { count: needsReconnecting })
        : unconfirmed
          ? t(m.couldNotConfirm)
          : appSummary(app, t);

  return (
    <article
      aria-current={selected ? "true" : undefined}
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl px-4 py-3 transition-colors duration-150 motion-reduce:transition-none",
        selected ? "bg-muted" : "hover:bg-accent",
      )}
    >
      <button
        aria-label={app.display_name}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onOpen}
        type="button"
      >
        <span className="flex size-10 shrink-0 items-center justify-center text-foreground">
          <AppLogo name={app.display_name} url={app.logo_url} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">
            {app.display_name}
          </span>
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            {connectedLabel ? (
              <span
                aria-hidden
                className="size-1.5 shrink-0 rounded-full bg-[var(--app-status-success-text)]"
              />
            ) : showNeedsReconnecting ? (
              <span
                aria-hidden
                className="size-1.5 shrink-0 rounded-full bg-[var(--app-status-warning-text)]"
              />
            ) : null}
            <span
              className={cn(
                "truncate",
                !connectedLabel &&
                  !unavailable &&
                  authorizing &&
                  "town-shimmer-text",
              )}
              title={connectedLabel ?? summary}
            >
              {connectedLabel ?? summary}
            </span>
          </span>
        </span>
      </button>
      {active.length === 0 && needsReconnecting > 0 ? (
        <Button
          aria-label={t(m.manageApp, { app: app.display_name })}
          className="px-2.5"
          onClick={(event) => {
            stopCardClick(event);
            onOpen();
          }}
          size="compact"
          tone="secondary"
        >
          {t(m.manage)}
        </Button>
      ) : canStart && active.length === 0 ? (
        <Button
          aria-label={t(m.connectApp, { app: app.display_name })}
          className="px-2.5"
          disabled={createConnection.isPending}
          onClick={(event) => {
            stopCardClick(event);
            connectFlow.start(app, pending);
          }}
          size="compact"
          tone="secondary"
        >
          {t(m.connect)}
        </Button>
      ) : null}
      {canConnect && active.length === 1 ? (
        // Disconnecting is destructive, so it sits in a menu, not beside Connect.
        <ActionMenu
          items={[
            { label: t(m.manage), onSelect: onOpen },
            {
              danger: true,
              label: t(m.disconnect),
              onSelect: () => setDisconnecting(active[0] ?? null),
            },
          ]}
          label={t(m.actionsFor, { app: app.display_name })}
        />
      ) : null}
      <ConnectAppStatus className="basis-full" flow={connectFlow} />
      {disconnecting ? (
        <DisconnectConnectionDialog
          connection={disconnecting}
          onClose={() => setDisconnecting(null)}
        />
      ) : null}
    </article>
  );
}

function PluginConnectorCard({
  computer,
  connector,
  plugin,
  tenantId,
}: {
  computer: TeamHubLocalComputer;
  connector: TeamHubPluginConnector;
  plugin: TeamHubLocalComputerPlugin;
  tenantId: string;
}) {
  const t = useT();
  const ready = computer.status === "online" && connector.status === "ready";
  const authRequired = connector.status === "authentication_required";
  const statusLabel = ready
    ? connector.tool_names.length > 0
      ? t(m.pluginConnectorReadyWithTools, {
          computer: computer.display_name,
          count: connector.tool_names.length,
        })
      : t(m.pluginConnectorReady, { computer: computer.display_name })
    : authRequired
      ? t(m.pluginConnectorAuthRequired, { computer: computer.display_name })
      : t(m.pluginConnectorNeedsAttention, {
          computer: computer.display_name,
        });
  const manageUrl = `/t/${tenantId}/settings/plugins?computer=${encodeURIComponent(
    computer.computer_id,
  )}`;

  return (
    <article className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl px-4 py-3 transition-colors duration-150 hover:bg-accent motion-reduce:transition-none">
      <Link
        aria-label={connector.name}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        to={manageUrl}
      >
        <span className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/30 text-foreground">
          <PluginLogo active={ready} iconSvg={plugin.icon_svg} size={22} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">
            {connector.name}
          </span>
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <span
              aria-hidden
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                ready
                  ? "bg-[var(--app-status-success-text)]"
                  : "bg-[var(--app-status-warning-text)]",
              )}
            />
            <span className="truncate" title={statusLabel}>
              {statusLabel}
            </span>
          </span>
        </span>
      </Link>
      <Link
        aria-label={t(m.manageApp, { app: connector.name })}
        className="inline-flex h-7 items-center rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        to={manageUrl}
      >
        {t(m.manage)}
      </Link>
    </article>
  );
}

function PageMessage({
  busy,
  children,
}: {
  busy?: boolean;
  children: ReactNode;
}) {
  return (
    <p
      aria-busy={busy}
      className="flex items-center justify-center gap-2 py-12 text-center text-sm text-muted-foreground"
      role="status"
    >
      {busy ? <Spinner size={16} /> : null}
      {children}
    </p>
  );
}
