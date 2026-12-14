import {
  InformationCircleIcon,
  Loading03Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { AppBrandIcon } from "./computer-app-brand-icon";
import { Hint } from "./computer-hint";
import { ManagedSetupSection } from "./computer-managed-setup-section";
import {
  appNames,
  appStatus,
  appSupported,
  subscriptionAppOrder,
} from "./computer-readiness";
import {
  isManagedSetupRuntime,
  type RuntimeSetupStatus,
} from "./computer-runtime-setup-api";
import { CopyValueButton } from "./computer-setup-instructions";
import { computersMessages } from "./computers.messages";
import { useDesktopComputer } from "./desktop-computer";
import {
  type BuiltinRuntime,
  installCommand,
  signInCommand,
  updateCommand,
} from "./local-runtime-commands";

type LocalComputer = TeamHubLocalComputerPage["items"][number];

const readyCloseDelayMs = 1_200;

/**
 * Installs, updates, and signs in to one AI app on a Computer. Managed
 * runtimes run zero-terminal pinned-package installation/update and browser
 * OAuth directly on the online Computer through the same daemon engine as
 * Desktop Setup, with terminal commands available as a fallback when an older
 * Computer does not support it.
 */
export function AppSetupDialog({
  app: initialApp,
  choosable = false,
  computer,
  onClose,
  tenantId,
}: {
  app: BuiltinRuntime;
  /** Lets the user pick which app to set up when none is installed yet. */
  choosable?: boolean;
  computer: LocalComputer;
  onClose: () => void;
  tenantId?: string;
}) {
  const t = useT();
  const desktop = useDesktopComputer();
  const [app, setApp] = useState(initialApp);
  const [waiting, setWaiting] = useState(false);
  const [managedStatus, setManagedStatus] = useState<RuntimeSetupStatus | null>(
    null,
  );
  const [managedUnsupported, setManagedUnsupported] = useState(false);
  const online = computer.status === "online";
  const useManagedSetup =
    isManagedSetupRuntime(app) &&
    Boolean(tenantId) &&
    online &&
    !managedUnsupported;
  const runtime = computer.runtimes.find((item) => item.type === app);
  const status = appStatus(computer, app);
  const availableUpdate =
    isManagedSetupRuntime(app) &&
    Boolean(runtime?.available_version) &&
    (status === "ready" || status === "authentication_required");
  const readyUpdateAvailable = status === "ready" && availableUpdate;
  const [updatingReady, setUpdatingReady] = useState(readyUpdateAvailable);
  const [updatingAvailable, setUpdatingAvailable] = useState(availableUpdate);
  const outdated =
    status === "incompatible" || (useManagedSetup && updatingAvailable);
  // An incompatible app or available managed update runs Step 1 before advancing.
  const installed =
    (status !== "not_installed" && !outdated) ||
    managedStatus?.phase === "installed" ||
    managedStatus?.phase === "awaiting_oauth" ||
    managedStatus?.phase === "completing" ||
    managedStatus?.phase === "ready";
  const ready = updatingReady
    ? managedStatus?.phase === "ready"
    : status === "ready" || managedStatus?.phase === "ready";
  const name = appNames[app];
  // Only an app that becomes ready while the dialog is open closes it.
  const [readyWhenShown, setReadyWhenShown] = useState(
    status === "ready" && !readyUpdateAvailable,
  );
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    if (!ready || readyWhenShown) return;
    const timer = window.setTimeout(
      () => onCloseRef.current(),
      readyCloseDelayMs,
    );
    return () => window.clearTimeout(timer);
  }, [ready, readyWhenShown]);

  const handleUnsupported = useCallback(() => {
    setManagedUnsupported(true);
    setUpdatingReady(false);
    setUpdatingAvailable(false);
    if (status === "ready") {
      setReadyWhenShown(true);
    }
  }, [status]);

  const login = signInCommand(app, computer, desktop);
  const setup = outdated
    ? updateCommand(app, computer.platform)
    : installCommand(app, computer.platform);
  const current = ready ? null : installed ? "signIn" : "install";

  return (
    <ModalDialog
      footer={
        <>
          <span
            className={cn(
              "flex min-w-0 flex-1 items-center gap-1.5 text-xs",
              ready ? "text-app-success" : "text-muted-foreground",
            )}
            role="status"
          >
            {!online ? (
              t(computersMessages.computerOffline, {
                computer: computer.display_name,
              })
            ) : ready ? (
              <>
                <Icon icon={Tick02Icon} size={14} />
                {t(computersMessages.appReady, { app: name })}
              </>
            ) : useManagedSetup && managedStatus?.phase === "installing" ? (
              <>
                <Icon
                  className="animate-spin motion-reduce:animate-none"
                  icon={Loading03Icon}
                  size={14}
                />
                <span className="town-shimmer-text">
                  {t(
                    outdated
                      ? computersMessages.autoUpdating
                      : computersMessages.autoInstalling,
                    {
                      app: name,
                      computer: computer.display_name,
                    },
                  )}
                </span>
              </>
            ) : useManagedSetup && managedStatus?.phase === "awaiting_oauth" ? (
              <>
                <Icon
                  className="animate-spin motion-reduce:animate-none"
                  icon={Loading03Icon}
                  size={14}
                />
                <span className="town-shimmer-text">
                  {t(computersMessages.waitingForOAuth)}
                </span>
              </>
            ) : useManagedSetup && managedStatus?.phase === "completing" ? (
              <>
                <Icon
                  className="animate-spin motion-reduce:animate-none"
                  icon={Loading03Icon}
                  size={14}
                />
                <span className="town-shimmer-text">
                  {t(computersMessages.completingSetup, { app: name })}
                </span>
              </>
            ) : waiting ? (
              <>
                <Icon
                  className="animate-spin motion-reduce:animate-none"
                  icon={Loading03Icon}
                  size={14}
                />
                <span className="town-shimmer-text">
                  {t(computersMessages.checkingApp, { app: name })}
                </span>
              </>
            ) : null}
          </span>
          <Button data-voice-close onClick={onClose}>
            {t(commonMessages.close)}
          </Button>
        </>
      }
      onClose={onClose}
      size="lg"
      title={
        <span className="flex flex-wrap items-center gap-2">
          <AppBrandIcon active={ready} app={app} size={16} />
          {t(
            !ready && installed
              ? computersMessages.signInToApp
              : outdated
                ? computersMessages.updateApp
                : computersMessages.setUpApp,
            { app: name },
          )}
          <Hint
            focusable
            className="text-muted-foreground/70"
            placement="bottom"
            text={t(computersMessages.setupAccountHint, {
              computer: computer.display_name,
            })}
          >
            <span className="inline-flex">
              <Icon icon={InformationCircleIcon} size={14} />
            </span>
          </Hint>
        </span>
      }
    >
      <div className="px-5 py-4">
        {choosable ? (
          <div className="mb-4 inline-flex flex-wrap rounded-full bg-muted p-0.5">
            {subscriptionAppOrder
              .filter((option) => appSupported(computer, option))
              .map((option) => (
                <button
                  className={cn(
                    "inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs transition-colors duration-150",
                    option === app
                      ? "bg-card text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  key={option}
                  onClick={() => {
                    const nextRuntime = computer.runtimes.find(
                      (item) => item.type === option,
                    );
                    const nextStatus = appStatus(computer, option);
                    const nextAvailableUpdate =
                      isManagedSetupRuntime(option) &&
                      Boolean(nextRuntime?.available_version) &&
                      (nextStatus === "ready" ||
                        nextStatus === "authentication_required");
                    const nextReadyUpdate =
                      nextStatus === "ready" && nextAvailableUpdate;
                    setApp(option);
                    setUpdatingReady(nextReadyUpdate);
                    setUpdatingAvailable(nextAvailableUpdate);
                    setReadyWhenShown(
                      nextStatus === "ready" && !nextReadyUpdate,
                    );
                    setWaiting(false);
                    setManagedStatus(null);
                    setManagedUnsupported(false);
                  }}
                  type="button"
                >
                  <AppBrandIcon
                    active={appStatus(computer, option) === "ready"}
                    app={option}
                    size={14}
                  />
                  {appNames[option]}
                </button>
              ))}
          </div>
        ) : null}
        <RuntimeSetupSteps
          name={name}
          icon={<AppBrandIcon active={ready} app={app} size={14} />}
          installed={installed}
          ready={ready}
          outdated={outdated}
          installing={useManagedSetup && !installed}
          installCommand={useManagedSetup ? undefined : setup}
          signInCommand={useManagedSetup ? undefined : login}
          signInHint={t(computersMessages.signInPageHint)}
        />
        {useManagedSetup && tenantId ? (
          <ManagedSetupSection
            app={app}
            availableVersion={runtime?.available_version}
            computer={computer}
            initiallyInstalled={status !== "not_installed" && !outdated}
            initiallyReady={status === "ready" && !updatingReady}
            key={`${computer.computer_id}-${app}`}
            needsCheck={status === "error" || status === "unknown"}
            onStatusChange={setManagedStatus}
            onUnsupported={handleUnsupported}
            outdated={outdated}
            tenantId={tenantId}
          />
        ) : current ? (
          <div className="mt-4">
            {managedUnsupported ? (
              <p className="mb-2 text-xs text-muted-foreground">
                {t(computersMessages.setupUnsupportedComputer, {
                  computer: computer.display_name,
                })}
              </p>
            ) : null}
            <p className="text-xs text-muted-foreground">
              {current === "install"
                ? t(computersMessages.pasteIntoTerminal, {
                    computer: computer.display_name,
                  })
                : t(computersMessages.runThenSignIn)}
            </p>
            <CommandLine
              command={current === "install" ? setup : login}
              onCopy={() => setWaiting(true)}
            />
          </div>
        ) : null}
      </div>
    </ModalDialog>
  );
}

export function RuntimeSetupSteps({
  icon,
  name,
  installed,
  ready,
  outdated,
  installing,
  installCommand,
  signInCommand,
  signInHint,
}: {
  icon: ReactNode;
  name: string;
  installed: boolean;
  ready: boolean;
  outdated?: boolean;
  installing?: boolean;
  installCommand?: string;
  signInCommand?: string;
  signInHint?: string;
}) {
  const t = useT();
  const loginWindow = (
    <MiniWindow>
      {icon}
      <span className="max-w-full truncate rounded-md bg-primary px-2.5 py-0.5 text-[12px] font-medium text-primary-foreground max-sm:px-1.5">
        {t(computersMessages.signIn)}
      </span>
    </MiniWindow>
  );
  return (
    <ol className="grid grid-cols-3 gap-3">
      <VisualStep
        label={t(
          outdated ? computersMessages.update : computersMessages.stepInstall,
        )}
        number={1}
        state={installed ? "done" : "current"}
      >
        {!installCommand ? (
          <MiniWindow>
            {installed ? (
              <StepTick />
            ) : installing ? (
              <Icon
                className="animate-spin text-muted-foreground motion-reduce:animate-none"
                icon={Loading03Icon}
                size={16}
              />
            ) : (
              icon
            )}
            <span className="max-w-full truncate text-[11px] font-medium text-foreground">
              {name}
            </span>
          </MiniWindow>
        ) : (
          <MiniTerminal command={installCommand} />
        )}
      </VisualStep>
      <VisualStep
        hint={signInHint}
        label={t(computersMessages.signIn)}
        number={2}
        state={ready ? "done" : installed ? "current" : "todo"}
      >
        {signInCommand ? (
          <div className="grid w-full justify-items-center gap-2">
            <MiniTerminal command={signInCommand} />
            {loginWindow}
          </div>
        ) : (
          loginWindow
        )}
      </VisualStep>
      <VisualStep
        label={t(computersMessages.ready)}
        number={3}
        state={ready ? "done" : "todo"}
      >
        <span className="inline-flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-full bg-card pr-2.5 pl-2 text-xs shadow-outline max-sm:px-1.5">
          {icon}
          <span className="truncate max-[480px]:hidden">{name}</span>
          {ready ? <StepTick /> : null}
        </span>
      </VisualStep>
    </ol>
  );
}

function VisualStep({
  children,
  hint,
  label,
  number,
  state,
}: {
  children: ReactNode;
  hint?: string;
  label: string;
  number: number;
  state: "current" | "done" | "todo";
}) {
  return (
    <li className="min-w-0">
      <div
        className={cn(
          "grid h-32 grid-cols-1 place-items-center overflow-hidden rounded-xl bg-muted px-3 max-sm:px-1.5",
          state === "current" && "shadow-[inset_0_0_0_1.5px_var(--app-ink)]",
        )}
      >
        <div
          className={cn(
            "grid w-full grid-cols-1 justify-items-center",
            state === "done" && "opacity-45",
          )}
        >
          {children}
        </div>
      </div>
      <p
        className={cn(
          "mt-2.5 flex items-center gap-2 text-sm",
          state === "current" ? "text-foreground" : "text-muted-foreground",
        )}
      >
        <span
          className={cn(
            "flex size-5 shrink-0 items-center justify-center rounded-full text-2xs font-semibold",
            state === "done"
              ? "bg-app-success text-white"
              : state === "current"
                ? "bg-primary text-primary-foreground"
                : "bg-muted text-muted-foreground",
          )}
        >
          {state === "done" ? <Icon icon={Tick02Icon} size={12} /> : number}
        </span>
        {label}
        {hint ? (
          <Hint focusable text={hint}>
            <span className="inline-flex text-muted-foreground/60">
              <Icon icon={InformationCircleIcon} size={14} />
            </span>
          </Hint>
        ) : null}
      </p>
    </li>
  );
}

function MiniTerminal({ command }: { command: string }) {
  return (
    <div className="w-full overflow-hidden rounded-lg bg-card shadow-sm">
      <WindowDots />
      <code className="block truncate px-2.5 pt-0.5 pb-2 text-[12px] text-foreground">
        <span className="text-muted-foreground">$ </span>
        {command}
      </code>
    </div>
  );
}

function MiniWindow({ children }: { children: ReactNode }) {
  return (
    <div className="w-3/4 overflow-hidden rounded-lg bg-card shadow-sm max-sm:w-full">
      <WindowDots />
      <div className="flex flex-col items-center gap-1.5 px-2 pt-0.5 pb-2.5">
        {children}
      </div>
    </div>
  );
}

function WindowDots() {
  return (
    <span aria-hidden className="flex h-4 items-center gap-1 px-2">
      <span className="size-1.5 rounded-full bg-border-hover" />
      <span className="size-1.5 rounded-full bg-border-hover" />
      <span className="size-1.5 rounded-full bg-border-hover" />
    </span>
  );
}

function StepTick() {
  return (
    <span className="flex size-3.5 items-center justify-center rounded-full bg-app-success text-white">
      <Icon icon={Tick02Icon} size={10} />
    </span>
  );
}

/** A command with its copy button; `onCopy` lets a step start waiting. */
export function CommandLine({
  command,
  onCopy,
}: {
  command: string;
  onCopy?: () => void;
}) {
  const commandRef = useRef<HTMLElement>(null);
  return (
    <div
      className="mt-2 flex min-w-0 items-center gap-2 rounded-lg bg-muted px-3 py-1.5"
      onClickCapture={onCopy}
    >
      <code
        className="workspace-scrollbar min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs text-foreground"
        ref={commandRef}
      >
        {command}
      </code>
      <CopyValueButton selectionTargetRef={commandRef} value={command} />
    </div>
  );
}
