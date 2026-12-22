import {
  Cursor01Icon,
  CommandLineIcon,
  SquareLock02Icon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { DetailBlock, FullCallBlock } from "./approval-card-parts";
import { cardsMessages } from "./cards.messages";
import { ApprovalDetails, ApprovalFooter } from "./approval-card";
import { decisionCardHeading } from "./card-prompts";
import { CardBox, CardHeader } from "./card-shell";
import { useCardDecision } from "./use-card-decision";
import type {
  DecisionMessageCard,
  RoomMessageCardProps,
} from "./room-message-card-contract";

type RuntimePermissionView = NonNullable<
  DecisionMessageCard["runtime_permission"]
>;

export function RuntimePermissionDecision(props: RoomMessageCardProps) {
  const t = useT();
  const decision = useCardDecision(props);
  const { card, owner, submit } = decision;
  const [open, setOpen] = useState(false);
  const permission = card.runtime_permission;
  if (!permission) return null;
  const app = permission.computer_app;
  const detail = permissionDetail(permission);
  const title =
    app?.app_name ||
    app?.bundle_id ||
    (permission.title?.trim() && permission.title.trim() !== card.title.trim()
      ? permission.title.trim()
      : permission.tool);

  const pending = card.status === "pending";
  const scope = card.answer?.approval_scope;
  const rationale = permission.rationale?.trim();
  const command =
    !permission.patch && permission.kind !== "gui"
      ? extractShellCommand(permission.input)
      : undefined;
  const screenshot = permission.screenshot ? (
    <PermissionScreenshot
      canSee={owner}
      ownerName={card.decision_owner.display_name}
      screenshot={permission.screenshot}
    />
  ) : null;
  return (
    <CardBox
      wide={open}
      label={t(cardsMessages.labelPermissionRequest)}
      context={
        <CardHeader
          badge={
            app ? (
              <span className="card-hero-badge">
                {t(cardsMessages.windowOnlyCapture)}
              </span>
            ) : undefined
          }
          icon={
            <Icon
              icon={permission.kind === "gui" ? Cursor01Icon : CommandLineIcon}
              size={19}
            />
          }
          iconVariant="system"
          title={decisionCardHeading(card, t)}
        />
      }
    >
      <ApprovalDetails
        open={open}
        onOpenChange={setOpen}
        title={
          permission.patch
            ? t(open ? cardsMessages.hideChanges : cardsMessages.viewChanges)
            : title
        }
        detail={
          app?.bundle_id ??
          (detail === title || permission.patch || command ? undefined : detail)
        }
        preview={
          permission.patch ? (
            <DiffBlock patch={permission.patch} compactLabel={title} />
          ) : command ? (
            <span className="card-inset card-command-strip mt-1 block">
              <span aria-hidden="true" className="card-command-prompt">
                $
              </span>
              <span className="min-w-0 truncate">{command}</span>
            </span>
          ) : null
        }
      >
        {!pending ? screenshot : null}
        <RuntimePermissionDecisionView view={permission} />
      </ApprovalDetails>
      {pending && screenshot ? (
        <div className="pt-2 pb-1">{screenshot}</div>
      ) : null}
      {rationale ? (
        <p className="pt-2 text-xs leading-[18px] text-app-muted [overflow-wrap:anywhere]">
          {rationale}
        </p>
      ) : null}
      <ApprovalFooter
        decision={decision}
        reasonMode={app ? "none" : "optional"}
        approvalScope={app ? "task" : undefined}
        remember={
          app?.can_remember
            ? {
                approveLabel: t(cardsMessages.alwaysAllow),
                label: t(cardsMessages.alwaysAllowApp, {
                  app: app.app_name || app.bundle_id,
                }),
                onApprove: () =>
                  void submit({ decision: "approve", approvalScope: "always" }),
              }
            : undefined
        }
        words={{
          approve: app
            ? cardsMessages.allowForThisTask
            : cardsMessages.allowOnce,
          approved:
            scope === "always"
              ? cardsMessages.alwaysAllowed
              : app && scope === "task"
                ? cardsMessages.allowedForThisTask
                : cardsMessages.allowedOnce,
          deny: cardsMessages.dontAllow,
          denied: cardsMessages.notAllowed,
          running: cardsMessages.running,
        }}
      />
    </CardBox>
  );
}

function permissionDetail(view: RuntimePermissionView) {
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

/** Extracts a concise single-line shell command for the collapsed inset strip. */
function extractShellCommand(input?: string): string | undefined {
  const trimmed = (input ?? "").trim();
  if (!trimmed) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      parsed &&
      typeof parsed === "object" &&
      "command" in parsed &&
      typeof (parsed as { command?: unknown }).command === "string"
    ) {
      const cmd = (parsed as { command: string }).command.trim();
      if (cmd && !cmd.includes("\n") && !cmd.startsWith("***")) return cmd;
    }
    return undefined;
  } catch {
    if (!trimmed.includes("\n") && !trimmed.startsWith("{")) return trimmed;
    return undefined;
  }
}

