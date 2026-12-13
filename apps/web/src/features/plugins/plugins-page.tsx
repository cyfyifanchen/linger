import {
  Add01Icon,
  Delete02Icon,
  Settings01Icon,
} from "@hugeicons/core-free-icons";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { configureLocalComputerPlugin } from "@/features/local-computer/local-plugin-api";
import {
  PluginLogo,
  hasAcpRuntimeCapability,
  resolvePluginCapabilities,
  stripPluginPrefixFromModelLabel,
} from "@/features/local-computer/local-plugin-brand";
import { PluginSetupDialog } from "@/features/local-computer/local-plugin-setup-dialog";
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
import type { TeamHubLocalComputerPlugin } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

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

export function PluginsPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams, setSearchParams] = useSearchParams();
  const desktopComputer = useDesktopComputer();
  const thisComputerId = desktopComputer?.status?.computerId;

  const { data: inventory } = useSuspenseQuery(
    localComputersQueryOptions(client, tenantId),
  );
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
      pluginId,
      enabled,
    }: {
      pluginId: string;
      enabled: boolean;
    }) => {
      if (!selectedComputer) return;
      await configureLocalComputerPlugin(
        client,
        tenantId,
        selectedComputer.computer_id,
        pluginId,
        {
          enabled,
          fingerprint: plugins.find((p) => p.id === pluginId)?.fingerprint,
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

  const uninstallMutation = useMutation({
    mutationFn: async (pluginId: string) => {
      if (!selectedComputer) return;
      await configureLocalComputerPlugin(
        client,
        tenantId,
        selectedComputer.computer_id,
        pluginId,
        {
          uninstall: true,
          fingerprint: plugins.find((p) => p.id === pluginId)?.fingerprint,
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
      <div className="mx-auto flex w-full max-w-(--app-settings-width) flex-col gap-6">
        <div className="flex items-center justify-between gap-4">
          <h2 className="text-xl font-semibold tracking-tight text-foreground">
            {t(pluginsMessages.title)}
          </h2>
        </div>
        <div className="rounded-xl border border-border bg-card p-5 space-y-3">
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
        </div>
      </div>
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

  return (
    <div className="mx-auto flex w-full max-w-(--app-settings-width) flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h2 className="text-xl font-semibold tracking-tight text-foreground">
            {t(pluginsMessages.title)}
          </h2>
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
                    return next;
                  },
                  { replace: true },
                );
              }}
              value={selectedComputer.computer_id}
            >
              {computers.map((computer) => (
                <option key={computer.computer_id} value={computer.computer_id}>
                  {computer.display_name}
                </option>
              ))}
            </select>
          ) : null}
        </div>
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
      </div>

      <p className="text-sm text-muted-foreground">
        {t(pluginsMessages.sharedAccess)}
      </p>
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
      ) : !local ? (
        <p role="status">
          {t(pluginsMessages.desktopOnlyHint, {
            computer: selectedComputer.display_name,
          })}
        </p>
      ) : null}

      {bannerError ? (
        <div
          className="rounded-lg border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-xs text-app-danger"
          role="alert"
        >
          {bannerError}
        </div>
      ) : null}

      <section className="space-y-2.5">
        <h3 className="text-xs font-medium text-muted-foreground">
          {t(pluginsMessages.installedSection)}
        </h3>
        {plugins.length === 0 ? (
          <div className="rounded-xl border border-border bg-card px-4 py-5 space-y-1">
            <div className="text-sm font-medium text-foreground">
              {t(pluginsMessages.emptyTitle)}
            </div>
            <p className="text-xs text-muted-foreground">
              {t(pluginsMessages.emptyDescription)}
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {plugins.map((plugin) => (
              <InstalledPluginCard
                busy={toggleMutation.isPending || uninstallMutation.isPending}
                plugin={plugin}
                key={plugin.id}
                onConfigure={() => setConfigurePluginId(plugin.id)}
                onToggle={(enabled) =>
                  toggleMutation.mutate({ enabled, pluginId: plugin.id })
                }
                onUninstall={() => uninstallMutation.mutate(plugin.id)}
                online={online}
              />
            ))}
          </div>
        )}
      </section>

      <section className="space-y-2.5">
        <h3 className="text-xs font-medium text-muted-foreground">
          {t(pluginsMessages.localExecutionSection)}
        </h3>
        <div className="flex items-start justify-between gap-4 rounded-xl border border-border bg-card px-4 py-3.5">
          <div className="min-w-0 space-y-1">
            <div className="text-sm font-semibold text-foreground">
              {t(pluginsMessages.allowUnverifiedTitle)}
            </div>
            <p className="text-xs text-muted-foreground">
              {t(pluginsMessages.allowUnverifiedDescription)}
            </p>
            {allowUnverified ? (
              <p className="pt-1 text-xs text-muted-foreground">
                {t(pluginsMessages.allowUnverifiedActiveNote)}
              </p>
            ) : null}
          </div>
          <input
            aria-label={t(pluginsMessages.allowUnverifiedTitle)}
            checked={allowUnverified}
            className="agent-connector-switch mt-0.5 shrink-0"
            disabled={!online || policyMutation.isPending}
            onChange={(event) => policyMutation.mutate(event.target.checked)}
            role="switch"
            type="checkbox"
          />
        </div>
      </section>

      {configureTarget ? (
        <PluginSetupDialog
          computer={selectedComputer}
          plugin={configureTarget}
          onClose={() => setConfigurePluginId(null)}
          key={
            selectedComputer.computer_id +
            configureTarget.id +
            configureTarget.fingerprint
          }
          onSave={async (body) => {
            const view = await configureLocalComputerPlugin(
              client,
              tenantId,
              selectedComputer.computer_id,
              configureTarget.id,
              body,
            );
            await invalidateInventory();
            return view;
          }}
        />
      ) : null}
    </div>
  );
}

