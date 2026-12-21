import {
  Cancel01Icon,
  Clock01Icon,
  ComputerIcon,
  Cursor01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Icon, type IconSvgElement } from "@/components/ui/icon";
import {
  actOnComputerPermission,
  type ComputerPermissionAction,
  computerPermissionsQueryKey,
  computerPermissionsQueryOptions,
  type ComputerPermissionStatus,
} from "@/features/local-computer/computer-permissions-api";
import {
  desktopPermissions,
  type DesktopPermissionStep,
  useDesktopComputer,
} from "@/features/local-computer/desktop-computer";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import {
  CardBox,
  CardButton,
  CardDone,
  CardError,
  CardFlushList,
  CardHeader,
  type ReceiptTone,
} from "./card-shell";
import { cardsMessages } from "./cards.messages";
import type {
  DecisionMessageCard,
  DecisionProps,
} from "./room-message-card-contract";
import { useCardDecision } from "./use-card-decision";

type Subject = ComputerPermissionAction["subject"];
type PermissionId = NonNullable<ComputerPermissionAction["permission"]>;
type Entry =
  ComputerPermissionStatus["subjects"][number]["permissions"][number];
type FinishedState = "granted" | "declined" | "expired";

// The app's name as System Settings lists it, so the owner finds its switch.
const subjectNames: Record<Subject, string> = {
  linger: "Linger",
  computer_use: "CuaDriver",
};
const permissionCopy: Record<
  PermissionId,
  {
    icon: IconSvgElement;
    label: Message<string>;
    purpose: (typeof cardsMessages)[
      | "permissionAccessibilityPurpose"
      | "permissionScreenRecordingPurpose"];
  }
> = {
  accessibility: {
    icon: Cursor01Icon,
    label: cardsMessages.permissionAccessibility,
    purpose: cardsMessages.permissionAccessibilityPurpose,
  },
  screen_recording: {
    icon: ComputerIcon,
    label: cardsMessages.permissionScreenRecording,
    purpose: cardsMessages.permissionScreenRecordingPurpose,
  },
};
const finishedCopy: Record<
  FinishedState,
  { icon: IconSvgElement; text: Message<string>; tone: ReceiptTone }
> = {
  declined: { icon: Cancel01Icon, text: cardsMessages.declined, tone: "muted" },
  expired: { icon: Clock01Icon, text: cardsMessages.expired, tone: "muted" },
  granted: { icon: Tick02Icon, text: cardsMessages.granted, tone: "success" },
};

function finishedState(card: DecisionMessageCard): FinishedState | null {
  if (card.status === "answered") return "granted";
  if (card.status === "denied") return "declined";
  if (card.status === "expired") return "expired";
  return null;
}

/** The one step that moves a permission forward, or none once granted. */
function nextAction(
  subject: Subject,
  entry: Entry,
  settingsOpened: boolean,
): { action: ComputerPermissionAction; label: Message<string> } | undefined {
  if (entry.state === "granted") return undefined;
  if (entry.relaunch_required && subject === "linger")
    return {
      action: { action: "relaunch", subject },
      label: cardsMessages.relaunchLinger,
    };
  // CuaDriver caches its Screen Recording denial. Once the owner has opened
  // its Settings pane, a relaunch is the step that picks up a grant made
  // there.
  if (
    subject === "computer_use" &&
    entry.id === "screen_recording" &&
    entry.state === "denied" &&
    settingsOpened
  )
    return {
      action: { action: "relaunch", subject },
      label: cardsMessages.relaunchCuaDriver,
    };
  if (entry.prompt === "available" && entry.state === "not_determined")
    return {
      action: { action: "prompt", subject, permission: entry.id },
      label: cardsMessages.allow,
    };
  return {
    action: { action: "open_settings", subject, permission: entry.id },
    label: cardsMessages.openSettings,
  };
}

/** The step as the desktop app can take it on its own Mac, if it can. */
function desktopStep(
  action: ComputerPermissionAction,
): DesktopPermissionStep | undefined {
  const { permission } = action;
  if (action.action === "relaunch")
    return action.subject === "linger"
      ? { action: "relaunch", subject: "linger" }
      : undefined;
  if (!permission) return undefined;
  if (action.action === "open_settings")
    return { action: "open_settings", subject: action.subject, permission };
  return action.subject === "linger"
    ? { action: "prompt", subject: "linger", permission }
    : undefined;
}

/**
 * Asks the owner of an Agent's Local Computer to grant macOS privacy
 * permissions, one row per permission with the next step that moves it
 * forward. The steps run on that Mac wherever the owner clicks: the desktop
 * app running the Computer takes its own steps over IPC, and every other page
 * sends them through TeamHub to the Computer's daemon. The owner can decline
 * the request. Only a permission read can confirm that all steps succeeded.
 */
