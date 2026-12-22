import DOMPurify from "dompurify";
import {
  ArrowRight01Icon,
  ArrowDown01Icon,
  Attachment01Icon,
} from "@hugeicons/core-free-icons";
import { Fragment, useId, useMemo, useState } from "react";

import { AutoHeight } from "@/components/ui/auto-height";
import { Icon } from "@/components/ui/icon";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { MessageMarkdown } from "../chat/message-markdown";
import { ConnectedAppIcon } from "./connected-app-identity";
import { connectedAppDisplayName } from "./connected-app-names";
import {
  CardRowDetails,
  FullCallBlock,
  MailCardHeader,
} from "./approval-card-parts";
import { cardsMessages } from "./cards.messages";
import { ApprovalDetails, ApprovalFooter } from "./approval-card";
import { decisionCardHeading } from "./card-prompts";
import { CardBox, CardHeader } from "./card-shell";
import { useCardDecision } from "./use-card-decision";
import type {
  DecisionMessageCard,
  RoomMessageCardProps,
} from "./room-message-card-contract";
import { SlackMrkdwn } from "./slack-mrkdwn";

type ConnectorWriteView = NonNullable<DecisionMessageCard["connector_write"]>;
type ConnectorWriteMessage = NonNullable<ConnectorWriteView["message"]>;
type ConnectorWriteField = NonNullable<ConnectorWriteView["fields"]>[number];

export function ConnectorWriteDecision(props: RoomMessageCardProps) {
  const t = useT();
  const decision = useCardDecision(props);
  const { card, submit } = decision;
  const [open, setOpen] = useState(false);
  const write = card.connector_write;
  if (!write) return null;
  const email =
    write.kind === "message" &&
    (write.app === "gmail" ||
      write.app === "outlook" ||
      write.app === "feishu_mail")
      ? write.message
      : undefined;

  const app = connectedAppDisplayName(write.app);
  const operation = write.title?.trim();
  const recipients = write.message?.to?.join(", ");
  const subject = write.message?.subject?.trim();
  const field = write.fields?.[0];

  const caption =
    operation && operation !== card.title.trim()
      ? [app, operation].join(" · ")
      : app;
  const accountDetail = [write.account.trim(), recipients, subject]
    .filter(Boolean)
    .join(" · ");

  return (
    <CardBox
      wide={open}
      label={t(cardsMessages.labelConfirmationRequest)}
      context={
        email ? undefined : (
          <CardHeader
            icon={
              <ConnectedAppIcon
                appKey={write.app}
                size={22}
                className="size-[22px] shrink-0 object-contain"
              />
            }
            iconVariant="brand"
            subtitle={caption}
            title={decisionCardHeading(card, t)}
          />
        )
      }
    >
      {email ? (
        <EmailDecisionView
          account={write.account}
          appKey={write.app}
          message={email}
          open={open}
          onOpenChange={setOpen}
        />
      ) : (
        <ApprovalDetails
          open={open}
          onOpenChange={setOpen}
          detail={accountDetail}
          title={
            operation === card.title.trim()
              ? write.tool
              : t(cardsMessages.operationDetails)
          }
          preview={
            field ? (
              <span className="card-inset mt-1 flex items-center gap-2.5">
                <span className="min-w-0 text-app-muted">{field.label}</span>
                <Icon
                  icon={ArrowRight01Icon}
                  className="shrink-0 text-app-muted"
                  size={14}
                />
                <span className="min-w-0 line-clamp-2 font-semibold text-app-ink">
                  {field.value}
                </span>
                {write.fields && write.fields.length > 1 ? (
                  <span className="ml-auto shrink-0 text-xs text-app-muted">
                    +{write.fields.length - 1}
                  </span>
                ) : null}
              </span>
            ) : null
          }
        >
          <ConnectorWriteDecisionView view={write} />
        </ApprovalDetails>
      )}
      <ApprovalFooter
        decision={decision}
        reasonMode={email ? "none" : "optional"}
        remember={
          !email && write.can_remember
            ? {
                label: t(cardsMessages.alwaysAllowApp, { app }),
                onApprove: () =>
                  void submit({ decision: "approve", remember: true }),
              }
            : undefined
        }
        words={
          write.kind === "message"
            ? {
                approve: cardsMessages.approveSend,
                approveRisk: "never",
                approved: cardsMessages.sent,
                deny: cardsMessages.dontSend,
                denyRisk: "never",
                denied: cardsMessages.notSent,
                running: cardsMessages.sending,
              }
            : {
                approve:
                  write.kind === "change"
                    ? cardsMessages.approveChange
                    : cardsMessages.approve,
                approveRisk: "confirm",
                approved: cardsMessages.done,
                deny: cardsMessages.deny,
                denyRisk: "confirm",
                denied: cardsMessages.denied,
                running: cardsMessages.running,
              }
        }
      />
    </CardBox>
  );
}