function InstalledPluginCard({
  busy,
  plugin,
  onConfigure,
  onToggle,
  onUninstall,
  online,
}: {
  busy: boolean;
  plugin: TeamHubLocalComputerPlugin;
  onConfigure: () => void;
  onToggle: (enabled: boolean) => void;
  onUninstall: () => void;
  online: boolean;
}) {
  const t = useT();
  const capabilities = resolvePluginCapabilities(plugin);
  const modelLabels = plugin.models
    .map((model) => stripPluginPrefixFromModelLabel(model.label, plugin.name))
    .join(", ");
  const connectorLabels = (plugin.connectors ?? [])
    .map((connector) =>
      connector.status !== "ready"
        ? t(pluginsMessages.connectorIssue, {
            name: connector.name,
            status:
              connector.status === "authentication_required"
                ? t(pluginsMessages.statusApiKeyRequired)
                : connector.status === "not_installed"
                  ? t(pluginsMessages.statusNotInstalled)
                  : t(pluginsMessages.statusNeedsAttention),
          })
        : connector.tool_names.length > 0
          ? t(pluginsMessages.connectorWithTools, {
              count: connector.tool_names.length,
              name: connector.name,
            })
          : connector.name,
    )
    .join(", ");
  const skillLabels = (plugin.skills ?? [])
    .map((skill) => `/${skill.name}`)
    .join(", ");
  const canConfigure =
    plugin.allowed_env.length > 0 ||
    Boolean(plugin.docs_url) ||
    Boolean(plugin.install_hint) ||
    hasAcpRuntimeCapability(plugin);

  const statusPill = !plugin.enabled ? (
    <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
      <span
        aria-hidden
        className="size-1.5 rounded-full bg-muted-foreground/60"
      />
      {t(pluginsMessages.statusDisabled)}
    </span>
  ) : plugin.connectors?.some((connector) => connector.status !== "ready") ? (
    <span className="text-xs font-medium text-muted-foreground">
      {t(pluginsMessages.statusNeedsAttention)}
    </span>
  ) : plugin.status === "ready" ? (
    <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-600 dark:text-emerald-400">
      <span aria-hidden className="size-1.5 rounded-full bg-emerald-500" />
      {t(pluginsMessages.statusEnabled)}
    </span>
  ) : plugin.status === "authentication_required" ? (
    <span className="inline-flex items-center gap-1 text-xs font-medium text-amber-600 dark:text-amber-400">
      <span aria-hidden className="size-1.5 rounded-full bg-amber-500" />
      {t(pluginsMessages.statusApiKeyRequired)}
    </span>
  ) : !plugin.installed ? (
    <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
      <span
        aria-hidden
        className="size-1.5 rounded-full bg-muted-foreground/60"
      />
      {t(pluginsMessages.statusNotInstalled)}
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 text-xs font-medium text-app-danger">
      <span aria-hidden className="size-1.5 rounded-full bg-destructive" />
      {t(pluginsMessages.statusNeedsAttention)}
    </span>
  );

  const versionText = plugin.plugin_version
    ? `v${plugin.plugin_version.replace(/^v/iu, "")}`
    : undefined;

  return (
    <div className="flex items-start gap-3.5 rounded-xl border border-border bg-card px-4 py-3.5">
      <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/30">
        <PluginLogo
          active={plugin.enabled}
          iconSvg={plugin.icon_svg}
          size={20}
        />
      </div>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold text-foreground">
            {plugin.name}
          </span>
          {versionText ? (
            <span className="text-xs text-muted-foreground">{versionText}</span>
          ) : null}
          {capabilities.map((capability) => (
            <span
              className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
              key={capability}
            >
              <span
                aria-hidden
                className={
                  capability === "runtime"
                    ? "size-1.5 rounded-full bg-blue-500"
                    : capability === "connector"
                      ? "size-1.5 rounded-full bg-indigo-500"
                      : "size-1.5 rounded-full bg-teal-500"
                }
              />
              {t(
                capability === "runtime"
                  ? pluginsMessages.localPluginBadge
                  : capability === "connector"
                    ? pluginsMessages.connectorBadge
                    : pluginsMessages.skillBadge,
              )}
            </span>
          ))}
          {statusPill}
        </div>
        {plugin.description ? (
          <p className="text-xs text-muted-foreground">{plugin.description}</p>
        ) : null}
        {modelLabels ? (
          <p className="text-xs text-muted-foreground">
            {t(pluginsMessages.modelsLine, { models: modelLabels })}
          </p>
        ) : null}
        {connectorLabels ? (
          <p className="text-xs text-muted-foreground">
            {t(pluginsMessages.connectorsLine, { connectors: connectorLabels })}
          </p>
        ) : null}
        {skillLabels ? (
          <p className="text-xs text-muted-foreground">
            {t(pluginsMessages.skillsLine, { skills: skillLabels })}
          </p>
        ) : null}
        {!plugin.installed && plugin.install_hint ? (
          <p className="font-mono text-[11px] text-muted-foreground">
            {t(pluginsMessages.installCommandLine, {
              command: plugin.install_hint,
            })}
          </p>
        ) : null}
        {plugin.enabled && plugin.status === "error" && plugin.message ? (
          <p className="text-xs text-app-danger">{plugin.message}</p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-2.5 pt-0.5">
        {canConfigure ? (
          <Button
            disabled={!online || busy}
            onClick={onConfigure}
            size="compact"
            tone="secondary"
          >
            <Icon icon={Settings01Icon} size={13} />
            {t(pluginsMessages.configureButton)}
          </Button>
        ) : null}
        <button
          aria-label={t(pluginsMessages.uninstallAria, { name: plugin.name })}
          className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
          data-voice-risk="confirm"
          disabled={!online || busy}
          onClick={onUninstall}
          type="button"
        >
          <Icon icon={Delete02Icon} size={15} />
        </button>
        <input
          aria-label={t(pluginsMessages.enableAria, { name: plugin.name })}
          checked={plugin.enabled}
          className="agent-connector-switch"
          disabled={!online || busy}
          onChange={(event) => onToggle(event.target.checked)}
          role="switch"
          type="checkbox"
        />
      </div>
    </div>
  );
}
