import { Key01Icon, SquareLock02Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";

import { Icon } from "@/components/ui/icon";
import { ConnectorsNotConfiguredMessage } from "@/features/apps/connect-app-flow";
import { externalAppsQueryOptions } from "@/features/apps/connected-apps-queries";
import { useComposioKeyForm } from "@/features/apps/provider-key-form";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { decisionCardHeading } from "./card-prompts";
import { cardButtonClassName } from "./card-button-styles";
import {
  CardActions,
  CardBox,
  CardButton,
  CardContext,
  CardError,
} from "./card-shell";
import { cardsMessages } from "./cards.messages";
import type { RoomMessageCardProps } from "./room-message-card-contract";
import { useKeyDecision } from "./use-key-decision";

/**
 * Asks the Agent's Human for the deployment's Composio API key, which every
 * Connected App needs. The key goes from the masked field to TeamHub's key setting,
 * never into the chat; TeamHub resolves the card once a key is saved, and
 * that wakes the Agent to ask for the app itself.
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
  const catalog = useQuery(externalAppsQueryOptions(client));
  const appKey = card.provider_key?.app_key;
  const appName = appKey
    ? catalog.data?.apps.find((app) => app.key === appKey)?.display_name
    : undefined;

  return (
    <CardBox
      context={
        <CardContext>
          <Icon icon={Key01Icon} size={16} />
          {t(cardsMessages.deploymentSettings)}
          <Icon className="ml-auto" icon={SquareLock02Icon} size={16} />
        </CardContext>
      }
      heading={t(cardsMessages.addComposioKey)}
      label={t(cardsMessages.labelComposioKey)}
    >
      <p className="-mt-1.5 mb-4 text-sm text-app-muted">
        {decisionCardHeading(card, t, { app: appName })}
      </p>
      {notice ??
        (canDecide ? (
          <KeyEntry
            onSaved={onSaved}
            busy={busy}
            canSave={
              catalog.data
                ? catalog.data.provider_key.can_save !== false
                : undefined
            }
            decline={() => void submit({ decision: "deny" })}
          />
        ) : null)}
      {error ? <CardError>{error}</CardError> : null}
      {canDecide && catalog.isError ? (
        <CardError>{catalog.error.message}</CardError>
      ) : null}
    </CardBox>
  );
}

function KeyEntry({
  busy,
  canSave,
  decline,
  onSaved,
}: {
  onSaved: () => void;
  busy: boolean;
  canSave?: boolean;
  decline: () => void;
}) {
  const t = useT();
  const form = useComposioKeyForm({
    submitClassName: cardButtonClassName("primary"),
    onSaved,
  });
  return (
    <fieldset className="min-w-0" disabled={busy}>
      {canSave ? (
        form.fields
      ) : canSave === false ? (
        <ConnectorsNotConfiguredMessage />
      ) : null}
      <CardActions>
        <CardButton
          disabled={form.pending}
          onClick={() => void decline()}
          tone="subtle"
        >
          {t(cardsMessages.notNow)}
        </CardButton>
        {canSave ? form.actions : null}
      </CardActions>
    </fieldset>
  );
}