/** Email headers replace the compact recipient line when the preview opens. */
function EmailDecisionView({
  account,
  appKey,
  message,
  open,
  onOpenChange,
}: {
  account: string;
  appKey: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  message: ConnectorWriteMessage;
}) {
  const t = useT();
  const previewId = useId();
  const subjectText = message.subject?.trim() || t(cardsMessages.noSubject);
  const recipientLine = message.to?.length
    ? t(cardsMessages.emailToLine, {
        recipients: message.to.map(displayEmailAddress).join(", "),
      })
    : undefined;
  return (
    <>
      <MailCardHeader
        appKey={appKey}
        readOnly
        subtitle={
          recipientLine ? (
            <AutoHeight open={!open}>
              <button
                type="button"
                className="block w-full min-w-0 truncate text-left text-[12.5px] text-app-muted hover:text-app-ink"
                aria-controls={previewId}
                aria-expanded={open}
                onClick={() => onOpenChange(true)}
                title={recipientLine}
              >
                {recipientLine}
              </button>
            </AutoHeight>
          ) : undefined
        }
        title={
          <h3 className="min-w-0">
            <button
              aria-controls={previewId}
              aria-expanded={open}
              className="flex w-full min-w-0 items-center gap-1.5 rounded-lg text-left"
              onClick={() => onOpenChange(!open)}
              title={!open ? subjectText : undefined}
              type="button"
            >
              <span
                className={cn("card-title min-w-0 flex-1", !open && "truncate")}
              >
                {subjectText}
              </span>
              <Icon
                className={cn(
                  "shrink-0 text-app-muted transition-transform duration-(--chat-resize-duration) ease-(--app-out-quint) motion-reduce:transition-none",
                  open && "rotate-180",
                )}
                icon={ArrowDown01Icon}
                size={13}
              />
            </button>
          </h3>
        }
      />
      {!open && message.format === "text" && message.body.trim() ? (
        <p className="mt-3.5 line-clamp-3 whitespace-pre-wrap border-t border-app-border pt-3.5 text-[13.5px] leading-[1.55] text-app-ink [overflow-wrap:anywhere]">
          {message.body}
        </p>
      ) : null}
      <div id={previewId}>
        <CardRowDetails open={open}>
          <MessagePreview emailFrom={account} message={message} />
        </CardRowDetails>
      </div>
    </>
  );
}

function displayEmailAddress(address: string) {
  return address.trim().replace(/^<([^<>]+)>$/, "$1");
}

/**
 * The full view of one connected app write that TeamHub holds: the message or
 * changed fields for a tool with its own layout, and otherwise the full call,
 * which is then all there is to see. The app and account it acts as read in
 * the card's summary row.
 */
function ConnectorWriteDecisionView({ view }: { view: ConnectorWriteView }) {
  const fields = view.fields?.length ? view.fields : undefined;
  return (
    <>
      {view.message ? <MessagePreview message={view.message} /> : null}
      {fields ? <ChangeFields fields={fields} /> : null}
      {!view.message && !fields ? (
        <FullCallBlock input={view.input} tool={view.tool} />
      ) : null}
    </>
  );
}

