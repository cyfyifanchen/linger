import { AiBrain01Icon, ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Icon } from "@/components/ui/icon";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import { AgentChangeFields } from "./agent-change-fields";
import { cardsMessages } from "./cards.messages";
import { ApprovalDetails, ApprovalFooter } from "./approval-card";
import { decisionCardHeading } from "./card-prompts";
import { CardBox, CardHeader } from "./card-shell";
import { useCardDecision } from "./use-card-decision";
import type {
  DecisionMessageCard,
  RoomMessageCardProps,
} from "./room-message-card-contract";

type AgentChangeView = NonNullable<DecisionMessageCard["agent_change"]>;
type AgentChange = AgentChangeView["changes"][number];

const fieldNames: Record<string, Message<string>> = {
  description: cardsMessages.agentFieldDescription,
  name: cardsMessages.agentFieldName,
  prompt: cardsMessages.agentFieldInstructions,
};

export function AgentChangeDecision(props: RoomMessageCardProps) {
  const t = useT();
  const decision = useCardDecision(props);
  const { card } = decision;
  const [open, setOpen] = useState(false);
  const change = card.agent_change;
  if (!change) return null;
  const create = change.action === "create";
  const description = change.changes.find(
    (item) => item.field === "description",
  )?.after;
  const changed = change.changes.map((item) => {
    const name = fieldNames[item.field];
    return name ? t(name) : item.field;
  });

  const detail = create
    ? description
    : capitalize(changed.join(t(cardsMessages.listSeparator)));
  return (
    <CardBox
      wide={open}
      label={t(cardsMessages.labelConfirmationRequest)}
      context={
        <CardHeader
          icon={<Icon icon={AiBrain01Icon} size={19} />}
          iconVariant="system"
          subtitle={t(cardsMessages.agentChange)}
          title={decisionCardHeading(card, t)}
        />
      }
    >
      <ApprovalDetails
        open={open}
        onOpenChange={setOpen}
        detail={detail}
        title={t(
          create ? cardsMessages.agentDetails : cardsMessages.agentChanges,
        )}
      >
        <AgentChangeDecisionView view={change} />
      </ApprovalDetails>
      <ApprovalFooter
        decision={decision}
        words={
          create
            ? {
                approve: cardsMessages.create,
                approved: cardsMessages.created,
                deny: cardsMessages.dontCreate,
                denied: cardsMessages.notCreated,
                running: cardsMessages.creating,
              }
            : {
                approve: cardsMessages.apply,
                approved: cardsMessages.applied,
                deny: cardsMessages.dontApply,
                denied: cardsMessages.notApplied,
                running: cardsMessages.applying,
              }
        }
      />
    </CardBox>
  );
}

function capitalize(text: string) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The view of an Agent that asked to create an Agent or to change an Agent's
 * name, description, or instructions: each field's current and
 * new value.
 */
function AgentChangeDecisionView({ view }: { view: AgentChangeView }) {
  const fields = view.changes.filter((change) => change.field !== "prompt");
  const prompt = view.changes.find((change) => change.field === "prompt");
  return (
    <>
      {fields.length ? <AgentChangeFields changes={fields} /> : null}
      {prompt ? <InstructionsChange change={prompt} /> : null}
    </>
  );
}

/**
 * Instructions can run to 50,000 characters, so the card shows their opening
 * lines. Expanding shows the whole text and, for a change, the current text it
 * replaces.
 */
function InstructionsChange({ change }: { change: AgentChange }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const replacing = change.before !== undefined;
  const expandable =
    replacing ||
    change.after.length > 240 ||
    change.after.split("\n").length > 4;
  return (
    <>
      <InstructionsText
        label={t(
          replacing
            ? cardsMessages.newInstructions
            : cardsMessages.instructions,
        )}
        open={open}
        text={change.after}
      />
      {open && replacing ? (
        <InstructionsText
          label={t(cardsMessages.currentInstructions)}
          open
          text={change.before ?? ""}
        />
      ) : null}
      {expandable ? (
        <button
          aria-expanded={open}
          className="text-app-muted inline-flex items-center gap-1 self-start text-xs font-medium [border-radius:var(--app-control-radius)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus"
          onClick={() => setOpen((value) => !value)}
          type="button"
        >
          <Icon
            className={`transition-transform duration-[var(--app-floating-duration)] motion-reduce:transition-none ${open ? "rotate-180" : ""}`}
            icon={ArrowDown01Icon}
            size={14}
          />
          {t(
            open ? cardsMessages.showLess : cardsMessages.showFullInstructions,
          )}
        </button>
      ) : null}
    </>
  );
}

function InstructionsText({
  label,
  open,
  text,
}: {
  label: string;
  open: boolean;
  text: string;
}) {
  const t = useT();
  return (
    <section
      aria-label={label}
      className="rounded-lg border border-app-border bg-app-surface px-3 py-2 text-xs leading-5"
    >
      <h4 className="text-app-muted">{label}</h4>
      <p
        className={`whitespace-pre-wrap [overflow-wrap:anywhere] text-app-ink ${open ? "max-h-64 overflow-auto" : "line-clamp-4"}`}
      >
        {text || t(cardsMessages.none)}
      </p>
    </section>
  );
}