export function ComputerPermissionDecision(
  props: DecisionProps & { tenantId: string },
) {
  const { tenantId } = props;
  const {
    card,
    canDecide,
    submit,
    submitting,
    error: decisionError,
    isCurrent,
  } = useCardDecision(props);
  const view = card.computer_permission;
  const computerId = view?.computer_id ?? "";
  const subject: Subject = view?.subject ?? "linger";
  const requested = view?.permissions ?? [];
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const desktop = useDesktopComputer();
  const [error, setError] = useState("");
  // Opening CuaDriver's Settings pane only makes sense once; after it, the
  // useful step is the relaunch that sees the grant the owner made.
  const [settingsOpened, setSettingsOpened] = useState(false);
  const local =
    Boolean(computerId) && desktop?.status?.computerId === computerId;
  const state = finishedState(card);
  const finished = state && finishedCopy[state];
  const interactive = canDecide && Boolean(computerId);

  // Each read also lets TeamHub settle the card, so it polls on every page.
  const status = useQuery({
    ...computerPermissionsQueryOptions(client, tenantId, computerId, true),
    enabled: interactive,
  });
  const act = useMutation({
    mutationFn: async (action: ComputerPermissionAction) => {
      const ipc = local ? desktopPermissions() : undefined;
      const step = ipc ? desktopStep(action) : undefined;
      if (!ipc || !step)
        return actOnComputerPermission(client, tenantId, computerId, action);
      await ipc.act(step);
      return undefined;
    },
    onError: (cause) =>
      setError(
        cause instanceof Error
          ? cause.message
          : translate(cardsMessages.stepDidNotRun),
      ),
    onMutate: () => setError(""),
    onSuccess: (next, action) => {
      if (
        action.action === "open_settings" &&
        action.subject === "computer_use" &&
        action.permission === "screen_recording"
      )
        setSettingsOpened(true);
      // A relaunch is the end of that Settings detour: if it did not pick up
      // the grant, the owner can open the pane again.
      if (action.action === "relaunch" && action.subject === "computer_use")
        setSettingsOpened(false);
      const key = computerPermissionsQueryKey(tenantId, computerId);
      if (next) queryClient.setQueryData(key, next);
      else void queryClient.invalidateQueries({ queryKey: key });
    },
  });
  const busy = act.isPending || submitting;

  const offline =
    status.error instanceof TeamHubError &&
    status.error.code === "LOCAL_COMPUTER_OFFLINE";
  const statusError =
    status.error && !offline
      ? status.error instanceof Error
        ? status.error.message
        : t(cardsMessages.permissionsUnreadable)
      : "";

  const liveEntries = interactive
    ? (status.data?.subjects.find((item) => item.subject === subject)
        ?.permissions ?? [])
    : [];
  const rows = requested.map((id) => ({
    id,
    entry: liveEntries.find((entry) => entry.id === id),
  }));
  const name = subjectNames[subject];
  const granted = rows.filter(({ entry }) => entry?.state === "granted").length;
  const showProgress =
    !finished &&
    !status.error &&
    rows.every(({ entry }) => entry !== undefined);

  return (
    <CardBox
      label={t(cardsMessages.labelSystemPermission)}
      role="group"
      context={
        <CardHeader
          badge={
            showProgress ? (
              <span className="card-hero-badge tabular-nums">
                {granted} / {rows.length}
              </span>
            ) : undefined
          }
          icon={
            <img
              alt=""
              src="/card-logos/apple.svg"
              className="card-apple size-[20px]"
            />
          }
          iconVariant="system"
          subtitle={
            view?.reason?.trim()
              ? t(cardsMessages.labelSystemPermission)
              : undefined
          }
          title={view?.reason?.trim() || t(cardsMessages.labelSystemPermission)}
        />
      }
    >
      <CardFlushList className="mt-3">
        {rows.map(({ id, entry }) => {
          const copy = permissionCopy[id];
          const step =
            entry && interactive
              ? nextAction(subject, entry, settingsOpened)
              : undefined;
          const receipt =
            entry?.state === "granted" ? finishedCopy.granted : null;
          return (
            <section
              aria-label={t(copy.label)}
              className="flex min-h-[54px] flex-wrap items-center justify-end gap-2 px-1.5 py-2"
              key={id}
            >
              <div className="flex min-w-0 flex-[1_1_9rem] items-center gap-3">
                <span className="card-permission" data-permission={id}>
                  <Icon icon={copy.icon} size={17} />
                </span>
                <div className="min-w-0">
                  <h4 className="[overflow-wrap:anywhere] text-sm font-semibold text-app-ink">
                    {t(copy.label)}
                  </h4>
                  <p className="[overflow-wrap:anywhere] text-xs text-app-muted">
                    {t(copy.purpose, { name })}
                  </p>
                </div>
              </div>
              {receipt ? (
                <CardDone
                  inline
                  icon={receipt.icon}
                  tone={receipt.tone}
                  text={t(receipt.text)}
                />
              ) : step ? (
                <CardButton
                  disabled={busy}
                  onClick={() => {
                    if (isCurrent()) act.mutate(step.action);
                  }}
                  inline
                  className="min-w-20"
                  tone="subtle"
                >
                  {t(step.label)}
                </CardButton>
              ) : null}
            </section>
          );
        })}
      </CardFlushList>
      {finished ? (
        <CardDone
          icon={finished.icon}
          text={t(finished.text)}
          tone={finished.tone}
        />
      ) : null}
      {interactive ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-app-border pt-3 text-xs">
          <span className="min-w-0 flex-[1_1_9rem] text-app-muted">
            {t(
              offline
                ? cardsMessages.openLingerOnThatMac
                : cardsMessages.permissionHint,
            )}
          </span>
          <CardButton
            data-voice-risk="confirm"
            disabled={busy}
            inline
            onClick={() => {
              setError("");
              void submit({ decision: "deny" });
            }}
            tone="subtle"
          >
            {t(cardsMessages.declineRequest)}
          </CardButton>
        </div>
      ) : null}
      {interactive && (error || decisionError || statusError) ? (
        <div className="mt-1.5">
          <CardError>{error || decisionError || statusError}</CardError>
        </div>
      ) : null}
    </CardBox>
  );
}