/**
 * The full Runtime tool call waiting for approval: the call, and the diff,
 * script, or page element it acts on. The judge's reason reads in the card's
 * prompt and the screen before a GUI action shows on its own.
 */
function RuntimePermissionDecisionView({
  view,
}: {
  view: RuntimePermissionView;
}) {
  return (
    <>
      <FullCallBlock input={view.input} tool={view.tool} />
      {view.patch ? <DiffBlock patch={view.patch} /> : null}
      {view.script ? <ScriptBlock script={view.script} /> : null}
      {view.page ? <PageBlock page={view.page} /> : null}
    </>
  );
}

/**
 * The screen the host captured before a GUI action, target marked. TeamHub
 * serves it to the decision owner only, so everyone else sees a note.
 */
function PermissionScreenshot({
  canSee,
  ownerName,
  screenshot,
}: {
  canSee: boolean;
  ownerName: string;
  screenshot: NonNullable<RuntimePermissionView["screenshot"]>;
}) {
  const t = useT();
  const [failed, setFailed] = useState(false);
  if (!canSee || failed) {
    return (
      <p className="flex items-center gap-1.5 rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">
        <Icon className="shrink-0" icon={SquareLock02Icon} size={14} />
        {canSee
          ? t(cardsMessages.screenshotUnavailable)
          : t(cardsMessages.screenshotOwnerOnly, { name: ownerName })}
      </p>
    );
  }
  return (
    <figure className="m-0 overflow-hidden rounded-lg border border-app-border bg-app-surface">
      <img
        alt={t(cardsMessages.screenshotAlt)}
        className="block h-auto w-full"
        height={screenshot.height}
        loading="lazy"
        onError={() => setFailed(true)}
        src={screenshot.url}
        width={screenshot.width}
      />
      <figcaption className="bg-app-surface-soft px-3 py-1.5 text-xs text-app-muted">
        {t(cardsMessages.screenshotCaption)}
      </figcaption>
    </figure>
  );
}

