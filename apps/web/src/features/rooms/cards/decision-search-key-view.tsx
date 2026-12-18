import { SquareLock02Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWebSearchKeyBackend } from "@/features/teamhub/teamhub-types";
import {
  isWebSearchKeyBackend,
  webSearchBackendInfoQueryOptions,
  webSearchBackendName,
} from "@/features/web-search/web-search-backends";
import {
  WebSearchKeyForm,
  type WebSearchKeyTarget,
} from "@/features/web-search/web-search-key-form";
import { WebSearchKeysUnavailable } from "@/features/web-search/web-search-keys-unavailable";
import { webSearchBackendLogo } from "@/features/web-search/web-search-logos";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { webSearchBackendDescription } from "@/features/web-search/web-search-backend-text";

import { decisionCardHeading } from "./card-prompts";
import { cardButtonClassName } from "./card-button-styles";
import {
  CardActions,
  CardBox,
  CardButton,
  CardContext,
  CardError,
} from "./card-shell";
import { cardsMessages as m } from "./cards.messages";
import type { RoomMessageCardProps } from "./room-message-card-contract";
import { useKeyDecision } from "./use-key-decision";

/**
 * Asks the Agent's Human for a web search API key. The card shows the
 * backend the Agent named (Requested) or the one TeamHub picked for it
 * (Suggested). Changing provider resets the masked field. A key
 * goes from its field to TeamHub, never into the chat, and saving any
 * backend's key answers the card. The card reads the backend list without
 * quota, so it never calls a provider.
 */
export function SearchKeyDecision(props: RoomMessageCardProps) {
  const {
    card,
    canDecide,
    submitting: busy,
    error,
    submit: decide,
    onSaved,
    notice,
  } = useKeyDecision(props);
  const t = useT();
  const { client } = useTeamHubRuntime();
  const list = useQuery(webSearchBackendInfoQueryOptions(client));
  const [selected, setSelected] = useState<TeamHubWebSearchKeyBackend>();
  const view = card.search_key;
  if (!view) return null;
  const pending = card.status === "pending";
  const keyBackends = (list.data?.backends ?? []).filter(isWebSearchKeyBackend);

  // Retired providers still name historical requests but cannot accept keys.
  const requested = {
    id: view.backend,
    name: webSearchBackendName(view.backend),
  };
  const retired = !isWebSearchKeyBackend(requested);
  const canSave =
    list.data?.can_save_keys !== false && (!retired || keyBackends.length > 0);
  const canChoose = canDecide && canSave;
  const shownID =
    !pending && card.answer?.backend ? card.answer.backend : view.backend;
  const shown = keyBackends.find((backend) => backend.id === shownID);
  const selectedBackend = canChoose
    ? keyBackends.find((backend) => backend.id === selected)
    : undefined;
  const active =
    selectedBackend ??
    shown ??
    (canChoose && retired ? keyBackends[0] : undefined);
  const target: WebSearchKeyTarget = active ?? {
    id: shownID,
    name: webSearchBackendName(shownID),
  };
  const choices = shown || retired ? keyBackends : [requested, ...keyBackends];
  const logo = webSearchBackendLogo(target.id);
  const actions = (submit: ReactNode = null, saving = false) => (
    <CardActions>
      <CardButton
        disabled={busy || saving}
        onClick={() => void decide({ decision: "deny" })}
        tone="subtle"
      >
        {t(m.notNow)}
      </CardButton>
      {submit}
    </CardActions>
  );
  return (
    <CardBox
      context={
        <CardContext>
          {logo ? (
            <img
              alt=""
              src={logo}
              className="size-5 rounded bg-white object-contain"
            />
          ) : null}
          {t(m.webSearch)}
          <Icon className="ml-auto" icon={SquareLock02Icon} size={16} />
        </CardContext>
      }
      heading={t(m.addSearchKey)}
      label={t(m.labelSearchKey)}
    >
      {!retired ? (
        <p className="-mt-1.5 text-sm text-app-muted">
          {decisionCardHeading(card, t)}
        </p>
      ) : null}
      {!notice ? (
        <div className="mt-4 flex items-center justify-between gap-2 text-xs font-medium">
          {t(m.searchProvider)}
          <span className="text-app-muted">
            {requested.name} ·{" "}
            <span>
              {t(view.origin === "requested" ? m.requested : m.suggested)}
            </span>
          </span>
        </div>
      ) : null}
      {!notice && !canChoose ? (
        <p className="text-xs text-app-muted">
          {shown && webSearchBackendDescription(shown, t)}
        </p>
      ) : null}
      {canDecide && !notice && list.isError ? (
        <div className="flex items-center justify-between gap-2">
          <CardError>{list.error.message}</CardError>
          <CardButton
            inline
            tone="subtle"
            disabled={busy || list.isFetching}
            onClick={() => void list.refetch()}
          >
            {t(commonMessages.retry)}
          </CardButton>
        </div>
      ) : null}
      {notice ??
        (canDecide ? (
          canSave ? (
            <fieldset className="min-w-0 pt-1.5" disabled={busy}>
              <WebSearchKeyForm
                onSaved={onSaved}
                submitClassName={cardButtonClassName("primary")}
                key={target.id}
                renderProvider={(saving) => (
                  <div className="mb-2">
                    <Select
                      className="w-full"
                      aria-label={t(m.searchProvider)}
                      disabled={saving || busy}
                      value={target.id}
                      onValueChange={(id) =>
                        setSelected(choices.find((item) => item.id === id)?.id)
                      }
                    >
                      {choices.map((item) => (
                        <SelectItem key={item.id} value={item.id}>
                          {item.name}
                        </SelectItem>
                      ))}
                    </Select>
                    {active ? (
                      <p className="mt-1.5 text-xs text-app-muted">
                        {webSearchBackendDescription(active, t)}
                      </p>
                    ) : null}
                  </div>
                )}
                renderActions={actions}
                backend={target}
                decisionId={card.decision_id}
              />
            </fieldset>
          ) : (
            <div className="px-2 text-xs">
              {list.data?.can_save_keys === false ? (
                <WebSearchKeysUnavailable />
              ) : null}
              {actions()}
            </div>
          )
        ) : null)}
      {error ? <CardError>{error}</CardError> : null}
    </CardBox>
  );
}
