import { Cancel01Icon, Key01Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Icon } from "@/components/ui/icon";
import { ConnectorsNotConfiguredMessage } from "@/features/apps/connect-app-flow";
import { externalAppsQueryOptions } from "@/features/apps/connected-apps-queries";
import { connectorMessages } from "@/features/apps/connectors.messages";
import { COMPOSIO_KEYS_URL } from "@/features/apps/provider-key-form";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { decisionCardHeading } from "./card-prompts";
import { CardBox, CardDockedInput, CardError, CardHeader } from "./card-shell";
import { cardsMessages } from "./cards.messages";
import type { RoomMessageCardProps } from "./room-message-card-contract";
import { useKeyDecision } from "./use-key-decision";

/**
 * Compact 2-row Composio API key card matching Mobile A7: Hero Row with
 * top-right "Get key ↗" + dismiss "×", and one recessed docked input with
 * an embedded Save button.
 */
export function ProviderKeyDecision(props: RoomMessageCardProps) {
  const {
    card,
    canDecide,
    submitting: busy,
    error,
    submit,
    onSaved,
    notice,
  } = useKeyDecision(props);
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const catalog = useQuery(externalAppsQueryOptions(client));
  const [apiKey, setApiKey] = useState("");
  const appKey = card.provider_key?.app_key;
  const appName = appKey
    ? catalog.data?.apps.find((app) => app.key === appKey)?.display_name
    : undefined;

  const mutation = useMutation({
    mutationFn: async (value: string) => {
      await client.saveExternalProviderKey(value);
      await queryClient.invalidateQueries({
        queryKey: externalAppsQueryOptions(client).queryKey,
      });
    },
    onSuccess: () => {
      setApiKey("");
      onSaved();
    },
  });

  const canSave = catalog.data
    ? catalog.data.provider_key.can_save !== false
    : undefined;
  const showInteractive = canDecide && !notice;
  const saveError = mutation.error?.message;

  return (
    <CardBox
      context={
        <CardHeader
          badge={
            showInteractive ? (
              <div className="flex shrink-0 items-center gap-1.5">
                <a
                  className="inline-flex shrink-0 items-center gap-0.5 text-xs font-medium text-app-muted transition-colors hover:text-app-ink"
                  href={COMPOSIO_KEYS_URL}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  {t(cardsMessages.getKey)} <span aria-hidden="true">↗</span>
                </a>
                <button
                  aria-label={t(cardsMessages.notNow)}
                  className="card-hero-close"
                  disabled={busy || mutation.isPending}
                  onClick={() => void submit({ decision: "deny" })}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={15} />
                </button>
              </div>
            ) : undefined
          }
          icon={<Icon icon={Key01Icon} size={19} />}
          iconVariant="system"
          subtitle={decisionCardHeading(card, t, { app: appName })}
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
                  if (mutation.error) mutation.reset();
                }}
                onSubmit={() => {
                  const trimmed = apiKey.trim();
                  if (!trimmed || mutation.isPending) return;
                  mutation.mutate(trimmed);
                }}
                placeholder={t(cardsMessages.pasteApiKey)}
                submitDisabled={!apiKey.trim()}
                submitLabel={
                  mutation.isPending
                    ? t(connectorMessages.checkingKey)
                    : t(connectorMessages.saveKey)
                }
                submitLoading={mutation.isPending}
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
