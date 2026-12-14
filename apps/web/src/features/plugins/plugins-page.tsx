import {
  Add01Icon,
  ArrowDown01Icon,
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
import { ModalDialog } from "@/components/ui/modal-dialog";
import {
  SettingsCard,
  SettingsPage,
  SettingRow,
} from "@/features/settings/settings-ui";
import { commonMessages } from "@/i18n/common.messages";
import { Icon } from "@/components/ui/icon";
import { configureLocalComputerPlugin } from "@/features/local-computer/local-plugin-api";
import { PluginLogo } from "@/features/local-computer/local-plugin-brand";
import {
  hasAcpRuntimeCapability,
  needsRuntimeSetup,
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
  importDroppedZip?(
    computerId: string,
    file: File,
  ): Promise<DesktopPluginImportResult>;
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

  const [dragging, setDragging] = useState(false);
  const importMutation = useMutation({
    mutationFn: async (file: File | undefined) => {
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
      const id = selectedComputer.computer_id;
      const imported = await (file
        ? api.importDroppedZip?.(id, file)
        : api.importZip(id));
      if (!imported) throw new Error(t(pluginsMessages.importFailedFallback));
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
  const canDrop =
    online &&
    local &&
    !!desktopPluginsApi()?.importDroppedZip &&
    !importMutation.isPending &&
    !configurePluginId;
  const plugins = selectedComputer.local_plugins ?? [];
  const allowUnverified = Boolean(selectedComputer.allow_unverified_plugins);
  const configureTarget: TeamHubLocalComputerPlugin | null = configurePluginId
    ? (plugins.find((item) => item.id === configurePluginId) ?? null)
    : null;

  return (
    <SettingsPage
      title={t(pluginsMessages.title)}
      className="relative min-h-full"
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = canDrop ? "copy" : "none";
        setDragging(canDrop);
      }}
      onDragLeave={(event) => {
        if (
          !(
            event.relatedTarget instanceof Node &&
            event.currentTarget.contains(event.relatedTarget)
          )
        ) {
          setDragging(false);
        }
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        if (!canDrop) return;
        const files = event.dataTransfer.files;
        if (
          files.length !== 1 ||
          !files[0]?.name.toLowerCase().endsWith(".zip")
        ) {
          setBannerError(t(pluginsMessages.invalidDrop));
          return;
        }
        importMutation.mutate(files[0]);
      }}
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
          <Button
            disabled={!online || !local}
            loading={importMutation.isPending}
            onClick={() => importMutation.mutate(undefined)}
            tone="primary"
          >
            <Icon icon={Add01Icon} size={14} />
            {t(
              importMutation.isPending
                ? pluginsMessages.importingPlugin
                : pluginsMessages.importPlugin,
            )}
          </Button>
        </>
      }
    >
      {canDrop && dragging ? (
        <div
          role="status"
          className="pointer-events-none absolute inset-0 z-10 grid place-content-center rounded-xl border-2 border-dashed border-foreground/40 bg-background/90 text-sm font-medium"
        >
          {t(pluginsMessages.dropPlugin)}
        </div>
      ) : null}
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

      <SettingsCard>
        {plugins.length === 0 ? (
          <div className="px-4 py-5 space-y-1">
            <div className="text-sm font-medium text-foreground">
              {t(pluginsMessages.emptyTitle)}
            </div>
            <p className="text-xs text-muted-foreground">
              {t(pluginsMessages.emptyDescription)}
            </p>
          </div>
        ) : (
          <>
            {plugins.map((plugin) => (
              <InstalledPluginCard
                busy={toggleMutation.isPending || uninstallMutation.isPending}
                plugin={plugin}
                key={
                  selectedComputer.computer_id +
                  ":" +
                  plugin.id +
                  ":" +
                  plugin.fingerprint
                }
                onConfigure={() => setConfigurePluginId(plugin.id)}
                onToggle={(enabled) => {
                  if (
                    enabled &&
                    runtimeBlockedByPolicy(selectedComputer, plugin)
                  ) {
                    setBannerError(t(computersMessages.acpExecutionBlocked));
                    return;
                  }
                  toggleMutation.mutate({ enabled, pluginId: plugin.id });
                }}
                onUninstall={() => uninstallMutation.mutate(plugin)}
                online={online}
              />
            ))}
          </>
        )}
      </SettingsCard>
      <SettingsCard>
        <SettingRow
          label={t(pluginsMessages.allowUnverifiedTitle)}
          description={t(pluginsMessages.allowUnverifiedDescription)}
        >
          <input
            aria-label={t(pluginsMessages.allowUnverifiedTitle)}
            checked={allowUnverified}
            className="agent-connector-switch mt-0.5 shrink-0"
            disabled={!online || policyMutation.isPending}
            onChange={(event) => policyMutation.mutate(event.target.checked)}
            role="switch"
            type="checkbox"
          />
        </SettingRow>
      </SettingsCard>

      {configureTarget ? (
        <ComputerPluginSetupDialog
          tenantId={tenantId}
          computer={selectedComputer}
          plugin={configureTarget}
          onClose={() => setConfigurePluginId(null)}
        />
      ) : null}
    </SettingsPage>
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
  const [expanded, setExpanded] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const capabilities = resolvePluginCapabilities(plugin);
  const description = plugin.description?.trim();
  const canConfigure =
    plugin.allowed_env.length > 0 ||
    Boolean(plugin.docs_url) ||
    Boolean(plugin.install_hint) ||
    hasAcpRuntimeCapability(plugin);

  const setup = needsRuntimeSetup(plugin);
  const issue = !plugin.enabled
    ? null
    : plugin.status === "authentication_required"
      ? plugin.allowed_env.some((field) => field.required && field.secret)
        ? pluginsMessages.statusApiKeyRequired
        : pluginsMessages.statusSignInRequired
      : !plugin.installed
        ? pluginsMessages.statusNotInstalled
        : plugin.status !== "ready" ||
            plugin.connectors?.some((c) => c.status !== "ready")
          ? pluginsMessages.statusNeedsAttention
          : null;
  const label = (
    <>
      <span className="break-all">{plugin.name}</span>{" "}
      <span className="text-xs font-normal text-muted-foreground">
        {capabilities
          .map((c) =>
            t(
              c === "runtime"
                ? pluginsMessages.localPluginBadge
                : c === "connector"
                  ? pluginsMessages.connectorBadge
                  : pluginsMessages.skillBadge,
            ),
          )
          .join(" · ")}
      </span>
    </>
  );

  return (
    <SettingRow
      leading={
        <PluginLogo
          active={plugin.enabled && !setup}
          iconSvg={plugin.icon_svg}
          size={23}
        />
      }
      label={
        description ? (
          <button
            className="inline-flex max-w-full flex-wrap items-center gap-2 text-left hover:text-muted-foreground"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            type="button"
          >
            {label}
            <Icon
              icon={ArrowDown01Icon}
              className={expanded ? "rotate-180" : undefined}
              size={13}
            />
          </button>
        ) : (
          label
        )
      }
      description={
        issue ? <span className="text-app-danger">{t(issue)}</span> : undefined
      }
      footer={
        expanded && description ? (
          <p className="break-words pl-11 text-xs text-muted-foreground">
            {description}
          </p>
        ) : null
      }
    >
      <div className="flex shrink-0 items-center gap-2">
        {setup ? (
          <Button
            size="compact"
            tone="subtle"
            disabled={!online || busy}
            onClick={onConfigure}
          >
            {t(
              plugin.enabled
                ? computersMessages.acpConfigure
                : computersMessages.setUp,
            )}
          </Button>
        ) : canConfigure ? (
          <button
            type="button"
            aria-label={t(pluginsMessages.configureButton)}
            title={t(pluginsMessages.configureButton)}
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
            disabled={!online || busy}
            onClick={onConfigure}
          >
            <Icon icon={Settings01Icon} size={16} />
          </button>
        ) : null}
        <button
          aria-label={t(pluginsMessages.uninstallAria, { name: plugin.name })}
          className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
          data-voice-risk="confirm"
          disabled={!online || busy}
          onClick={() => setConfirming(true)}
          type="button"
        >
          <Icon icon={Delete02Icon} size={15} />
        </button>
        {!setup ? (
          <input
            aria-label={t(pluginsMessages.enableAria, { name: plugin.name })}
            checked={plugin.enabled}
            className="agent-connector-switch"
            disabled={!online || busy}
            onChange={(event) => onToggle(event.target.checked)}
            role="switch"
            type="checkbox"
          />
        ) : null}
      </div>
      {confirming ? (
        <ModalDialog
          size="sm"
          title={t(pluginsMessages.uninstallAria, { name: plugin.name })}
          onClose={() => setConfirming(false)}
          footer={
            <>
              <Button onClick={() => setConfirming(false)}>
                {t(commonMessages.cancel)}
              </Button>
              <Button
                tone="danger"
                data-voice-risk="confirm"
                disabled={!online || busy}
                onClick={() => {
                  setConfirming(false);
                  onUninstall();
                }}
              >
                {t(pluginsMessages.uninstall)}
              </Button>
            </>
          }
        >
          {t(pluginsMessages.uninstallNotice)}
        </ModalDialog>
      ) : null}
    </SettingRow>
  );
}
