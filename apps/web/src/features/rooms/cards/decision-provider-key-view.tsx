import { Cancel01Icon } from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Icon } from "@/components/ui/icon";
import { ConnectorsNotConfiguredMessage } from "@/features/apps/connect-app-flow";
import { externalAppsQueryOptions } from "@/features/apps/connected-apps-queries";
import { connectorMessages } from "@/features/apps/connectors.messages";
import { COMPOSIO_KEYS_URL } from "@/features/apps/provider-key-form";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { CardBox, CardDockedInput, CardError, CardHeader } from "./card-shell";
import { cardsMessages } from "./cards.messages";
import { ConnectedAppIcon } from "./connected-app-identity";
import type { RoomMessageCardProps } from "./room-message-card-contract";
import { useKeyDecision } from "./use-key-decision";

/**
 * Compact 2-row Composio API key card: Hero Row with Composio brand icon,
 * top-right "Get key ↗" + dismiss "×", and one recessed docked input with
 * an embedded Save button protected by the shared key-save guard.
 */
export function ProviderKeyDecision(props: RoomMessageCardProps) {
  const {
    canDecide,
    submitting: busy,
    error,
    submit,
    saveKey,
    saving,
    saveError: rawSaveError,
    clearSaveError,
    notice,
  } = useKeyDecision(props);
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const catalog = useQuery(externalAppsQueryOptions(client));
  const [apiKey, setApiKey] = useState("");

  const canSave = catalog.data
    ? catalog.data.provider_key.can_save !== false
    : undefined;
  const showInteractive = canDecide && !notice;
  const saveError = rawSaveError?.message;

  return (
    <CardBox
      context={
        <CardHeader
          badge={
            showInteractive ? (
              <div className="flex shrink-0 items-center gap-1.5">
                {canSave ? (
                  <a
                    className="inline-flex shrink-0 items-center gap-0.5 text-xs font-medium text-app-muted transition-colors hover:text-app-ink"
                    href={COMPOSIO_KEYS_URL}
                    rel="noopener noreferrer"
                    target="_blank"
                  >
                    {t(cardsMessages.getKey)} <span aria-hidden="true">↗</span>
                  </a>
                ) : null}
                <button
                  aria-label={t(cardsMessages.notNow)}
                  className="card-hero-close"
                  disabled={busy || saving}
                  onClick={() => void submit({ decision: "deny" })}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={15} />
                </button>
              </div>
            ) : undefined
          }
          icon={
            <ConnectedAppIcon
              appKey="composio"
              className="size-[22px] shrink-0 object-contain"
              size={22}
            />
          }
          iconVariant="brand"
          title={t(cardsMessages.addComposioKey)}
        />
      }
      label={t(cardsMessages.labelComposioKey)}
    >
      {notice ??
        (canDecide ? (
          <div className="pt-3">
            {canSave ? (
              <CardDockedInput
                ariaLabel={t(connectorMessages.composioApiKey)}
                disabled={busy}
                invalid={Boolean(saveError)}
                onChange={(next) => {
                  setApiKey(next);
                  clearSaveError();
                }}
                onSubmit={() => {
                  const trimmed = apiKey.trim();
                  if (!trimmed) return;
                  void saveKey(async () => {
                    await client.saveExternalProviderKey(trimmed);
                    setApiKey("");
                    await queryClient.invalidateQueries({
                      queryKey: externalAppsQueryOptions(client).queryKey,
                    });
                  });
                }}
                placeholder={t(cardsMessages.pasteApiKey)}
                submitDisabled={!apiKey.trim()}
                submitLabel={
                  saving
                    ? t(connectorMessages.checkingKey)
                    : t(commonMessages.save)
                }
                submitLoading={saving}
                value={apiKey}
              />
            ) : canSave === false ? (
              <ConnectorsNotConfiguredMessage />
            ) : null}
            {saveError ? <CardError>{saveError}</CardError> : null}
          </div>
        ) : null)}
      {error ? <CardError>{error}</CardError> : null}
      {canDecide && catalog.isError ? (
        <CardError>{catalog.error.message}</CardError>
      ) : null}
    </CardBox>
  );
}
