import {
  Add01Icon,
  ArrowRight01Icon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { SegmentedTabs } from "@/components/ui/segmented-tabs";
import {
  SettingsCard,
  SettingsPage,
  SettingsPageHeader,
  SettingsPageBody,
  SettingRow,
} from "@/features/settings/settings-ui";
import { Icon } from "@/components/ui/icon";
import { configureLocalComputerPlugin } from "@/features/local-computer/local-plugin-api";
import { Hint } from "@/features/local-computer/computer-hint";
import {
  resolvePluginCapabilities,
  runtimeBlockedByPolicy,
} from "@/features/local-computer/local-plugin";
import { ComputerPluginSetupDialog } from "@/features/local-computer/local-plugin-setup-dialog";
import { computersMessages } from "@/features/local-computer/computers.messages";
import { appSupported } from "@/features/local-computer/computer-readiness";
import {
  desktopComputerApi,
  useDesktopComputer,
} from "@/features/local-computer/desktop-computer";
import {
  localComputersQueryKey,
  localComputersQueryOptions,
} from "@/features/local-computer/local-computer-queries";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalComputerPlugin,
  TeamHubPluginCapability,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { PluginDetails, PluginRow } from "./installed-plugin";
import { pluginsMessages } from "./plugins.messages";

interface DesktopPluginImportResult {
  readonly ok: boolean;
  readonly canceled?: boolean;
  readonly pluginId?: string;
  readonly name?: string;
  readonly message?: string;
}

interface DesktopPluginsApi {
  importZip(computerId: string): Promise<DesktopPluginImportResult>;
}

function desktopPluginsApi(): DesktopPluginsApi | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as { lingerDesktop?: { plugins?: DesktopPluginsApi } })
    .lingerDesktop?.plugins;
}

const LOCAL_POLICY_PLUGIN_ID = "local-policy";

const filters = ["all", "runtime", "connector", "skill"] as const;
type PluginFilter = "all" | TeamHubPluginCapability;

