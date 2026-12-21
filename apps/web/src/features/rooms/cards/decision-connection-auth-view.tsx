import {
  AlertCircleIcon,
  Cancel01Icon,
  Clock01Icon,
  Loading03Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useRef, useState } from "react";

import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import {
  externalAppsQueryOptions,
  externalConnectionQueryOptions,
  externalConnectionsQueryKey,
  externalConnectionsQueryOptions,
} from "@/features/apps/connected-apps-queries";
import {
  canResumePendingExternalConnection,
  externalConnectionNeedsAttention,
  openPendingExternalConnection,
  reauthorizationConnectUrl,
  startReauthorization,
  usableConnectUrl,
  accountIdentityText,
} from "@/features/apps/connection-state";
import {
  FeishuConnectGuide,
  isFeishuConnectError,
  useFeishuMailSetup,
} from "@/features/apps/feishu-connect-guide";
import { connectorMessages } from "@/features/apps/connectors.messages";
import { openOAuthUrl } from "@/features/apps/oauth-popup";
import type { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubExternalConnection } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ChannelBrandIcon } from "../channel-icon";
import {
  CardActions,
  CardAppHeading,
  CardBox,
  CardButton,
  CardDone,
  CardError,
  CardRememberCheckbox,
  type ReceiptTone,
} from "./card-shell";
import { cardsMessages } from "./cards.messages";
import { ConnectedAppIcon } from "./connected-app-identity";
import { connectedAppDisplayName } from "./connected-app-names";
import type {
  DecisionMessageCard,
  DecisionProps,
} from "./room-message-card-contract";
import { useCardDecision } from "./use-card-decision";

/** The account picker value for a new account; never a connection id. */
const NEW_ACCOUNT = "__new_account__";

/**
 * A connection authorization: the Human picks or connects an account of the
 * app the Agent needs. Approving records their consent to that Connection
 * before OAuth starts; TeamHub settles the card once the Connection is
 * active, and that wakes the Agent. WeChat uses a compact 64px single-row
 * 3-state confirmation bar.
 */
export function ConnectionAuthDecision(props: DecisionProps) {
  const decision = useCardDecision(props);
  const { card, owner } = decision;
  const t = useT();
  const { client } = useTeamHubRuntime();
  const catalog = useQuery(externalAppsQueryOptions(client));
  const appKey = card.connection_auth?.app_key ?? "";
  const appName =
    catalog.data?.apps.find((app) => app.key === appKey)?.display_name ??
    connectedAppDisplayName(appKey);

  if (appKey === "wechat") {
    return (
      <WeChatConnectionBar
        account={card.connection_auth?.account}
        state={
          card.status === "succeeded"
            ? "connected"
            : card.status === "pending" || card.status === "authorizing"
              ? "pending"
              : "timeout"
        }
      />
    );
  }

  if (card.status !== "pending" && card.status !== "authorizing") {
    const result = authorizationResult(card);
    return (
      <ConnectionAuthCard
        appKey={appKey}
        appName={appName}
        card={card}
        done={
          <CardDone
            icon={result.icon}
            text={t(result.text)}
            tone={result.tone}
          />
        }
      />
    );
  }

  return owner ? (
    <ConnectionAuthorizationActions
      appKey={appKey}
      appName={appName}
      decision={decision}
    />
  ) : (
    <ConnectionAuthCard appKey={appKey} appName={appName} card={card} />
  );
}

