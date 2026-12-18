import {
  AiBrain01Icon,
  AlertCircleIcon,
  Cancel01Icon,
  Clock01Icon,
  CommandLineIcon,
  Cursor01Icon,
  HelpCircleIcon,
  Loading03Icon,
  Tick02Icon,
  ArrowRight01Icon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";
import { lazy, type ReactNode, Suspense, useState } from "react";

import { cn } from "@/lib/cn";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import type { VoiceRisk } from "@/features/rooms/chat/voice-mode/voice-ui-bridge";
import {
  formatLocale,
  type Translate,
  type Translation,
} from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";
import { formatDateTime } from "@/lib/date-format";

import {
  CardRowDetails,
  DecisionActions,
  MailCardContext,
} from "./approval-card-parts";
import { decisionCardHeading } from "./card-prompts";
import {
  CardActions,
  CardBox,
  CardContext,
  CardDone,
  CardError,
  type ReceiptTone,
} from "./card-shell";
import { cardsMessages } from "./cards.messages";
import { ConnectedAppIcon } from "./connected-app-identity";
import { connectedAppDisplayName } from "./connected-app-names";
import { AgentChangeDecisionView } from "./decision-agent-change-view";
import {
  ConnectorWriteDecisionView,
  EmailDecisionView,
} from "./decision-connector-write-view";
import {
  OpenCreatedRoomLink,
  RoomCreationDecisionView,
} from "./decision-room-creation-view";
import {
  DiffBlock,
  PermissionScreenshot,
  RuntimePermissionDecisionView,
} from "./decision-runtime-permission-view";
import {
  decisionFields,
  knownRoomMessageCard,
  type DecisionMessageCard,
  type RoomMessageCardProps,
} from "./room-message-card-contract";
import { useCardDecision } from "./use-card-decision";

const QuestionDecision = lazy(async () => {
  const module = await import("./decision-question-view");
  return { default: module.QuestionDecision };
});
const ProfileSetupDecision = lazy(async () => {
  const module = await import("./decision-profile-setup-view");
  return { default: module.ProfileSetupDecision };
});
const ConnectionAuthDecision = lazy(async () => {
  const module = await import("./decision-connection-auth-view");
  return { default: module.ConnectionAuthDecision };
});
const ProviderKeyDecision = lazy(async () => {
  const module = await import("./decision-provider-key-view");
  return { default: module.ProviderKeyDecision };
});
const SearchKeyDecision = lazy(async () => {
  const module = await import("./decision-search-key-view");
  return { default: module.SearchKeyDecision };
});
const BrowserConnectionDecision = lazy(async () => {
  const module = await import("./decision-browser-connection-view");
  return { default: module.BrowserConnectionDecision };
});
const ComputerPermissionDecision = lazy(async () => {
  const module = await import("./decision-computer-permission-view");
  return { default: module.ComputerPermissionDecision };
});
const WebSiteAuthDecision = lazy(async () => {
  const module = await import("./decision-web-site-auth-view");
  return { default: module.WebSiteAuthDecision };
});

type DecisionState =
  | "pending"
  | "approved"
  | "used"
  | "running"
  | "done"
  | "failed"
  | "unknown"
  | "denied"
  | "expired";

const views = {
  question: QuestionDecision,
  profile_setup: ProfileSetupDecision,
  connection_auth: ConnectionAuthDecision,
  provider_key: ProviderKeyDecision,
  search_key: SearchKeyDecision,
  browser_connection: BrowserConnectionDecision,
  computer_permission: ComputerPermissionDecision,
  web_site_auth: WebSiteAuthDecision,
  agent_change: ApprovalDecision,
  connector_write: ApprovalDecision,
  room_creation: ApprovalDecision,
  runtime_permission: ApprovalDecision,
};

export function DecisionCard(props: RoomMessageCardProps) {
  const card = knownRoomMessageCard(props.card);
  if (!card) return null;
  const View = views[decisionFields[card.kind]];
  return (
    <Suspense key={card.decision_id} fallback={null}>
      <View {...props} card={card} />
    </Suspense>
  );
}

function ApprovalDecision(props: RoomMessageCardProps) {
  const { actorDisplayNames, tenantId } = props;
  const translation = useTranslation();
  const { t } = translation;
  const {
    card,
    owner,
    canDecide,
    submit,
    submitting,
    error: decisionError,
  } = useCardDecision(props);
  const [open, setOpen] = useState(false);
  const state = decisionState(card);
  const roomCreation = card.kind === "room_creation";
  const write = card.connector_write;
  const computerApp = card.runtime_permission?.computer_app;
  const email =
    write?.kind === "message" &&
    (write.app === "gmail" ||
      write.app === "outlook" ||
      write.app === "feishu_mail")
      ? write.message
      : undefined;

  const label = t(
    card.kind === "runtime_permission"
      ? cardsMessages.labelPermissionRequest
      : roomCreation
        ? cardsMessages.labelRoomCreation
        : cardsMessages.labelConfirmationRequest,
  );
  const remember =
    !email && write?.can_remember
      ? {
          label: t(cardsMessages.alwaysAllowApp, {
            app: connectedAppDisplayName(write.app),
          }),
          onApprove: () => void submit({ decision: "approve", remember: true }),
        }
      : computerApp?.can_remember
        ? {
            label: t(cardsMessages.alwaysAllowApp, {
              app: computerApp.app_name || computerApp.bundle_id,
            }),
            onApprove: () =>
              void submit({ decision: "approve", approvalScope: "always" }),
          }
        : undefined;
  const words = approvalWords(card);
  const summary = approvalSummary(card, t);
  const done = doneLine(state, card, words, translation);
  const screenshot = card.runtime_permission?.screenshot ? (
    <PermissionScreenshot
      canSee={owner}
      ownerName={card.decision_owner.display_name}
      screenshot={card.runtime_permission.screenshot}
    />
  ) : null;

  return (
    <CardBox
      wide={open}
      context={
        email && write ? (
          <MailCardContext
            app={connectedAppDisplayName(write.app)}
            appKey={write.app}
            mode="approval"
            readOnly
          />
        ) : (
          <CardContext>
            {summary.icon}
            <span className="[overflow-wrap:anywhere]">{summary.caption}</span>
          </CardContext>
        )
      }
      heading={email ? undefined : decisionCardHeading(card, t)}
      label={label}
    >
      {email ? (
        <EmailDecisionView
          account={write?.account ?? ""}
          message={email}
          open={open}
          onOpenChange={setOpen}
        />
      ) : card.room_creation ? (
        <RoomCreationDecisionView
          actorDisplayNames={actorDisplayNames}
          view={card.room_creation}
        />
      ) : null}
      {/* Why the review stopped the call: what a person weighs before
            allowing it, so it stays in view. */}
      {computerApp ? (
        <div className="mb-4 flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
            {t(cardsMessages.windowOnlyCapture)}
          </span>
        </div>
      ) : null}
      {card.runtime_permission?.rationale?.trim() ? (
        <p className="-mt-1.5 text-sm text-app-muted [overflow-wrap:anywhere]">
          {card.runtime_permission.rationale}
        </p>
      ) : null}
      {!email && !card.room_creation ? (
        <button
          type="button"
          aria-expanded={open}
          data-voice-close={open ? "" : undefined}
          onClick={() => setOpen((current) => !current)}
          className="block w-full rounded-lg text-left text-sm text-app-muted [overflow-wrap:anywhere] hover:text-app-ink"
        >
          {summary.detail ? (
            <span className="block">{summary.detail}</span>
          ) : null}
          {!open ? summary.preview : null}
          <span
            className={cn(
              "flex items-center gap-1 text-xs",
              Boolean(
                summary.detail ||
                summary.preview ||
                card.runtime_permission?.rationale,
              ) && "mt-3",
            )}
          >
            <Icon
              className={cn("shrink-0", open && "rotate-90")}
              icon={ArrowRight01Icon}
              size={14}
            />
            {card.runtime_permission?.patch
              ? t(open ? cardsMessages.hideChanges : cardsMessages.viewChanges)
              : summary.title}
          </span>
        </button>
      ) : null}
      <CardRowDetails open={!email && open}>
        {state === "pending" ? null : screenshot}
        {card.connector_write ? (
          <ConnectorWriteDecisionView view={card.connector_write} />
        ) : null}
        {card.agent_change ? (
          <AgentChangeDecisionView view={card.agent_change} />
        ) : null}
        {card.runtime_permission ? (
          <RuntimePermissionDecisionView view={card.runtime_permission} />
        ) : null}
      </CardRowDetails>
      {state === "pending" && screenshot ? (
        <div className="pb-2">{screenshot}</div>
      ) : null}
      {canDecide ? (
        <CardActions>
          <DecisionActions
            reasonMode={
              roomCreation
                ? "required"
                : email || computerApp
                  ? "none"
                  : "optional"
            }
            remember={remember}
            approveLabel={t(words.approve)}
            approveRisk={words.approveRisk}
            denyLabel={t(words.deny)}
            denyRisk={words.denyRisk}
            disabled={submitting}
            onApprove={() =>
              void submit({
                decision: "approve",
                feedback: undefined,
                approvalScope: computerApp ? "task" : undefined,
              })
            }
            onDeny={(reason) =>
              void submit({ decision: "deny", feedback: reason || undefined })
            }
          />
        </CardActions>
      ) : done ? (
        <div className="flex min-w-0 items-center justify-between gap-2">
          <CardDone icon={done.icon} text={done.text} tone={done.tone} />
          {card.room_creation?.created_room_id ? (
            <div className="shrink-0 pr-2 pb-1">
              <OpenCreatedRoomLink
                roomId={card.room_creation.created_room_id}
                tenantId={tenantId}
              />
            </div>
          ) : null}
        </div>
      ) : null}
      {decisionError ? <CardError>{decisionError}</CardError> : null}
    </CardBox>
  );
}

function decisionState(card: DecisionMessageCard): DecisionState {
  if (card.kind === "runtime_permission") {
    if (card.status === "consumed") return "used";
    if (card.status === "approved") return "approved";
  }
  switch (card.status) {
    case "approved":
    case "executing":
      return "running";
    case "succeeded":
      return "done";
    case "failed":
    case "unknown":
    case "denied":
    case "expired":
      return card.status;
    default:
      return "pending";
  }
}

interface ApprovalWords {
  approve: Message<string>;
  /** What Voice Mode risks by clicking approve or deny (`data-voice-risk`). */
  approveRisk?: VoiceRisk;
  approved: Message<string>;
  deny: Message<string>;
  denyRisk?: VoiceRisk;
  denied: Message<string>;
  running: Message<string>;
}

/** The buttons and outcomes in the words of what the approval does. */
function approvalWords(card: DecisionMessageCard): ApprovalWords {
  if (card.room_creation)
    return {
      approve: cardsMessages.createRoom,
      approved: cardsMessages.created,
      deny: cardsMessages.dontCreate,
      denied: cardsMessages.notCreated,
      running: cardsMessages.creating,
    };
  if (card.agent_change?.action === "create")
    return {
      approve: cardsMessages.create,
      approved: cardsMessages.created,
      deny: cardsMessages.dontCreate,
      denied: cardsMessages.notCreated,
      running: cardsMessages.creating,
    };
  if (card.agent_change)
    return {
      approve: cardsMessages.apply,
      approved: cardsMessages.applied,
      deny: cardsMessages.dontApply,
      denied: cardsMessages.notApplied,
      running: cardsMessages.applying,
    };
  if (card.runtime_permission?.computer_app)
    return {
      approve: cardsMessages.allowForThisTask,
      approved: cardsMessages.allowedForThisTask,
      deny: cardsMessages.dontAllow,
      denied: cardsMessages.notAllowed,
      running: cardsMessages.running,
    };
  if (card.runtime_permission)
    return {
      approve: cardsMessages.allowOnce,
      approved: cardsMessages.allowedOnce,
      deny: cardsMessages.dontAllow,
      denied: cardsMessages.notAllowed,
      running: cardsMessages.running,
    };
  if (card.connector_write?.kind === "message")
    return {
      approve: cardsMessages.approveSend,
      approveRisk: "never",
      approved: cardsMessages.sent,
      deny: cardsMessages.dontSend,
      denyRisk: "never",
      denied: cardsMessages.notSent,
      running: cardsMessages.sending,
    };
  return {
    approve:
      card.connector_write?.kind === "change"
        ? cardsMessages.approveChange
        : cardsMessages.approve,
    approveRisk: "confirm",
    approved: cardsMessages.done,
    deny: cardsMessages.deny,
    denyRisk: "confirm",
    denied: cardsMessages.denied,
    running: cardsMessages.running,
  };
}

const fieldNames: Record<string, Message<string>> = {
  description: cardsMessages.agentFieldDescription,
  name: cardsMessages.agentFieldName,
  prompt: cardsMessages.agentFieldInstructions,
};

function approvalSummary(
  card: DecisionMessageCard,
  t: Translate,
): {
  caption: string;
  icon: ReactNode;
  title: string;
  detail?: string;
  preview?: ReactNode;
} {
  const write = card.connector_write;
  if (write) {
    const app = connectedAppDisplayName(write.app);
    const operation = write.title?.trim();
    const recipients = write.message?.to?.join(", ");
    const subject = write.message?.subject?.trim();
    const field = write.fields?.[0];
    return {
      caption:
        operation && operation !== card.title.trim()
          ? [app, operation].join(" · ")
          : app,
      icon: (
        <ConnectedAppIcon
          appKey={write.app}
          size={20}
          className="size-5 shrink-0 object-contain"
        />
      ),
      detail: [write.account.trim(), recipients, subject]
        .filter(Boolean)
        .join(" · "),
      title:
        operation === card.title.trim()
          ? write.tool
          : t(cardsMessages.operationDetails),
      preview: field ? (
        <span className="card-inset mt-3.5 flex items-center gap-3">
          <span className="min-w-0">{field.label}</span>
          <Icon icon={ArrowRight01Icon} className="shrink-0" size={15} />
          <span className="min-w-0 line-clamp-2 font-semibold text-app-ink">
            {field.value}
          </span>
          {write.fields && write.fields.length > 1 ? (
            <span className="ml-auto shrink-0">+{write.fields.length - 1}</span>
          ) : null}
        </span>
      ) : undefined,
    };
  }
  const permission = card.runtime_permission;
  if (permission) {
    const app = permission.computer_app;
    const detail = permissionDetail(permission);
    const title =
      app?.app_name ||
      app?.bundle_id ||
      (permission.title === card.title.trim()
        ? permission.tool
        : permission.title);
    return {
      caption: t(cardsMessages.runtimeAccess),
      icon: (
        <Icon
          icon={permission.kind === "gui" ? Cursor01Icon : CommandLineIcon}
          size={17}
        />
      ),
      title,
      detail:
        app?.bundle_id ??
        (detail === title || permission.patch ? undefined : detail),
      preview: permission.patch ? (
        <DiffBlock patch={permission.patch} compactLabel={title} />
      ) : undefined,
    };
  }
  const change = card.agent_change;
  if (change) {
    const create = change.action === "create";
    const description = change.changes.find(
      (item) => item.field === "description",
    )?.after;
    const changed = change.changes.map((item) => {
      const name = fieldNames[item.field];
      return name ? t(name) : item.field;
    });
    return {
      detail: create
        ? description || undefined
        : changed.length
          ? capitalize(changed.join(t(cardsMessages.listSeparator)))
          : undefined,
      icon: <Icon icon={AiBrain01Icon} size={17} />,
      caption: t(cardsMessages.agentChange),
      title: t(
        create ? cardsMessages.agentDetails : cardsMessages.agentChanges,
      ),
    };
  }
  return {
    icon: (
      <Icon
        icon={card.room_creation ? UserGroupIcon : HelpCircleIcon}
        size={17}
      />
    ),
    caption: t(
      card.room_creation
        ? cardsMessages.roomRequest
        : cardsMessages.labelConfirmationRequest,
    ),
    title: t(cardsMessages.operationDetails),
  };
}

function permissionDetail(
  view: NonNullable<DecisionMessageCard["runtime_permission"]>,
) {
  if (view.script) return view.script.path;
  if (view.page) {
    try {
      return new URL(view.page.url).host;
    } catch {
      return view.page.url;
    }
  }
  return view.tool;
}

function capitalize(text: string) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** What takes the buttons' place once the request is no longer waiting. */
function doneLine(
  state: DecisionState,
  card: DecisionMessageCard,
  words: ApprovalWords,
  translation: Translation,
): { icon: IconSvgElement; text: string; tone: ReceiptTone } | null {
  const { t } = translation;
  const isComputerApp =
    card.kind === "runtime_permission" &&
    Boolean(card.runtime_permission?.computer_app);
  const scope = card.answer?.approval_scope;
  const approved = isComputerApp
    ? scope === "always"
      ? t(cardsMessages.alwaysAllowed)
      : scope === "task"
        ? t(cardsMessages.allowedForThisTask)
        : t(cardsMessages.allowedOnce)
    : card.kind === "runtime_permission" && scope === "always"
      ? t(cardsMessages.alwaysAllowed)
      : t(words.approved);
  const outcome = card.outcome?.trim();
  switch (state) {
    case "approved":
      return {
        icon: Tick02Icon,
        text:
          scope === "always"
            ? approved
            : card.expires_at
              ? t(cardsMessages.approvedUntil, {
                  approved,
                  time: formatTime(card.expires_at, translation),
                })
              : approved,
        tone: "success",
      };
    case "used":
      return {
        icon: Tick02Icon,
        text: t(cardsMessages.approvedUsed, { approved }),
        tone: "success",
      };
    case "running":
      return { icon: Loading03Icon, text: t(words.running), tone: "muted" };
    case "done":
      return { icon: Tick02Icon, text: approved, tone: "success" };
    case "failed":
      return {
        icon: AlertCircleIcon,
        text: outcome
          ? t(cardsMessages.failedWithOutcome, { outcome })
          : t(cardsMessages.failed),
        tone: "danger",
      };
    case "unknown":
      return {
        icon: HelpCircleIcon,
        text: outcome
          ? t(cardsMessages.resultUnknownWithOutcome, { outcome })
          : t(cardsMessages.resultUnknown),
        tone: "warning",
      };
    case "denied": {
      const reason = card.answer?.comment?.trim();
      return {
        icon: Cancel01Icon,
        text: reason
          ? t(cardsMessages.deniedWithReason, {
              denied: t(words.denied),
              reason,
            })
          : t(words.denied),
        tone: "muted",
      };
    }
    case "expired":
      return {
        icon:
          card.outcome_code === "withdrawn_by_agent" ||
          card.outcome_code === "stopped_by_user"
            ? Cancel01Icon
            : Clock01Icon,
        text: t(
          card.outcome_code === "withdrawn_by_agent"
            ? cardsMessages.withdrawn
            : card.outcome_code === "stopped_by_user"
              ? cardsMessages.stopped
              : cardsMessages.expired,
        ),
        tone: "muted",
      };
    default:
      return null;
  }
}

const expiryOptions: Intl.DateTimeFormatOptions = {
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  month: "short",
};

/** In the language of the card and the viewer's time zone. */
function formatTime(value: string, translation: Translation) {
  return formatDateTime(
    value,
    expiryOptions,
    formatLocale(translation.language),
  );
}
