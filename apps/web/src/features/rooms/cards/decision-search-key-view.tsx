import { Cancel01Icon, Search01Icon } from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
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
 * Compact 2-row web search API key card: Hero Row visibly names the target
 * provider with top-right "Get key ↗" + dismiss "×", and one recessed docked
 * input with an embedded Save button. Key-format detection suggests switching
 * providers explicitly instead of silently sending a key to another backend.
 */
export function SearchKeyDecision(props: RoomMessageCardProps) {
  const {
    card,
    canDecide,
    submitting: busy,
    error,
    submit: decide,
    saveKey,
    saving,
    saveError: rawSaveError,
    clearSaveError,
    notice,
  } = useKeyDecision(props);
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const list = useQuery(webSearchBackendInfoQueryOptions(client));
  const [apiKey, setApiKey] = useState("");
  const [chosenId, setChosenId] = useState<TeamHubWebSearchKeyBackend | null>(
    null,
  );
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
  const activeId =
    chosenId &&
    (keyBackends.length === 0 ||
      keyBackends.some((item) => item.id === chosenId))
      ? chosenId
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

  const detectedRaw = detectWebSearchBackendFromKey(apiKey);
  const detected =
    detectedRaw &&
    detectedRaw.backend !== target.id &&
    (keyBackends.length === 0 ||
      keyBackends.some((item) => item.id === detectedRaw.backend))
      ? detectedRaw
      : undefined;
  const detectedId = detected?.backend;
  const detectedName = detectedId
    ? (keyBackends.find((item) => item.id === detectedId)?.name ??
      webSearchBackendName(detectedId))
    : undefined;
  const definiteMismatch = Boolean(detected?.definite);
  const canSubmitKey = Boolean(apiKey.trim()) && !definiteMismatch;

  if (!view) return null;

  const saveError = rawSaveError
    ? describeSearchKeyError(rawSaveError, target, t)
    : undefined;
  const showInteractive = canDecide && !notice;
  const title = t(m.addBackendKey, { backend: target.name });
  function chooseBackend(id: TeamHubWebSearchKeyBackend) {
    setChosenId(id);
    clearSaveError();
  }
  const subtitleText =
    view.reason !== "missing" || retired
      ? decisionCardHeading(card, t)
      : undefined;

  return (
    <CardBox
      context={
        <CardHeader
          badge={
            showInteractive ? (
              <div className="flex shrink-0 items-center gap-1.5">
                {canSave && target.key_url ? (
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
                  disabled={busy || saving}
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
          subtitle={subtitleText}
          title={
            showInteractive && canSave && keyBackends.length > 1 ? (
              <h3 aria-label={title} className="-ml-2.5">
                <Select
                  aria-label={t(m.searchProvider)}
                  disabled={busy || saving}
                  onValueChange={(id) => {
                    const backend = keyBackends.find((item) => item.id === id);
                    if (backend) chooseBackend(backend.id);
                  }}
                  placeholder={title}
                  value={target.id}
                  variant="pill"
                >
                  {keyBackends.map((backend) => (
                    <SelectItem
                      key={backend.id}
                      triggerLabel={
                        <span className="card-title">{backend.name}</span>
                      }
                      value={backend.id}
                    >
                      {backend.name}
                    </SelectItem>
                  ))}
                </Select>
              </h3>
            ) : (
              title
            )
          }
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
                  clearSaveError();
                }}
                onSubmit={() => {
                  const trimmed = apiKey.trim();
                  if (!trimmed || definiteMismatch) return;
                  void saveKey(async () => {
                    await teamHubData(
                      client.api.PUT("/v0/web-search/backends/{backend}/key", {
                        params: { path: { backend: target.id } },
                        body: {
                          api_key: trimmed,
                          decision_id: card.decision_id,
                        },
                      }),
                    );
                    setApiKey("");
                    await queryClient.invalidateQueries({
                      queryKey: webSearchQueryKey,
                    });
                  });
                }}
                placeholder={t(m.pasteApiKey)}
                submitDisabled={!canSubmitKey}
                submitLabel={
                  saving
                    ? t(webSearchMessages.checkingKey)
                    : t(commonMessages.save)
                }
                submitLoading={saving}
                value={apiKey}
              />
              {detectedId && detectedName ? (
                <div
                  className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-app-muted"
                  role="status"
                >
                  <span>
                    {t(m.detectedSearchBackendHint, {
                      backend: detectedName,
                    })}
                  </span>
                  <button
                    className="cursor-pointer font-medium text-app-ink underline-offset-2 hover:underline"
                    disabled={busy || saving}
                    onClick={() => chooseBackend(detectedId)}
                    type="button"
                  >
                    {t(m.switchSearchBackend, { backend: detectedName })}
                  </button>
                </div>
              ) : null}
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