/** 64px single-row 3-state WeChat confirmation bar (Pending / Connected / Timed out). */
export function WeChatConnectionBar({
  account,
  busy = false,
  onRetry,
  state,
}: {
  account?: string;
  busy?: boolean;
  onRetry?: () => void;
  state: "connected" | "pending" | "timeout";
}) {
  const t = useT();
  const title =
    state === "connected"
      ? account?.trim()
        ? t(cardsMessages.wechatAccountTitle, { account: account.trim() })
        : t(cardsMessages.wechatTitle)
      : state === "timeout"
        ? t(cardsMessages.wechatTimedOutTitle)
        : t(cardsMessages.wechatTitle);
  const subtitle =
    state === "connected"
      ? t(cardsMessages.wechatConnectedHint)
      : state === "timeout"
        ? t(cardsMessages.wechatTimedOutHint)
        : t(cardsMessages.wechatPendingHint);

  return (
    <section
      aria-label={t(cardsMessages.labelAppAuthorization)}
      className={cn(
        "card-wechat-bar",
        state === "connected" && "is-connected",
        state === "timeout" && "is-timeout",
      )}
      data-wechat-state={state}
    >
      <span aria-hidden="true" className="card-wechat-tile">
        <ChannelBrandIcon channel="wechat" size={24} />
      </span>
      <div className="min-w-0 flex-1">
        <h3 className="card-title truncate">{title}</h3>
        <p className="card-subtitle truncate">{subtitle}</p>
      </div>
      {state === "pending" ? (
        <span className="card-wechat-pill is-pending">
          <span aria-hidden="true" className="card-wechat-dot" />
          {t(cardsMessages.wechatPendingBadge)}
        </span>
      ) : state === "connected" ? (
        <span className="card-wechat-pill is-connected">
          <Icon icon={Tick02Icon} size={13} />
          {t(cardsMessages.wechatConnectedBadge)}
        </span>
      ) : (
        <CardButton
          className="px-4"
          disabled={busy}
          inline
          onClick={onRetry}
          tone="subtle"
        >
          {t(cardsMessages.wechatRetry)}
        </CardButton>
      )}
    </section>
  );
}

/** The Agent's ask, then the app, its account capsule, and the actions. */
function ConnectionAuthCard({
  actions,
  actionsLeading,
  appKey,
  appName,
  card,
  children,
  done,
  error,
  guide,
  heading,
  onDismiss,
  dismissDisabled = false,
}: {
  actions?: ReactNode;
  actionsLeading?: ReactNode;
  appKey: string;
  appName: string;
  card: DecisionMessageCard;
  children?: ReactNode;
  done?: ReactNode;
  error?: string;
  /** Steps that replace the error when the Human can fix it themselves. */
  guide?: ReactNode;
  heading?: string;
  onDismiss?: () => void;
  dismissDisabled?: boolean;
}) {
  const t = useT();
  return (
    <CardBox
      context={
        <CardAppHeading
          badge={
            onDismiss ? (
              <button
                aria-label={t(commonMessages.close)}
                className="card-hero-close"
                data-voice-close=""
                disabled={dismissDisabled}
                onClick={onDismiss}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={15} />
              </button>
            ) : undefined
          }
          logo={
            <ConnectedAppIcon
              className="size-[22px] shrink-0 object-contain"
              appKey={appKey}
              size={22}
            />
          }
          title={t(cardsMessages.connectApp, { name: appName })}
          description={
            heading ??
            t(cardsMessages.allowAccountAccess, {
              agent: card.requester.display_name,
              app: appName,
            })
          }
        />
      }
      label={t(cardsMessages.labelAppAuthorization)}
    >
      {card.connection_auth?.account ? (
        <p className="pt-2.5 text-xs text-app-muted [overflow-wrap:anywhere]">
          {t(cardsMessages.requestedAccount, {
            account: card.connection_auth.account,
          })}
        </p>
      ) : null}
      {children}
      {done ??
        (card.status === "authorizing" ? (
          <CardDone
            icon={Loading03Icon}
            text={t(cardsMessages.authorizing)}
            tone="muted"
          />
        ) : null)}
      {actions ? (
        <CardActions leading={actionsLeading}>{actions}</CardActions>
      ) : null}
      {guide}
      {error ? <CardError>{error}</CardError> : null}
    </CardBox>
  );
}

/** How a settled authorization ended, in a few words. */
function authorizationResult(card: DecisionMessageCard): {
  icon: IconSvgElement;
  text: Message<string>;
  tone: ReceiptTone;
} {
  switch (card.status) {
    case "succeeded":
      return {
        icon: Tick02Icon,
        text: cardsMessages.connected,
        tone: "success",
      };
    case "denied":
      return {
        icon: Cancel01Icon,
        text: cardsMessages.notConnected,
        tone: "muted",
      };
    case "expired":
      return {
        icon:
          card.outcome_code === "withdrawn_by_agent" ||
          card.outcome_code === "stopped_by_user"
            ? Cancel01Icon
            : Clock01Icon,
        text:
          card.outcome_code === "withdrawn_by_agent"
            ? cardsMessages.withdrawn
            : card.outcome_code === "stopped_by_user"
              ? cardsMessages.stopped
              : cardsMessages.expired,
        tone: "muted",
      };
    default:
      return {
        icon: AlertCircleIcon,
        text: cardsMessages.signInFailed,
        tone: "danger",
      };
  }
}