/** The message exactly as it will be sent: headers, body, attachments. */
function MessagePreview({
  emailFrom,
  message,
}: {
  emailFrom?: string;
  message: ConnectorWriteMessage;
}) {
  const t = useT();
  const email = emailFrom !== undefined;
  function recipients(addresses?: string[]) {
    return (email ? addresses?.map(displayEmailAddress) : addresses)?.join(
      ", ",
    );
  }
  const rows: [Message<string>, string | undefined][] = [
    [
      cardsMessages.emailFrom,
      emailFrom === undefined ? undefined : displayEmailAddress(emailFrom),
    ],
    [cardsMessages.emailTo, recipients(message.to)],
    [
      cardsMessages.emailCc,
      recipients(message.cc) || (email ? t(cardsMessages.none) : undefined),
    ],
    [cardsMessages.emailBcc, recipients(message.bcc)],
    [cardsMessages.emailSubject, email ? undefined : message.subject],
    [cardsMessages.messageWhere, message.destination],
  ];
  const shown = rows.filter((row): row is [Message<string>, string] =>
    Boolean(row[1]),
  );
  return (
    <section
      aria-label={t(cardsMessages.messagePreview)}
      className={cn(
        email
          ? "mt-2 border-t border-app-border pt-2"
          : "overflow-hidden rounded-[11px] border border-app-border bg-app-surface",
      )}
    >
      {shown.length ? (
        <dl
          className={cn(
            email
              ? "text-[13px]"
              : "grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 px-3 py-2 text-xs leading-5",
          )}
        >
          {shown.map(([label, value]) => (
            <div
              className={
                email
                  ? "grid grid-cols-[3rem_minmax(0,1fr)] gap-x-3 py-2"
                  : "contents"
              }
              key={label.id}
            >
              <dt className="text-app-muted">{t(label)}</dt>
              <dd
                className={`[overflow-wrap:anywhere] text-app-ink ${label === cardsMessages.emailSubject ? "font-semibold" : ""}`}
              >
                {value}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {message.body.trim() ? (
        <MessageBody
          body={message.body}
          expanded={email}
          format={message.format}
        />
      ) : (
        <p className="px-3 py-2.5 text-xs text-app-muted">
          {t(cardsMessages.noMessageText)}
        </p>
      )}
      {message.attachments?.length ? (
        <ul
          aria-label={t(cardsMessages.attachments)}
          className="flex flex-wrap gap-1.5 px-3 py-2"
        >
          {message.attachments.map((name, index) => (
            <li
              className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-app-border bg-app-surface-soft px-2 py-0.5 text-xs text-app-body"
              key={`${index}:${name}`}
            >
              <Icon
                className="shrink-0 text-app-muted"
                icon={Attachment01Icon}
                size={12}
              />
              <span className="truncate">{name}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function MessageBody({
  body,
  expanded = false,
  format,
}: {
  body: string;
  expanded?: boolean;
  format: ConnectorWriteMessage["format"];
}) {
  if (format === "html")
    return <HtmlMessageBody expanded={expanded} html={body} />;
  return (
    <div
      className={expanded ? "py-3" : "max-h-80 overflow-auto px-3 py-2.5"}
      data-testid="message-body"
    >
      {format === "markdown" ? (
        <MessageMarkdown authorKind="agent" body={body} readOnlyReferences />
      ) : format === "mrkdwn" ? (
        <SlackMrkdwn text={body} />
      ) : (
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere] text-sm leading-6 text-app-ink">
          {body}
        </p>
      )}
    </div>
  );
}

const htmlBodyMinHeight = 48;
const htmlBodyMaxHeight = 320;

/**
 * An HTML email in its own sandboxed document, so its styles stay inside the
 * preview. Nothing in it runs or loads: DOMPurify strips scripts, the
 * sandbox has no allow-scripts, and the policy blocks remote resources. The
 * frame grows with an expanded email; compact message previews cap its height.
 */
function HtmlMessageBody({
  expanded,
  html,
}: {
  expanded: boolean;
  html: string;
}) {
  const t = useT();
  const [height, setHeight] = useState(120);
  const source = useMemo(
    () => htmlEmailDocument(html, expanded),
    [html, expanded],
  );
  return (
    <iframe
      className="block w-full border-0 bg-white"
      onLoad={(event) => {
        const root = event.currentTarget.contentDocument?.documentElement;
        if (!root) return;
        setHeight(
          Math.min(
            Math.max(root.scrollHeight, htmlBodyMinHeight),
            expanded ? Infinity : htmlBodyMaxHeight,
          ),
        );
      }}
      // Same origin only lets the card measure the email; without
      // allow-scripts nothing inside can use it. Links open a new tab.
      sandbox="allow-popups allow-popups-to-escape-sandbox allow-same-origin"
      srcDoc={source}
      style={{ height }}
      title={t(cardsMessages.messageBody)}
    />
  );
}

function htmlEmailDocument(html: string, expanded: boolean) {
  const root = DOMPurify.sanitize(html, {
    RETURN_DOM: true,
    WHOLE_DOCUMENT: true,
  }) as HTMLElement;
  const owner = root.ownerDocument;
  let head = root.querySelector("head");
  if (!head) {
    head = owner.createElement("head");
    root.prepend(head);
  }
  const policy = owner.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content =
    "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:";
  const charset = owner.createElement("meta");
  charset.setAttribute("charset", "utf-8");
  // The email's own styles come later and win.
  const base = owner.createElement("style");
  base.textContent = `html{color-scheme:light}body{margin:0;padding:${expanded ? "16px 0" : "10px 12px"};background:#fff;color:#202020;font:14px/1.5 Inter,system-ui,sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}`;
  head.prepend(charset, policy, base);
  for (const link of root.querySelectorAll("a[href]")) {
    link.setAttribute("target", "_blank");
    link.setAttribute("rel", "noopener noreferrer");
  }
  return `<!doctype html>${root.outerHTML}`;
}

/** A change's target and key values; multi-line values keep their lines. */
function ChangeFields({ fields }: { fields: ConnectorWriteField[] }) {
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 rounded-[11px] border border-app-border bg-app-surface px-3 py-2 text-xs leading-5">
      {fields.map((field, index) => (
        <Fragment key={`${index}:${field.label}`}>
          <dt className="text-app-muted">{field.label}</dt>
          <dd className="min-w-0 text-app-ink">
            {field.value.includes("\n") ? (
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-app-surface-soft px-2 py-1.5 font-mono [overflow-wrap:anywhere]">
                {field.value}
              </pre>
            ) : (
              <span className="[overflow-wrap:anywhere]">{field.value}</span>
            )}
          </dd>
        </Fragment>
      ))}
    </dl>
  );
}