export function PluginsPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams, setSearchParams] = useSearchParams();
  const [filter, setFilter] = useState<PluginFilter>("all");
  const [search, setSearch] = useState("");
  const desktopComputer = useDesktopComputer();
  const thisComputerId = desktopComputer?.status?.computerId;

  const { data: inventory } = useSuspenseQuery({
    ...localComputersQueryOptions(client, tenantId),
    refetchInterval: (query) =>
      query.state.data?.items.some(
        (computer) =>
          computer.status === "online" &&
          computer.local_plugins?.some((plugin) =>
            plugin.connectors?.some(
              (connector) => connector.authorization === "pending",
            ),
          ),
      )
        ? 2500
        : false,
  });
  const computers = inventory.items;
  const requestedComputerId = searchParams.get("computer");
  const selectedComputer =
    (requestedComputerId
      ? computers.find((c) => c.computer_id === requestedComputerId)
      : undefined) ??
    (thisComputerId
      ? computers.find((c) => c.computer_id === thisComputerId)
      : undefined) ??
    computers.find((c) => c.status === "online") ??
    computers[0];

  const [configurePluginId, setConfigurePluginId] = useState<string | null>(
    null,
  );
  const [bannerError, setBannerError] = useState<string | null>(null);

  const invalidateInventory = async () => {
    await queryClient.invalidateQueries({
      queryKey: localComputersQueryKey(tenantId),
    });
  };

  const importMutation = useMutation({
    mutationFn: async () => {
      if (!selectedComputer) {
        throw new Error(t(pluginsMessages.noComputersDescription));
      }
      const api = desktopPluginsApi();
      const canImportLocally =
        Boolean(api) &&
        !!thisComputerId &&
        selectedComputer.computer_id === thisComputerId;
      if (!api || !canImportLocally) {
        throw new Error(
          t(pluginsMessages.desktopOnlyHint, {
            computer: selectedComputer.display_name,
          }),
        );
      }
      const imported = await api.importZip(selectedComputer.computer_id);
      if (!imported.ok) {
        if (imported.canceled) return null;
        throw new Error(
          imported.message || t(pluginsMessages.importFailedFallback),
        );
      }
      const current = await desktopComputerApi()?.getStatus();
      if (current?.computerId !== selectedComputer.computer_id)
        throw new Error(
          t(pluginsMessages.desktopOnlyHint, {
            computer: selectedComputer.display_name,
          }),
        );
      if (imported.pluginId) {
        await configureLocalComputerPlugin(
          client,
          tenantId,
          selectedComputer.computer_id,
          imported.pluginId,
          {},
        );
      }
      await invalidateInventory();
      setSearch("");
      setFilter("all");
      return imported;
    },
    onMutate: () => {
      setBannerError(null);
    },
    onError: (error) => {
      setBannerError(
        error instanceof Error
          ? error.message
          : t(pluginsMessages.importFailedFallback),
      );
    },
  });

  const toggleMutation = useMutation({
    mutationFn: async ({
      plugin,
      action,
    }: {
      plugin: TeamHubLocalComputerPlugin;
      action:
        | { enabled: boolean }
        | { authorize_connector: string }
        | { disconnect_connector: string };
    }) => {
      if (!selectedComputer) return;
      const configure = (update: typeof action) =>
        configureLocalComputerPlugin(
          client,
          tenantId,
          selectedComputer.computer_id,
          plugin.id,
          { ...update, fingerprint: plugin.fingerprint },
        );
      const result = await configure(action);
      // Only a local stdio connector can continue from enable into sign-in.
      if (
        "enabled" in action &&
        action.enabled &&
        result.plugin.enabled &&
        plugin.fingerprint &&
        result.plugin.fingerprint === plugin.fingerprint
      ) {
        const needed = result.plugin.connectors?.filter(
          (c) => c.transport === "stdio" && c.authorization === "required",
        );
        if (needed?.length === 1)
          await configure({ authorize_connector: needed[0]!.id });
      }
    },
    onSettled: invalidateInventory,
    onMutate: () => setBannerError(null),
    onError: (error) => {
      setBannerError(
        error instanceof Error
          ? error.message
          : t(pluginsMessages.importFailedFallback),
      );
    },
  });

  const uninstallMutation = useMutation({
    mutationFn: async ({
      id: pluginId,
      fingerprint,
    }: TeamHubLocalComputerPlugin) => {
      if (!selectedComputer) return;
      await configureLocalComputerPlugin(
        client,
        tenantId,
        selectedComputer.computer_id,
        pluginId,
        {
          uninstall: true,
          fingerprint,
        },
      );
      await invalidateInventory();
    },
    onMutate: () => setBannerError(null),
    onError: (error) => {
      setBannerError(
        error instanceof Error
          ? error.message
          : t(pluginsMessages.importFailedFallback),
      );
    },
  });

  const policyMutation = useMutation({
    mutationFn: async (allowUnverified: boolean) => {
      if (!selectedComputer) return;
      await configureLocalComputerPlugin(
        client,
        tenantId,
        selectedComputer.computer_id,
        LOCAL_POLICY_PLUGIN_ID,
        { allow_unverified: allowUnverified },
      );
      await invalidateInventory();
    },
    onMutate: () => setBannerError(null),
    onError: (error) => {
      setBannerError(
        error instanceof Error
          ? error.message
          : t(pluginsMessages.importFailedFallback),
      );
    },
  });

  if (!selectedComputer) {
    return (
      <SettingsPage title={t(pluginsMessages.title)}>
        <SettingsCard className="p-5 space-y-3">
          <div className="text-sm font-medium text-foreground">
            {t(pluginsMessages.noComputersTitle)}
          </div>
          <p className="text-xs text-muted-foreground">
            {t(pluginsMessages.noComputersDescription)}
          </p>
          <div>
            <Link
              className="inline-flex h-8 items-center rounded-md border border-border px-3 text-xs font-medium text-foreground hover:bg-accent"
              to={`/t/${tenantId}/settings/computers`}
            >
              {t(pluginsMessages.openComputers)}
            </Link>
          </div>
        </SettingsCard>
      </SettingsPage>
    );
  }

  const supported = appSupported(selectedComputer, "acp");
  const online = selectedComputer.status === "online" && supported;
  const local =
    !!desktopPluginsApi() &&
    !!thisComputerId &&
    selectedComputer.computer_id === thisComputerId;
  const plugins = selectedComputer.local_plugins ?? [];
  const allowUnverified = Boolean(selectedComputer.allow_unverified_plugins);
  const configureTarget: TeamHubLocalComputerPlugin | null = configurePluginId
    ? (plugins.find((item) => item.id === configurePluginId) ?? null)
    : null;

  const selectedId = searchParams.get("plugin");
  const detail =
    requestedComputerId === selectedComputer.computer_id
      ? plugins.find((item) => item.id === selectedId)
      : undefined;
  const busy =
    toggleMutation.isPending ||
    uninstallMutation.isPending ||
    policyMutation.isPending;
  const listParams = new URLSearchParams(searchParams);
  listParams.delete("plugin");
  const notices = (
    <>
      {!supported ? (
        <p role="status">{t(pluginsMessages.upgrade)}</p>
      ) : !online ? (
        <div
          className="rounded-lg border border-border bg-muted/40 px-3.5 py-2.5 text-xs text-muted-foreground"
          role="status"
        >
          {t(pluginsMessages.offlineHint, {
            computer: selectedComputer.display_name,
          })}
        </div>
      ) : null}

      {bannerError ? (
        <div
          className="rounded-lg border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-xs text-app-danger"
          role="alert"
        >
          {bannerError}
        </div>
      ) : null}
    </>
  );
  const setupDialog = configureTarget ? (
    <ComputerPluginSetupDialog
      tenantId={tenantId}
      computer={selectedComputer}
      plugin={configureTarget}
      onClose={() => setConfigurePluginId(null)}
    />
  ) : null;

  if (detail) {
    return (
      <SettingsPage>
        <nav className="flex items-center gap-3 text-sm">
          <Link
            className="shrink-0 text-muted-foreground hover:text-foreground"
            replace
            to={{ search: listParams.toString() }}
          >
            {t(pluginsMessages.title)}
          </Link>
          <Icon
            icon={ArrowRight01Icon}
            size={14}
            className="shrink-0 text-muted-foreground"
          />
          <span aria-current="page" className="truncate">
            {detail.name}
          </span>
        </nav>
        <SettingsPageBody>
          {notices}
          <PluginDetails
            key={[
              selectedComputer.computer_id,
              detail.id,
              detail.fingerprint,
            ].join(":")}
            plugin={detail}
            disabled={!online || busy}
            onAuthorize={(id) =>
              toggleMutation.mutate({
                plugin: detail,
                action: { authorize_connector: id },
              })
            }
            onDisconnect={(id) =>
              toggleMutation.mutate({
                plugin: detail,
                action: { disconnect_connector: id },
              })
            }
            onConfigure={() => setConfigurePluginId(detail.id)}
            onUninstall={() =>
              uninstallMutation.mutate(detail, {
                onSuccess: () => setSearchParams(listParams, { replace: true }),
              })
            }
          />
        </SettingsPageBody>
        {setupDialog}
      </SettingsPage>
    );
  }

  const query = search.trim().toLowerCase();
  const matches = plugins.filter(
    (plugin) =>
      (filter === "all" ||
        resolvePluginCapabilities(plugin).includes(filter)) &&
      (!query ||
        [
          plugin.name,
          plugin.id,
          plugin.description,
          ...(plugin.connectors?.map((c) => c.name) ?? []),
          ...(plugin.skills?.map((skill) => skill.name) ?? []),
        ].some((text) => text?.toLowerCase().includes(query))),
  );

  return (
    <SettingsPage>
      <SettingsPageHeader
        title={t(pluginsMessages.title)}
        actions={
          <>
            {computers.length > 1 ? (
              <select
                aria-label={t(pluginsMessages.computerLabel)}
                className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onChange={(event) => {
                  setConfigurePluginId(null);
                  const nextId = event.target.value;
                  setSearchParams(
                    (prev) => {
                      const next = new URLSearchParams(prev);
                      next.set("computer", nextId);
                      next.delete("plugin");
                      return next;
                    },
                    { replace: true },
                  );
                }}
                value={selectedComputer.computer_id}
              >
                {computers.map((computer) => (
                  <option
                    key={computer.computer_id}
                    value={computer.computer_id}
                  >
                    {computer.display_name}
                  </option>
                ))}
              </select>
            ) : null}
            <Hint
              align="end"
              placement="bottom"
              focusable
              text={
                online && !local
                  ? t(pluginsMessages.desktopOnlyHint, {
                      computer: selectedComputer.display_name,
                    })
                  : undefined
              }
            >
              <Button
                disabled={!online || !local}
                loading={importMutation.isPending}
                onClick={() => importMutation.mutate()}
                tone="primary"
              >
                <Icon icon={Add01Icon} size={14} />
                {t(
                  importMutation.isPending
                    ? pluginsMessages.importingPlugin
                    : pluginsMessages.importPlugin,
                )}
              </Button>
            </Hint>
          </>
        }
      />
      <p className="mt-1 text-sm text-muted-foreground">
        {t(pluginsMessages.subtitle)}
      </p>
      <SettingsPageBody
        tabs={
          plugins.length ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <SegmentedTabs<PluginFilter>
                className="flex-wrap"
                items={filters.map((id) => ({
                  id,
                  label: (
                    <>
                      {t(pluginsMessages[id])}
                      <span className="text-muted-foreground tabular-nums">
                        {id === "all"
                          ? plugins.length
                          : plugins.filter((item) =>
                              resolvePluginCapabilities(item).includes(id),
                            ).length}
                      </span>
                    </>
                  ),
                }))}
                label={t(pluginsMessages.category)}
                onChange={setFilter}
                value={filter}
              />
              <label className="relative w-full sm:w-52">
                <Icon
                  icon={Search01Icon}
                  className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
                  size={14}
                />
                <input
                  className="h-8 w-full rounded-lg border border-border bg-background pr-3 pl-9 text-sm placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  type="search"
                  aria-label={t(pluginsMessages.search)}
                  placeholder={t(pluginsMessages.search)}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </label>
            </div>
          ) : null
        }
      >
        {notices}
        {plugins.length === 0 ? (
          <SettingsCard className="space-y-1 px-4 py-5">
            <div className="text-sm font-medium text-foreground">
              {t(pluginsMessages.emptyTitle)}
            </div>
            <p className="text-xs text-muted-foreground">
              {t(pluginsMessages.emptyDescription)}
            </p>
          </SettingsCard>
        ) : !matches.length ? (
          <p
            role="status"
            className="py-8 text-center text-sm text-muted-foreground"
          >
            {t(pluginsMessages.noResults)}
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {matches.map((plugin) => {
              const params = new URLSearchParams(listParams);
              params.set("computer", selectedComputer.computer_id);
              params.set("plugin", plugin.id);
              return (
                <PluginRow
                  key={plugin.id}
                  plugin={plugin}
                  search={params.toString()}
                  disabled={!online || busy}
                  onConfigure={() => setConfigurePluginId(plugin.id)}
                  onAuthorize={(id) =>
                    toggleMutation.mutate({
                      plugin,
                      action: { authorize_connector: id },
                    })
                  }
                  onToggle={(enabled) => {
                    if (
                      enabled &&
                      runtimeBlockedByPolicy(selectedComputer, plugin)
                    ) {
                      setBannerError(t(computersMessages.acpExecutionBlocked));
                      return;
                    }
                    toggleMutation.mutate({ plugin, action: { enabled } });
                  }}
                />
              );
            })}
          </ul>
        )}
        <SettingsCard>
          <SettingRow
            label={t(pluginsMessages.allowUnverifiedTitle)}
            description={t(pluginsMessages.allowUnverifiedDescription)}
          >
            <input
              aria-label={t(pluginsMessages.allowUnverifiedTitle)}
              checked={allowUnverified}
              className="agent-connector-switch mt-0.5 shrink-0"
              disabled={!online || busy}
              onChange={(event) => policyMutation.mutate(event.target.checked)}
              role="switch"
              type="checkbox"
            />
          </SettingRow>
        </SettingsCard>
      </SettingsPageBody>
      {setupDialog}
    </SettingsPage>
  );
}