function ConnectionAuthorizationActions({
  appKey,
  appName: fallbackAppName,
  decision,
}: {
  decision: ReturnType<typeof useCardDecision>;
  appKey: string;
  appName: string;
}) {
  const { card, submit, isCurrent } = decision;
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState("");
  const [rememberActive, setRememberActive] = useState(false);
  const [created, setCreated] = useState<TeamHubExternalConnection>();
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // A Feishu Mail connection the owner's Computer cannot make yet gets steps
  // instead of an error line.
  const [feishuError, setFeishuError] = useState<TeamHubError>();
  const [fallbackUrl, setFallbackUrl] = useState("");
  const authorizing = card.status === "authorizing";
  const boundConnectionId = card.connection_auth?.connection_id ?? "";
  const apps = useQuery(externalAppsQueryOptions(client));
  const connections = useQuery({
    ...externalConnectionsQueryOptions(client),
    enabled: !authorizing,
  });
  // The link is read once; the card itself settles from Room events.
  const bound = useQuery({
    ...externalConnectionQueryOptions(client, boundConnectionId),
    enabled: authorizing && Boolean(boundConnectionId),
  });
  const app = apps.data?.apps.find((item) => item.key === appKey);
  const appName = app?.display_name ?? fallbackAppName;
  const agentName = card.requester.display_name;
  const appConnections = (connections.data?.connections ?? []).filter(
    (item) => item.provider === appKey,
  );
  // Only accounts the Human can use or repair; abandoned pending attempts and
  // rejected duplicates are not accounts.
  const available = appConnections.filter(
    (item) =>
      item.status === "active" || externalConnectionNeedsAttention(item),
  );
  // The connection this card just started stays visible while it is pending.
  const createdNow =
    created &&
    (appConnections.find((item) => item.id === created.id) ?? created);
  if (
    createdNow?.status === "pending" &&
    !available.some((item) => item.id === createdNow.id)
  )
    available.push(createdNow);
  const canConnectNew =
    app?.availability === "available" &&
    app.capabilities.includes("agent_tools");
  // The account the Agent asked for is preselected; when it is not connected
  // yet, connecting a new account is. The Human may still choose another.
  const requestedAccount = card.connection_auth?.account?.toLowerCase();
  const requested = requestedAccount
    ? available.find(
        (item) => item.identity_label?.toLowerCase() === requestedAccount,
      )
    : undefined;
  const fallback =
    available.find((item) => item.status === "active") ??
    available.find(externalConnectionNeedsAttention);
  const defaultSelection = !requestedAccount
    ? fallback
    : (requested ?? (canConnectNew ? undefined : fallback));
  const selected =
    selectedId === NEW_ACCOUNT
      ? undefined
      : (available.find((item) => item.id === selectedId) ?? defaultSelection);
  const needsFeishuSetup =
    appKey === "feishu_mail" &&
    !authorizing &&
    !connections.isPending &&
    (selected ? selected.status !== "active" : canConnectNew);
  const setup = useFeishuMailSetup(needsFeishuSetup);
  const checkingSetup =
    needsFeishuSetup && (setup.isPending || setup.isFetching);
  const setupError = needsFeishuSetup
    ? (feishuError ?? setup.error)
    : undefined;
  const connectionError = setupError ?? feishuError;
  const guideError = isFeishuConnectError(connectionError)
    ? connectionError
    : undefined;
  const resumeUrl =
    fallbackUrl ||
    reauthorizationConnectUrl(bound.data) ||
    usableConnectUrl(bound.data);

  async function respond(
    choice: "deny" | "selected" | "new",
    remember = false,
  ) {
    // The first click owns the lookup and connection creation as well as consent.
    if (inFlight.current || !isCurrent()) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      if (choice === "deny") {
        await submit({ decision: "deny" });
        return;
      }
      setFeishuError(undefined);
      let connection = choice === "new" ? undefined : selected;
      let connectUrl = "";
      if (
        app?.supports_reauthorization === false &&
        connection &&
        ["failed", "expired"].includes(connection.status)
      )
        connection = undefined;
      // A pending authorization whose link expired (or cannot be resumed in
      // this environment) starts over.
      if (connection?.status === "pending") {
        if (!canResumePendingExternalConnection(connection.provider)) {
          connection = undefined;
        } else {
          const detail = await client.getExternalConnection(connection.id);
          if (!isCurrent()) return;
          connectUrl = usableConnectUrl(detail) ?? "";
          if (!connectUrl) connection = undefined;
        }
      }
      if (!connection) {
        if (!app || !app.capabilities.includes("agent_tools"))
          throw new Error(translate(cardsMessages.appUnavailableForAgents));
        // Resume an open pending attempt of this app instead of adding a row.
        const pending = openPendingExternalConnection(
          connections.data?.connections ?? [],
          app.key,
        );
        // A pending row that cannot be read is abandoned for a new one.
        const detail = pending
          ? await client
              .getExternalConnection(pending.id)
              .catch(() => undefined)
          : undefined;
        if (!isCurrent()) return;
        connectUrl = usableConnectUrl(detail) ?? "";
        connection =
          detail && connectUrl
            ? detail
            : await client.createExternalConnection(app.key);
        if (!connectUrl) connectUrl = connection.connect_url ?? "";
        if (!isCurrent()) return;
        setCreated(connection);
        setSelectedId(connection.id);
      } else if (connection.status !== "active" && !connectUrl) {
        if (!isCurrent()) return;
        connectUrl = (await startReauthorization(client, connection)) ?? "";
      }
      // Consent is durable before OAuth navigation; backend confirmation publishes the completion.
      if (
        !(await submit({
          decision: "approve",
          connectionId: connection.id,
          ...(remember && connection.status === "active"
            ? { remember: true }
            : {}),
        }))
      )
        return;
      // A successful approval can already have advanced this request to
      // authorizing. Only follow a link for that same connection.
      const latest = decision.currentCard();
      if (
        connectUrl &&
        (isCurrent() ||
          (latest?.status === "authorizing" &&
            latest.connection_auth?.connection_id === connection.id))
      ) {
        setFallbackUrl(connectUrl);
        if (openOAuthUrl(connectUrl)) setFallbackUrl("");
      }
      await queryClient.invalidateQueries({
        queryKey: externalConnectionsQueryKey(),
      });
    } catch (cause) {
      if (!isCurrent()) return;
      if (isFeishuConnectError(cause)) setFeishuError(cause);
      else
        setError(
          cause instanceof Error
            ? cause.message
            : translate(cardsMessages.authorizationNotStarted),
        );
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const loadError = apps.error ?? connections.error ?? bound.error;
  const loading = !authorizing && (connections.isPending || apps.isPending);
  const showPicker =
    !authorizing && !loading && (canConnectNew || available.length > 1);
  const activeSelected =
    !authorizing && selected?.status === "active" ? selected : undefined;
  const activeAccountLabel = activeSelected
    ? accountIdentityText(
        activeSelected.provider,
        activeSelected.identity_label,
      )
    : "";
  const activeHeading = activeSelected
    ? activeAccountLabel
      ? t(cardsMessages.allowConnectedAccountNamed, {
          account: activeAccountLabel,
          agent: agentName,
          app: appName,
        })
      : t(cardsMessages.allowConnectedAccount, {
          agent: agentName,
          app: appName,
        })
    : undefined;
  const canRememberActive =
    Boolean(activeSelected) &&
    Boolean(card.connection_auth?.can_remember_active);

  const accountCapsule = showPicker ? (
    <Select
      aria-label={t(cardsMessages.appAccount, { app: appName })}
      className="card-account-pill"
      disabled={busy}
      onValueChange={(id) => {
        setSelectedId(id);
        setRememberActive(false);
        setFeishuError(undefined);
        setError("");
      }}
      value={selected?.id ?? (canConnectNew ? NEW_ACCOUNT : "")}
      variant="pill"
    >
      {available.map((connection) => {
        const account =
          accountIdentityText(connection.provider, connection.identity_label) ||
          appName;
        const label =
          connection.status === "active"
            ? account
            : connection.status === "pending"
              ? t(cardsMessages.accountPending, { account })
              : t(cardsMessages.accountNeedsReconnecting, { account });
        return (
          <SelectItem
            key={connection.id}
            triggerLabel={
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className={cn(
                    "card-account-dot",
                    connection.status !== "active" && "is-warning",
                  )}
                />
                <span className="truncate">{label}</span>
              </span>
            }
            value={connection.id}
          >
            {label}
          </SelectItem>
        );
      })}
      {canConnectNew ? (
        <SelectItem
          triggerLabel={
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <span aria-hidden="true" className="card-account-dot is-muted" />
              <span className="truncate">
                {t(cardsMessages.connectNewAccount)}
              </span>
            </span>
          }
          value={NEW_ACCOUNT}
        >
          {t(cardsMessages.connectNewAccount)}
        </SelectItem>
      ) : null}
    </Select>
  ) : undefined;

  const rememberCheckbox = canRememberActive ? (
    <CardRememberCheckbox
      ariaLabel={t(cardsMessages.allowAndAlwaysAllowAccount, {
        account: activeAccountLabel || appName,
        agent: agentName,
        app: appName,
      })}
      checked={rememberActive}
      disabled={busy || checkingSetup}
      label={t(cardsMessages.rememberAuthorization)}
      onChange={setRememberActive}
      voiceRisk="never"
    />
  ) : undefined;

  const primaryAction = resumeUrl ? (
    <CardButton
      aria-label={t(cardsMessages.openAuthorizationWindow)}
      disabled={busy}
      tone="primary"
      onClick={() => {
        if (isCurrent() && !openOAuthUrl(resumeUrl))
          setError(translate(cardsMessages.popupBlocked));
      }}
    >
      {t(commonMessages.open)}
    </CardButton>
  ) : authorizing ? null : setupError ? (
    <CardButton
      disabled={busy || setup.isFetching}
      onClick={() => {
        setFeishuError(undefined);
        void setup.refetch();
      }}
      tone="primary"
    >
      {t(connectorMessages.feishuCheckAgain)}
    </CardButton>
  ) : selected ? (
    <CardButton
      aria-label={
        selected.status === "active"
          ? t(cardsMessages.allowAgent, { name: agentName })
          : t(cardsMessages.connectApp, { name: appName })
      }
      data-voice-risk={
        selected.status === "active"
          ? rememberActive && canRememberActive
            ? "never"
            : "confirm"
          : undefined
      }
      disabled={busy || checkingSetup}
      loading={busy}
      onClick={() =>
        void respond("selected", canRememberActive && rememberActive)
      }
      tone="primary"
    >
      {t(
        selected.status === "active"
          ? cardsMessages.allow
          : cardsMessages.connect,
      )}
    </CardButton>
  ) : loading || canConnectNew ? (
    <CardButton
      aria-label={t(cardsMessages.connectApp, { name: appName })}
      disabled={busy || loading || checkingSetup}
      loading={busy}
      onClick={() => void respond("new")}
      tone="primary"
    >
      {t(cardsMessages.continueAuthorization)}
    </CardButton>
  ) : null;

  return (
    <ConnectionAuthCard
      actions={
        <>
          <CardButton
            disabled={busy}
            onClick={() => void respond("deny")}
            tone="subtle"
          >
            {t(authorizing ? commonMessages.cancel : cardsMessages.notNow)}
          </CardButton>
          {primaryAction}
        </>
      }
      actionsLeading={accountCapsule ?? rememberCheckbox}
      appKey={appKey}
      appName={appName}
      card={card}
      dismissDisabled={busy}
      heading={activeHeading}
      onDismiss={() => void respond("deny")}
      guide={
        guideError ? (
          <FeishuConnectGuide className="mt-3" error={guideError} />
        ) : undefined
      }
      error={
        error ||
        decision.error ||
        (setupError instanceof Error && !guideError
          ? setupError.message
          : undefined) ||
        (loadError
          ? loadError instanceof Error
            ? loadError.message
            : t(cardsMessages.accountsNotLoaded)
          : undefined)
      }
    >
      {accountCapsule && rememberCheckbox ? (
        <div className="pt-3">{rememberCheckbox}</div>
      ) : null}
    </ConnectionAuthCard>
  );
}
