import { Cancel01Icon, Search01Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Icon } from "@/components/ui/icon";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWebSearchKeyBackend } from "@/features/teamhub/teamhub-types";
import {
  detectWebSearchBackendFromKey,
  isWebSearchKeyBackend,
  webSearchBackendInfoQueryOptions,
  webSearchBackendName,
  webSearchKeySite,
  webSearchQueryKey,
} from "@/features/web-search/web-search-backends";
import { webSearchMessages } from "@/features/web-search/web-search.messages";
import { WebSearchKeysUnavailable } from "@/features/web-search/web-search-keys-unavailable";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { decisionCardHeading } from "./card-prompts";
import {
  CardBox,
  CardButton,
  CardDockedInput,
  CardError,
  CardHeader,
} from "./card-shell";
import { cardsMessages as m } from "./cards.messages";
import type { RoomMessageCardProps } from "./room-message-card-contract";
import { useKeyDecision } from "./use-key-decision";

function describeSearchKeyError(
  error: Error,
  backend: { key_url?: string; name: string },
  t: Translate,
): string {
  if (error instanceof TeamHubError && error.code === "WEB_SEARCH_KEY_REJECTED")
    return backend.key_url
      ? t(webSearchMessages.keyRejectedAt, {
          backend: backend.name,
          site: webSearchKeySite(backend.key_url),
        })
      : t(webSearchMessages.keyRejected, { backend: backend.name });
  return error.message;
}

/**
 * Compact 2-row web search API key card matching Mobile A8: Hero Row with
 * single top-right "Get key ↗" + dismiss "×", and one recessed docked input
 * that auto-detects the search backend from the pasted key prefix (`tvly-`,
 * `fc-`, `BSA`, `exa-`/UUID) with no manual provider switcher clutter.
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
  const queryClient = useQueryClient();
  const list = useQuery(webSearchBackendInfoQueryOptions(client));
  const [apiKey, setApiKey] = useState("");
  const view = card.search_key;

  const keyBackends = (list.data?.backends ?? []).filter(isWebSearchKeyBackend);
  const requestedId = view?.backend ?? "tavily";
  const requested = {
    id: requestedId,
    name: webSearchBackendName(requestedId),
  };
  const retired = !isWebSearchKeyBackend(requested);
  const canSave =
    list.data?.can_save_keys !== false && (!retired || keyBackends.length > 0);
  const pending = card.status === "pending";
  const fallbackId: TeamHubWebSearchKeyBackend =
    !pending && card.answer?.backend
      ? card.answer.backend
      : retired && keyBackends[0]
        ? keyBackends[0].id
        : requestedId;
  const detectedId = detectWebSearchBackendFromKey(apiKey);
  const activeId =
    detectedId &&
    (keyBackends.length === 0 ||
      keyBackends.some((item) => item.id === detectedId))
      ? detectedId
      : fallbackId;
  const matched = keyBackends.find((item) => item.id === activeId);
  const target: {
    id: TeamHubWebSearchKeyBackend;
    key_url?: string;
    name: string;
  } = matched ?? {
    id: activeId,
    name: webSearchBackendName(activeId),
  };

  const mutation = useMutation({
    mutationFn: ({
      backendId,
      key,
    }: {
      backendId: TeamHubWebSearchKeyBackend;
      key: string;
    }) =>
      teamHubData(
        client.api.PUT("/v0/web-search/backends/{backend}/key", {
          params: { path: { backend: backendId } },
          body: { api_key: key, decision_id: card.decision_id },
        }),
      ),
    onSuccess: async () => {
      setApiKey("");
      await queryClient.invalidateQueries({ queryKey: webSearchQueryKey });
      onSaved();
    },
  });

  if (!view) return null;

  const saveError = mutation.error
    ? describeSearchKeyError(mutation.error, target, t)
    : undefined;
  const showInteractive = canDecide && !notice;
  const detectedSubtitle =
    showInteractive && Boolean(detectedId)
      ? t(m.searchKeyDetected, { backend: target.name })
      : undefined;
  const subtitleText =
    detectedSubtitle ??
    (view.reason === "missing" && !retired
      ? showInteractive
        ? t(m.searchKeyAutoSubtitle)
        : requested.name
      : decisionCardHeading(card, t));

  return (
    <CardBox
      context={
        <CardHeader
          badge={
            showInteractive ? (
              <div className="flex shrink-0 items-center gap-1.5">
                {target.key_url ? (
                  <a
                    className="inline-flex shrink-0 items-center gap-0.5 text-xs font-medium text-app-muted transition-colors hover:text-app-ink"
                    href={target.key_url}
                    rel="noopener noreferrer"
                    target="_blank"
                  >
                    {t(m.getKey)} <span aria-hidden="true">↗</span>
                  </a>
                ) : null}
                <button
                  aria-label={t(m.notNow)}
                  className="card-hero-close"
                  disabled={busy || mutation.isPending}
                  onClick={() => void decide({ decision: "deny" })}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={15} />
                </button>
              </div>
            ) : undefined
          }
          icon={<Icon icon={Search01Icon} size={19} />}
          iconVariant="system"
          subtitle={
            detectedSubtitle ? (
              <span className="font-medium text-app-success">
                {detectedSubtitle}
              </span>
            ) : (
              subtitleText
            )
          }
          title={t(m.addSearchKey)}
        />
      }
      label={t(m.labelSearchKey)}
    >
      {showInteractive && list.isError ? (
        <div className="mt-2.5 flex items-center justify-between gap-2">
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
            <div className="pt-3">
              <CardDockedInput
                ariaLabel={t(webSearchMessages.apiKey, {
                  backend: target.name,
                })}
                disabled={busy}
                invalid={Boolean(saveError)}
                onChange={(next) => {
                  setApiKey(next);
                  if (mutation.error) mutation.reset();
                }}
                onSubmit={() => {
                  const trimmed = apiKey.trim();
                  if (!trimmed || mutation.isPending) return;
                  mutation.mutate({ backendId: target.id, key: trimmed });
                }}
                placeholder={t(m.pasteApiKey)}
                submitDisabled={!apiKey.trim()}
                submitLabel={
                  mutation.isPending
                    ? t(webSearchMessages.checkingKey)
                    : t(webSearchMessages.saveKey)
                }
                submitLoading={mutation.isPending}
                value={apiKey}
              />
              {saveError ? <CardError>{saveError}</CardError> : null}
            </div>
          ) : list.data?.can_save_keys === false ? (
            <div className="pt-2.5 text-xs">
              <WebSearchKeysUnavailable />
            </div>
          ) : null
        ) : null)}
      {error ? <CardError>{error}</CardError> : null}
    </CardBox>
  );
}
