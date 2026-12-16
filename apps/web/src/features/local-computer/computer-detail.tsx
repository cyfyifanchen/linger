import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Delete02Icon,
  InformationCircleIcon,
  LaptopIcon,
  Link01Icon,
  PlayIcon,
  PowerIcon,
} from "@hugeicons/core-free-icons";
import { type ReactNode, useState } from "react";
import { Link, useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useCarouselEdges } from "@/components/ui/use-carousel-edges";
import {
  SettingsCard,
  SettingsSection,
  SettingsStatusBadge,
  settingsSurfaceClassName,
} from "@/features/settings/settings-ui";
import type {
  TeamHubLocalComputerPage,
  TeamHubLocalComputerPlugin,
  TeamHubLocalRuntimeType,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { AppBrandIcon } from "./computer-app-brand-icon";
import { AppSetupDialog, CommandLine } from "./computer-app-setup-dialog";
import { useComputerConnectionStatus } from "./computer-connection-status";
import { Hint, HintCard } from "./computer-hint";
import {
  computerCommand,
  computerInstallCommand,
  ComputerPlatformSelector,
  type ComputerPlatform,
} from "./computer-platform";
import {
  appDescriptions,
  appNames,
  appStatus,
  appSupported,
  computerReadiness,
  appOrder,
  runtimeStatusLabels,
  preferredComputerRuntime,
  type ComputerReadiness,
} from "./computer-readiness";
import { StatusDot } from "./computer-row";
import { isManagedSetupRuntime } from "./computer-runtime-setup-api";
import { isUpgradeRecommended } from "./computer-version";
import { computersMessages } from "./computers.messages";
import { PluginLogo } from "./local-plugin-brand";
import {
  pluginRuntimeStatus,
  hasAcpRuntimeCapability,
  needsRuntimeSetup,
} from "./local-plugin";
import { ComputerPluginSetupDialog } from "./local-plugin-setup-dialog";
import type { BuiltinRuntime } from "./local-runtime-commands";
import { localRuntimeMessage } from "./local-runtime-message";

type LocalComputer = TeamHubLocalComputerPage["items"][number];
interface AppSetup {
  app: BuiltinRuntime;
  choosable: boolean;
}

export function ComputerDetail({
  activeRuntime,
  agents,
  appGrants,
  browserConnection,
  cliInstallAvailable = true,
  computer: latestComputer,
  localModelsHref,
  onConnect,
  onRemove,
  tenantId,
}: {
  /** Active runtime from the Computer's current model source when known. */
  activeRuntime?: TeamHubLocalRuntimeType;
  agents: TeamHubTenantAgent[];
  /** Persistent per-app desktop grants, shown under System once any exist; the page owns its TeamHub reads. */
  appGrants?: ReactNode;
  /** The browser row under System; the page owns its TeamHub reads. */
  browserConnection?: ReactNode;
  /** Whether the active server ships the standalone CLI daemon (`linger-computer`). */
  cliInstallAvailable?: boolean;
  computer: LocalComputer;
  /** Where this Computer's Local models page is; the page owns the route. */
  localModelsHref?: string;
  onConnect?: () => void;
  onRemove?: () => void;
  tenantId: string;
}) {
  const t = useT();
  const [reportedComputer, setReportedComputer] = useState(latestComputer);
  if (
    reportedComputer.computer_id !== latestComputer.computer_id ||
    (latestComputer.status === "online" && reportedComputer !== latestComputer)
  ) {
    setReportedComputer(latestComputer);
  }
  // An offline Computer keeps showing what it last reported.
  const computer =
    latestComputer.status === "offline" &&
    reportedComputer.computer_id === latestComputer.computer_id
      ? {
          ...latestComputer,
          daemon_version: reportedComputer.daemon_version,
          platform: latestComputer.platform ?? reportedComputer.platform,
          recommended_version:
            latestComputer.recommended_version ??
            reportedComputer.recommended_version,
          runtimes: reportedComputer.runtimes,
        }
      : latestComputer;
  const displayStatus = useComputerConnectionStatus(
    computer.computer_id,
    computer.status,
  );
  const preferredRuntime = preferredComputerRuntime(agents, activeRuntime);
  const readiness = computerReadiness(
    computer,
    displayStatus,
    preferredRuntime,
  );
  const [pluginId, setPluginId] = useState<string | null>(null);
  const runtimePlugins =
    computer.local_plugins?.filter(hasAcpRuntimeCapability) ?? [];
  const selectedPlugin = runtimePlugins.find(
    (plugin) => plugin.id === pluginId,
  );
  const [setup, setSetup] = useState<AppSetup | null>(null);
  const [updateOpen, setUpdateOpen] = useState(false);
  const online = displayStatus === "online";
  const offline = displayStatus === "offline";
  const openSetup = (app: TeamHubLocalRuntimeType, choosable = false) => {
    if (app !== "acp") setSetup({ app, choosable });
  };

  const activeReadyApp = readiness.kind === "ready" ? readiness.app : undefined;
  const harnesses = orderedHarnesses(computer, runtimePlugins, activeReadyApp);

  return (
    <div
      aria-label={t(computersMessages.detailsLabel, {
        computer: computer.display_name,
      })}
      className="w-full space-y-6"
      role="region"
    >
      <ComputerSummary
        cliInstallAvailable={cliInstallAvailable}
        computer={computer}
        onConnect={onConnect}
        onSetUp={openSetup}
        onUpdate={cliInstallAvailable ? () => setUpdateOpen(true) : undefined}
        online={online}
        readiness={readiness}
      />

      {/* A late model source can reorder the first tile. Start a fresh scroll
          container so scroll snap does not follow the old leader. */}
      <HarnessRail key={activeReadyApp}>
        {harnesses.map((item) => {
          if (typeof item === "string") {
            return (
              <HarnessTile
                active={item === activeReadyApp}
                app={item}
                cliInstallAvailable={cliInstallAvailable}
                computer={computer}
                key={item}
                modelsHref={localModelsHref}
                onSetUp={() => openSetup(item)}
                online={online}
              />
            );
          }
          const plugin = item;
          const ready = pluginRuntimeStatus(plugin) === "ready";
          const status = !online
            ? computersMessages.offline
            : needsRuntimeSetup(plugin)
              ? plugin.enabled
                ? computersMessages.acpConfigure
                : computersMessages.setUp
              : !plugin.enabled
                ? computersMessages.acpDisabled
                : runtimeStatusLabels[pluginRuntimeStatus(plugin)];
          return (
            <button
              className={cn(
                harnessTileClass,
                "text-left disabled:cursor-default",
                ready
                  ? "bg-card shadow-outline enabled:hover:shadow-sm"
                  : "bg-muted/45 enabled:hover:bg-muted/75",
              )}
              disabled={!online || !appSupported(computer, "acp")}
              key={`plugin:${plugin.id}`}
              onClick={() => setPluginId(plugin.id)}
              title={plugin.name}
              type="button"
            >
              <span className="flex w-full items-center justify-between gap-2">
                <span className="flex size-7 shrink-0 items-center justify-center">
                  <PluginLogo
                    active={ready && online}
                    iconSvg={plugin.icon_svg}
                    size={20}
                  />
                </span>
                {!ready || !online ? (
                  <span className="truncate text-xs text-muted-foreground">
                    {t(status)}
                  </span>
                ) : null}
              </span>
              <span className="block w-full truncate text-sm font-medium leading-tight">
                {plugin.name}
              </span>
            </button>
          );
        })}
      </HarnessRail>
      {selectedPlugin ? (
        <ComputerPluginSetupDialog
          computer={computer}
          plugin={selectedPlugin}
          tenantId={tenantId}
          onClose={() => setPluginId(null)}
        />
      ) : null}

      {/* Offline, only the models link stays: Chrome and app grants need the Computer. */}
      {localModelsHref || !offline ? (
        <SettingsSection title={t(computersMessages.systemSection)}>
          <SettingsCard className="divide-inset overflow-hidden">
            {localModelsHref ? (
              <Link
                className="group/row flex min-h-14 w-full items-center gap-4 px-4 py-3 transition-colors duration-150 hover:bg-muted/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none"
                to={localModelsHref}
              >
                <span className="min-w-0 flex-1 text-left">
                  <span className="block truncate text-sm font-medium text-foreground">
                    {t(computersMessages.manageLocalModels)}
                  </span>
                  <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                    {t(computersMessages.manageLocalModelsHint)}
                  </span>
                </span>
                <Icon
                  className="shrink-0 text-muted-foreground/45 transition-transform duration-150 group-hover/row:translate-x-0.5 group-hover/row:text-muted-foreground motion-reduce:transition-none"
                  icon={ArrowRight01Icon}
                  size={15}
                />
              </Link>
            ) : null}
            {offline ? null : browserConnection}
            {offline ? null : appGrants}
          </SettingsCard>
        </SettingsSection>
      ) : null}

      {onRemove ? (
        <div className="flex justify-end">
          <Button
            className="border-transparent"
            data-voice-risk="never"
            onClick={onRemove}
            size="compact"
            tone="danger"
          >
            <Icon icon={Delete02Icon} size={14} />
            {t(computersMessages.removeComputer)}
          </Button>
        </div>
      ) : null}

      {setup ? (
        <AppSetupDialog
          app={setup.app}
          choosable={setup.choosable}
          computer={computer}
          key={`${setup.app}-${setup.choosable}`}
          onClose={() => setSetup(null)}
          tenantId={tenantId}
        />
      ) : null}
      {cliInstallAvailable && updateOpen ? (
        <ModalDialog
          footer={
            <Button data-voice-close onClick={() => setUpdateOpen(false)}>
              {t(commonMessages.close)}
            </Button>
          }
          onClose={() => setUpdateOpen(false)}
          size="md"
          title={
            computer.upgrade_required
              ? t(computersMessages.updateRequired)
              : computer.recommended_version
                ? t(computersMessages.updateTo, {
                    version: computer.recommended_version,
                  })
                : t(computersMessages.updateLingerComputer)
          }
        >
          <div className="px-5 py-4 text-sm text-muted-foreground">
            <p>
              {t(computersMessages.updateInstructions, {
                computer: computer.display_name,
              })}
            </p>
            <UpgradeCommand
              key={computer.computer_id}
              platform={computer.platform}
            />
          </div>
        </ModalDialog>
      ) : null}
    </div>
  );
}

function ComputerSummary({
  cliInstallAvailable,
  computer,
  onConnect,
  onSetUp,
  onUpdate,
  online,
  readiness,
}: {
  cliInstallAvailable: boolean;
  computer: LocalComputer;
  onConnect?: () => void;
  onSetUp: (app: TeamHubLocalRuntimeType, choosable?: boolean) => void;
  onUpdate?: () => void;
  online: boolean;
  readiness: ComputerReadiness;
}) {
  const t = useT();
  const metadata = platformLabel(computer.platform);

  const action =
    readiness.kind === "update" ? (
      onUpdate ? (
        <Button onClick={onUpdate} size="compact" tone="primary">
          {t(computersMessages.update)}
        </Button>
      ) : null
    ) : readiness.kind === "signIn" ? (
      <Button
        onClick={() => onSetUp(readiness.app)}
        size="compact"
        tone="primary"
      >
        {t(computersMessages.signInToApp, { app: appNames[readiness.app] })}
      </Button>
    ) : readiness.kind === "updateApp" ? (
      <Button
        onClick={() => onSetUp(readiness.app)}
        size="compact"
        tone="primary"
      >
        {t(computersMessages.updateApp, { app: appNames[readiness.app] })}
      </Button>
    ) : readiness.kind === "check" ? (
      isManagedSetupRuntime(readiness.app) ? (
        <Button
          onClick={() => onSetUp(readiness.app)}
          size="compact"
          tone="primary"
        >
          {t(computersMessages.checkAgain)}
        </Button>
      ) : (
        <RuntimeCheckCard
          align="end"
          app={readiness.app}
          cliInstallAvailable={cliInstallAvailable}
          computer={computer}
        >
          <Button size="compact" tone="primary">
            {t(computersMessages.checkAgain)}
          </Button>
        </RuntimeCheckCard>
      )
    ) : readiness.kind === "setUp" ? (
      <Button
        onClick={() => onSetUp(readiness.app, true)}
        size="compact"
        tone="primary"
      >
        {t(computersMessages.setUpApp, { app: appNames[readiness.app] })}
      </Button>
    ) : online && onUpdate && isUpgradeRecommended(computer) ? (
      // A newer Linger Computer is out but this one still works: offer it
      // quietly, unlike a required update.
      <Button onClick={onUpdate} size="compact" tone="subtle">
        {computer.recommended_version
          ? t(computersMessages.updateTo, {
              version: computer.recommended_version,
            })
          : t(computersMessages.updateLingerComputer)}
      </Button>
    ) : null;

  return (
    <section className={settingsSurfaceClassName}>
      <div className="flex flex-wrap items-center gap-3.5 px-4 py-4">
        <span className="grid size-11 shrink-0 place-items-center text-foreground">
          <Icon icon={LaptopIcon} size={26} />
        </span>

        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-medium text-foreground">
            {computer.display_name}
          </h2>
          <p className="mt-0.5 flex min-w-0 items-center gap-1.5 truncate text-xs text-muted-foreground">
            {metadata ? (
              <>
                <span className="truncate">{metadata}</span>
                <span aria-hidden>·</span>
              </>
            ) : null}
            <span
              className="inline-flex shrink-0 items-center gap-1.5"
              role="status"
            >
              <StatusDot tone={online ? "success" : "neutral"} />
              {readiness.kind === "reconnecting" ? (
                <span className="town-shimmer-text">
                  {t(computersMessages.reconnecting)}
                </span>
              ) : (
                t(online ? computersMessages.online : computersMessages.offline)
              )}
            </span>
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <SummaryStatus readiness={readiness} />
          {action}
        </div>
      </div>

      {readiness.kind === "offline" ? (
        <OfflineSteps
          cliInstallAvailable={cliInstallAvailable}
          computer={computer}
          onConnect={onConnect}
        />
      ) : null}
    </section>
  );
}

function SummaryStatus({ readiness }: { readiness: ComputerReadiness }) {
  const t = useT();
  const text =
    readiness.kind === "update"
      ? t(computersMessages.updateRequired)
      : readiness.kind === "check"
        ? t(computersMessages.couldNotCheckApp, {
            app: appNames[readiness.app],
          })
        : null;
  if (!text) return null;
  return (
    <SettingsStatusBadge role="status" tone="warning">
      <StatusDot tone="warning" />
      {text}
    </SettingsStatusBadge>
  );
}

function OfflineSteps({
  cliInstallAvailable,
  computer,
  onConnect,
}: {
  cliInstallAvailable: boolean;
  computer: LocalComputer;
  onConnect?: () => void;
}) {
  const t = useT();
  const stepClass =
    "inline-flex h-7 items-center gap-1.5 rounded-full border border-border bg-card pr-2.5 pl-1.5 text-xs text-foreground transition-colors duration-150 hover:border-border-hover";
  const bubbleClass =
    "flex size-4 items-center justify-center rounded-full bg-muted text-muted-foreground";
  return (
    <div className="rounded-b-xl border-t border-border/70 bg-muted/25 px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Hint
          align="start"
          focusable
          placement="top"
          text={t(computersMessages.turnOnHint)}
        >
          <span className={stepClass}>
            <span className={bubbleClass}>
              <Icon icon={PowerIcon} size={10} />
            </span>
            {t(computersMessages.turnOn)}
          </span>
        </Hint>
        {cliInstallAvailable ? (
          <>
            <Icon
              className="text-muted-foreground/45"
              icon={ArrowRight01Icon}
              size={12}
            />
            <HintCard
              focusable
              content={
                <>
                  <span className="block text-sm font-medium text-foreground">
                    {t(computersMessages.stillOffline)}
                  </span>
                  {t(computersMessages.runInTerminalOn, {
                    computer: computer.display_name,
                  })}
                  <CommandLine command={`${computerCommand()} daemon start`} />
                </>
              }
            >
              <span className={stepClass}>
                <span className={bubbleClass}>
                  <Icon icon={PlayIcon} size={10} />
                </span>
                {t(computersMessages.startApp)}
              </span>
            </HintCard>
          </>
        ) : null}
        {onConnect ? (
          <>
            <Icon
              className="text-muted-foreground/45"
              icon={ArrowRight01Icon}
              size={12}
            />
            <Hint
              align="start"
              placement="top"
              text={t(computersMessages.reconnectHint)}
            >
              <button className={stepClass} onClick={onConnect} type="button">
                <span className={bubbleClass}>
                  <Icon icon={Link01Icon} size={10} />
                </span>
                {t(computersMessages.reconnect)}
              </button>
            </Hint>
          </>
        ) : null}
      </div>
    </div>
  );
}

function HarnessRail({ children }: { children: ReactNode[] }) {
  const t = useT();
  const carousel = useCarouselEdges(children.length);
  return (
    <SettingsSection
      className="@container"
      title={t(computersMessages.aiApps)}
      actions={
        carousel.atStart && carousel.atEnd ? null : (
          <div className="flex">
            <Button
              aria-label={t(computersMessages.previousHarnesses)}
              disabled={carousel.atStart}
              onClick={() => carousel.page(-1)}
              size="compactIcon"
              tone="ghost"
            >
              <Icon icon={ArrowLeft01Icon} size={16} />
            </Button>
            <Button
              aria-label={t(computersMessages.nextHarnesses)}
              disabled={carousel.atEnd}
              onClick={() => carousel.page(1)}
              size="compactIcon"
              tone="ghost"
            >
              <Icon icon={ArrowRight01Icon} size={16} />
            </Button>
          </div>
        )
      }
    >
      <div
        ref={carousel.ref}
        className="-m-1 grid snap-x snap-mandatory auto-cols-[100%] grid-flow-col gap-2.5 overflow-x-auto overscroll-x-contain scroll-px-1 p-1 [scrollbar-width:none] @xs:auto-cols-[calc((100%-0.625rem)/2)] @md:auto-cols-[calc((100%-1.25rem)/3)] @xl:auto-cols-[calc((100%-1.875rem)/4)] [&::-webkit-scrollbar]:hidden"
      >
        {children}
      </div>
    </SettingsSection>
  );
}

const harnessTileClass =
  "flex w-full min-w-0 snap-start flex-col justify-between gap-2.5 rounded-2xl px-3.5 py-3 transition-[background-color,box-shadow] duration-150 motion-reduce:transition-none";

function orderedHarnesses(
  computer: LocalComputer,
  plugins: TeamHubLocalComputerPlugin[],
  activeReadyApp?: TeamHubLocalRuntimeType,
) {
  function rank(app: TeamHubLocalRuntimeType | TeamHubLocalComputerPlugin) {
    if (typeof app !== "string") return app.installed ? 2 : 3;
    if (!appSupported(computer, app)) return 4;
    const status = appStatus(computer, app);
    if (status === "not_installed") return 3;
    if (app === activeReadyApp) return 0;
    // Pi needs no sign-in: installed, it ranks with the ready apps.
    return status === "ready" ||
      (app === "pi" && status === "authentication_required")
      ? 2
      : 1;
  }
  return [...appOrder, ...plugins].sort(
    (left, right) => rank(left) - rank(right),
  );
}

function HarnessTile({
  active,
  app,
  cliInstallAvailable,
  computer,
  modelsHref,
  onSetUp,
  online,
}: {
  active: boolean;
  app: TeamHubLocalRuntimeType;
  cliInstallAvailable: boolean;
  computer: LocalComputer;
  modelsHref?: string;
  onSetUp: () => void;
  online: boolean;
}) {
  const t = useT();
  const navigate = useNavigate();
  const runtime = computer.runtimes.find((item) => item.type === app);
  const supported = appSupported(computer, app);
  const rawStatus = runtime?.status ?? "not_installed";
  // Pi ships with Linger: once installed it is lit, and a missing model source
  // shows where a model is chosen, not here. Not installed, it is set up from
  // Settings › Models; its other failures show the runtime check like any app.
  const isPi = app === "pi";
  const installed = supported && rawStatus !== "not_installed";
  const isReady =
    installed &&
    (rawStatus === "ready" ||
      (isPi && rawStatus === "authentication_required"));
  const availableVersion =
    (isReady || rawStatus === "authentication_required") &&
    online &&
    isManagedSetupRuntime(app)
      ? runtime?.available_version
      : undefined;
  const needsAction = installed && online && !isReady;
  const name = appNames[app];
  const description = t(appDescriptions[app]);
  const hint = !supported
    ? t(computersMessages.needsNewerLingerHint, {
        app: name,
        computer: computer.display_name,
      })
    : [name, runtime?.version].filter(Boolean).join(" ") + ` · ${description}`;

  const topRight = !supported ? null : !installed && isPi ? (
    online && modelsHref ? (
      <Button
        onClick={() => void navigate(modelsHref)}
        size="compact"
        tone="subtle"
      >
        {t(computersMessages.setUp)}
      </Button>
    ) : null
  ) : !installed ? (
    online ? (
      <Button onClick={onSetUp} size="compact" tone="subtle">
        {t(computersMessages.add)}
      </Button>
    ) : null
  ) : !online ? null : isReady ? (
    availableVersion ? (
      <Hint
        align="end"
        floating
        placement="top"
        text={t(computersMessages.updateAvailableHint, {
          app: name,
          version: availableVersion,
        })}
      >
        <Button onClick={onSetUp} size="compact" tone="subtle">
          {t(computersMessages.update)}
        </Button>
      </Hint>
    ) : null
  ) : rawStatus === "authentication_required" ? (
    availableVersion ? (
      <Hint
        align="end"
        floating
        placement="top"
        text={t(computersMessages.updateAvailableHint, {
          app: name,
          version: availableVersion,
        })}
      >
        <Button onClick={onSetUp} size="compact" tone="primary">
          {t(computersMessages.update)}
        </Button>
      </Hint>
    ) : (
      <Button onClick={onSetUp} size="compact" tone="primary">
        {t(computersMessages.signIn)}
      </Button>
    )
  ) : rawStatus === "incompatible" && !isPi ? (
    <Button onClick={onSetUp} size="compact" tone="primary">
      {t(computersMessages.update)}
    </Button>
  ) : isManagedSetupRuntime(app) ? (
    <Hint
      align="end"
      floating
      placement="top"
      text={runtimeMessage(computer, app, t)}
    >
      <Button onClick={onSetUp} size="compact" tone="subtle">
        {t(computersMessages.checkAgain)}
      </Button>
    </Hint>
  ) : (
    <RuntimeCheckCard
      align="end"
      app={app}
      cliInstallAvailable={cliInstallAvailable}
      computer={computer}
      floating
      focusable
    >
      <span className="inline-flex size-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
        <Icon icon={InformationCircleIcon} size={14} />
      </span>
    </RuntimeCheckCard>
  );

  const subline = !supported ? (
    <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
      {t(computersMessages.needsNewerLinger)}
    </span>
  ) : installed && !online ? (
    <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
      {t(offlineAppStates[isReady ? "ready" : rawStatus])}
    </span>
  ) : needsAction ? (
    <span className="mt-0.5 block truncate text-[11px] text-app-warning">
      {t(onlineAppStates[rawStatus])}
    </span>
  ) : null;

  return (
    <div
      className={cn(
        harnessTileClass,
        !supported
          ? "bg-muted/30 opacity-65"
          : !installed
            ? "bg-muted/45 hover:bg-muted/75"
            : needsAction
              ? "bg-[var(--app-status-warning-surface)]/55"
              : active && online
                ? "bg-card shadow-sm"
                : "bg-card shadow-outline hover:shadow-sm",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span
          className={cn(
            "flex size-7 shrink-0 items-center justify-center",
            installed && !online && "opacity-50 grayscale",
          )}
        >
          <AppBrandIcon
            active={installed && online && isReady}
            app={app}
            size={20}
          />
        </span>
        {topRight ? <span className="shrink-0">{topRight}</span> : null}
      </div>
      <Hint align="start" floating fullWidth placement="top" text={hint}>
        <div className="min-w-0">
          <span
            className={cn(
              "block truncate text-sm font-medium leading-tight",
              !supported || (installed && !online)
                ? "text-muted-foreground"
                : installed
                  ? "text-foreground"
                  : "text-foreground/80",
            )}
          >
            {name}
          </span>
          {subline}
        </div>
      </Hint>
    </div>
  );
}

type InstalledAppStatus = Exclude<
  LocalComputer["runtimes"][number]["status"],
  "not_installed"
>;

const onlineAppStates: Record<InstalledAppStatus, Message<string>> = {
  authentication_required: computersMessages.signedOut,
  error: computersMessages.couldNotCheck,
  incompatible: computersMessages.updateNeeded,
  ready: computersMessages.ready,
  unknown: computersMessages.couldNotCheck,
};

/** What an offline Computer last reported about an app. */
const offlineAppStates: Record<InstalledAppStatus, Message<string>> = {
  authentication_required: computersMessages.lastSeenSignedOut,
  error: computersMessages.lastCheckFailed,
  incompatible: computersMessages.lastSeenOutdated,
  ready: computersMessages.lastSeenReady,
  unknown: computersMessages.notCheckedYet,
};

/** The reason the Computer gave, or a plain "couldn't check" without one. */
function runtimeMessage(
  computer: LocalComputer,
  app: TeamHubLocalRuntimeType,
  t: Translate,
) {
  const runtime = computer.runtimes.find((item) => item.type === app);
  return (
    (runtime && localRuntimeMessage(runtime, app, computer.display_name, t)) ??
    t(computersMessages.couldNotCheckApp, { app: appNames[app] })
  );
}

/** Why an app could not be checked, with the command that checks it again. */
function RuntimeCheckCard({
  align,
  app,
  children,
  cliInstallAvailable,
  computer,
  floating = false,
  focusable = false,
}: {
  align?: "start" | "end";
  app: TeamHubLocalRuntimeType;
  children: ReactNode;
  cliInstallAvailable: boolean;
  computer: LocalComputer;
  floating?: boolean;
  focusable?: boolean;
}) {
  const t = useT();
  return (
    <HintCard
      align={align}
      floating={floating}
      focusable={focusable}
      content={
        <>
          <span className="block text-sm font-medium text-foreground">
            {runtimeMessage(computer, app, t)}
          </span>
          {cliInstallAvailable ? (
            <>
              {t(computersMessages.checkAgainOn, {
                computer: computer.display_name,
              })}
              <CommandLine command={`${computerCommand()} runtime check`} />
            </>
          ) : null}
        </>
      }
    >
      {children}
    </HintCard>
  );
}

function UpgradeCommand({ platform }: { platform?: ComputerPlatform }) {
  const t = useT();
  const [selected, setSelected] = useState<ComputerPlatform | "">("");
  const target = selected || platform || "";
  return (
    <>
      <ComputerPlatformSelector value={target} onChange={setSelected} />
      {target ? (
        <>
          {target === "win32" ? (
            <p className="mt-2 text-xs text-muted-foreground">
              {t(computersMessages.runInPowerShellWindows)}
            </p>
          ) : null}
          <CommandLine command={computerInstallCommand(target)} key={target} />
        </>
      ) : null}
    </>
  );
}

function platformLabel(platform?: ComputerPlatform) {
  return platform
    ? { darwin: "macOS", linux: "Linux", win32: "Windows" }[platform]
    : null;
}