/** Keep a short excerpt with the totals. The full view includes every line. */
function DiffBlock({
  patch,
  compactLabel,
}: {
  patch: string;
  compactLabel?: string;
}) {
  const t = useT();
  const lines = patch.split("\n");
  const changes = lines.filter(
    (line) => /^[+-]/.test(line) && !/^(\+\+\+|---)/.test(line),
  );
  const added = changes.filter((line) => line.startsWith("+")).length;
  const removed = changes.length - added;
  if (compactLabel !== undefined) {
    const headers = lines.filter((line) =>
      /^\*\*\* (Update|Add|Delete) File: /.test(line),
    );
    const deletions = new Set(
      headers.filter((line) => line.startsWith("*** Delete File: ")),
    );
    const header =
      headers.length === 1 && !deletions.size ? headers[0] : undefined;
    const excerpt = changes.slice(0, 3);
    const path = header?.slice(header.indexOf(": ") + 2);
    return (
      <span className="card-inset mt-3.5 block font-mono">
        <span className="flex items-center justify-between gap-2">
          {path ? <span className="truncate text-app-ink">{path}</span> : null}
          <span className="truncate">{compactLabel}</span>
          <span className="shrink-0 text-xs">
            +{added} −{removed}
          </span>
        </span>
        {[...deletions].map((line) => (
          <span
            key={line}
            className="block text-app-danger [overflow-wrap:anywhere]"
          >
            {t(cardsMessages.deletedFile, {
              path: line.slice("*** Delete File: ".length),
            })}
          </span>
        ))}
        {excerpt.map((line, index) => (
          <span
            key={`${index}:${line}`}
            className={
              line.startsWith("+")
                ? "block truncate text-app-success"
                : "block truncate text-app-danger"
            }
          >
            {line}
          </span>
        ))}
        {changes.length > excerpt.length ? (
          <span className="mt-1 block font-sans text-xs">
            {t(cardsMessages.moreChangedLines, {
              count: changes.length - excerpt.length,
            })}
          </span>
        ) : null}
      </span>
    );
  }
  return (
    <DetailBlock
      // Line counts keep plain digits, as a diff tool writes them.
      label={t(cardsMessages.diffLabel, {
        added: String(added),
        removed: String(removed),
      })}
    >
      <div className="max-h-80 overflow-auto py-1 font-mono text-xs leading-5">
        {lines.map((line, index) => (
          <div
            className={`min-w-max whitespace-pre px-3 ${diffLineClassName(line)}`}
            key={index}
          >
            {line || " "}
          </div>
        ))}
      </div>
    </DetailBlock>
  );
}

function diffLineClassName(line: string) {
  if (
    line.startsWith("+++") ||
    line.startsWith("---") ||
    line.startsWith("***")
  ) {
    return "text-app-muted";
  }
  if (line.startsWith("@@")) return "bg-app-surface-soft text-app-subtle";
  if (line.startsWith("+"))
    return "bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]";
  if (line.startsWith("-"))
    return "bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]";
  return "text-app-ink";
}

function ScriptBlock({
  script,
}: {
  script: NonNullable<RuntimePermissionView["script"]>;
}) {
  const t = useT();
  const lines = script.body.split("\n");
  return (
    <DetailBlock
      label={
        script.sha256
          ? t(cardsMessages.scriptLabelWithHash, {
              hash: script.sha256.slice(0, 12),
              path: script.path,
            })
          : t(cardsMessages.scriptLabel, { path: script.path })
      }
    >
      <div className="max-h-80 overflow-auto py-1 font-mono text-xs leading-5 text-app-ink">
        {lines.map((line, index) => (
          <div
            className="grid min-w-max grid-cols-[2.25rem_auto] whitespace-pre pr-3"
            key={index}
          >
            <span className="select-none pr-2.5 text-right text-app-subtle">
              {index + 1}
            </span>
            <span>{line || " "}</span>
          </div>
        ))}
      </div>
    </DetailBlock>
  );
}

function PageBlock({
  page,
}: {
  page: NonNullable<RuntimePermissionView["page"]>;
}) {
  const t = useT();
  const element = [
    page.target_role,
    page.target_name && `"${page.target_name}"`,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <DetailBlock label={t(cardsMessages.pageElement)}>
      <dl className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 px-3 py-2 text-xs leading-5">
        <dt className="text-app-muted">{t(cardsMessages.pageUrl)}</dt>
        <dd className="[overflow-wrap:anywhere] font-mono text-app-ink">
          {page.url}
        </dd>
        {page.title ? (
          <>
            <dt className="text-app-muted">{t(cardsMessages.pageTitle)}</dt>
            <dd className="[overflow-wrap:anywhere] text-app-ink">
              {page.title}
            </dd>
          </>
        ) : null}
        {element ? (
          <>
            <dt className="text-app-muted">{t(cardsMessages.pageTarget)}</dt>
            <dd className="[overflow-wrap:anywhere] font-mono text-app-ink">
              {element}
            </dd>
          </>
        ) : null}
      </dl>
    </DetailBlock>
  );
}
