import {
  AlertCircleIcon,
  ArrowLeft01Icon,
  Cancel01Icon,
  Note01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/cn";
import { useT, useTranslation } from "@/i18n/use-translation";

import { AutoHeight } from "@/components/ui/auto-height";

import {
  displayAgentOpeningQuestion,
  openingSubmissionAnswers,
} from "./agent-opening";

import { expiredOutcomeMeta } from "./card-expired-outcome";
import { decisionCardHeading } from "./card-prompts";
import {
  CardActions,
  CardBox,
  CardButton,
  CardDone,
  CardError,
  CardFlushList,
  CardHeader,
} from "./card-shell";
import { cardsMessages } from "./cards.messages";
import type {
  DecisionMessageCard,
  DecisionProps,
} from "./room-message-card-contract";
import { useCardDecision } from "./use-card-decision";

type InteractionQuestion = NonNullable<
  DecisionMessageCard["question"]
>["questions"][number];
type AnswerMap = Record<string, string | string[]>;

/**
 * A question card for its decision owner: unified Hero Row + pure-white flush
 * hairline option rows, select-then-send with a compact ink-black Send pill,
 * and an "Other…" row for an answer of their own. Settled cards collapse to a
 * 40px receipt in the timeline and expand read-only when `showSettled` is set.
 */
export function QuestionDecision(props: DecisionProps) {
  const { language, t } = useTranslation();
  const {
    card,
    canDecide,
    submitting,
    error: decisionError,
    submit,
  } = useCardDecision(props);
  const [answers, setAnswers] = useState<AnswerMap>({});
  const [stepIndex, setStepIndex] = useState(0);
  // Fade a step in only once the card has moved, not when it first shows.
  const [stepped, setStepped] = useState(false);
  const pending = card.status === "pending";
  const questions: InteractionQuestion[] = card.question?.questions ?? [];
  const question = questions[stepIndex];
  const activeQuestion =
    question && displayAgentOpeningQuestion(card, question, t);
  const isFinalStep = stepIndex >= questions.length - 1;

  function goToStep(next: number) {
    setStepped(true);
    setStepIndex(Math.max(0, Math.min(next, questions.length - 1)));
  }

  function toggleCheckbox(question: InteractionQuestion, optionId: string) {
    const current = Array.isArray(answers[question.id])
      ? (answers[question.id] as string[])
      : [];
    setAnswers({
      ...answers,
      [question.id]: current.includes(optionId)
        ? current.filter((value) => value !== optionId)
        : [...current, optionId],
    });
  }

  // A written answer replaces a radio choice and joins checkbox choices.
  function writeAnswer(question: InteractionQuestion, text: string) {
    if (question.input !== "checkbox") {
      setAnswers({ ...answers, [question.id]: text });
      return;
    }
    const current = answers[question.id];
    const chosen = (Array.isArray(current) ? current : []).filter((item) =>
      isOptionId(question, item),
    );
    setAnswers({
      ...answers,
      [question.id]: text.trim() ? [...chosen, text] : chosen,
    });
  }

  if (card.status === "expired") {
    const meta = expiredOutcomeMeta(card);
    return (
      <CardBox
        context={
          <CardHeader
            icon={<Icon icon={Note01Icon} size={19} />}
            iconVariant="system"
            title={activeQuestion?.prompt ?? decisionCardHeading(card, t)}
          />
        }
        label={t(cardsMessages.labelHumanInteraction)}
      >
        <CardDone icon={meta.icon} text={t(meta.text)} tone={meta.tone} />
      </CardBox>
    );
  }

  if (!pending && props.showSettled) {
    const given = card.answer?.answers ?? {};
    const comment = card.answer?.comment?.trim();
    const first =
      questions.length > 0
        ? displayAgentOpeningQuestion(card, questions[0]!, t)
        : undefined;
    const title = decisionCardHeading(card, t);
    const settledDone =
      card.status === "denied"
        ? {
            icon: Cancel01Icon,
            text: t(cardsMessages.denied),
            tone: "muted" as const,
          }
        : card.status === "failed"
          ? {
              icon: AlertCircleIcon,
              text: t(cardsMessages.failed),
              tone: "danger" as const,
            }
          : card.status === "unknown"
            ? {
                icon: AlertCircleIcon,
                text: t(cardsMessages.resultUnknown),
                tone: "warning" as const,
              }
            : {
                icon: Tick02Icon,
                text: t(cardsMessages.done),
                tone: "success" as const,
              };
    return (
      <CardBox
        context={
          <CardHeader
            icon={<Icon icon={Note01Icon} size={19} />}
            iconVariant="system"
            subtitle={
              first && title.trim() && title !== first.prompt
                ? title
                : undefined
            }
            title={first?.prompt ?? title}
          />
        }
        label={t(cardsMessages.labelHumanInteraction)}
      >
        {questions.length > 0 ? (
          <div className="mt-3 space-y-3">
            {questions.map((stored, index) => {
              const localized = displayAgentOpeningQuestion(card, stored, t);
              const chosenValue = given[localized.id];
              const chosenList = Array.isArray(chosenValue)
                ? chosenValue
                : chosenValue
                  ? [chosenValue]
                  : [];
              const chosenSet = new Set(chosenList);
              const customAnswers = chosenList.filter(
                (item) => !isOptionId(localized, item),
              );
              const checkbox = localized.input === "checkbox";
              return (
                <div key={localized.id}>
                  {index > 0 ? (
                    <p className="mb-1.5 text-sm font-medium text-app-ink">
                      {localized.prompt}
                    </p>
                  ) : null}
                  <CardFlushList>
                    {(localized.options ?? []).map((option) => (
                      <ChoiceRow
                        checkbox={checkbox}
                        key={option.id}
                        selected={chosenSet.has(option.id)}
                      >
                        {option.label}
                      </ChoiceRow>
                    ))}
                    {customAnswers.map((custom) => (
                      <ChoiceRow checkbox={checkbox} key={custom} selected>
                        {custom}
                      </ChoiceRow>
                    ))}
                  </CardFlushList>
                </div>
              );
            })}
          </div>
        ) : null}
        {comment ? (
          <p className="card-inset mt-2.5 text-[13px] leading-[19px] text-app-ink [overflow-wrap:anywhere]">
            {comment}
          </p>
        ) : null}
        <CardDone
          icon={settledDone.icon}
          text={settledDone.text}
          tone={settledDone.tone}
        />
      </CardBox>
    );
  }

  if (!pending || !activeQuestion) return null;
  const title = decisionCardHeading(card, t);
  const primaryPrompt = activeQuestion.prompt?.trim() || title;
  const secondaryPrompt =
    activeQuestion.prompt?.trim() &&
    title.trim() &&
    title.trim() !== activeQuestion.prompt.trim()
      ? title
      : undefined;
  const value = answers[activeQuestion.id];
  const checkbox = activeQuestion.input === "checkbox";

  const leadingControl =
    questions.length > 1 || checkbox ? (
      <div className="flex items-center gap-1 text-xs text-app-muted">
        {questions.length > 1 ? (
          <>
            <button
              aria-label={t(cardsMessages.previousQuestion)}
              className="inline-flex size-7 items-center justify-center rounded-full hover:bg-muted hover:text-app-ink disabled:opacity-35"
              disabled={stepIndex === 0 || submitting}
              onClick={() => goToStep(stepIndex - 1)}
              type="button"
            >
              <Icon icon={ArrowLeft01Icon} size={14} />
            </button>
            <span className="tabular-nums">
              {stepIndex + 1} / {questions.length}
            </span>
          </>
        ) : (
          <span>{t(cardsMessages.chooseAny)}</span>
        )}
      </div>
    ) : undefined;

  return (
    <CardBox label={t(cardsMessages.labelHumanInteraction)}>
      <AutoHeight>
        <div className={stepped ? "card-step-in" : undefined} key={stepIndex}>
          <CardHeader
            badge={
              questions.length > 1 ? (
                <span className="card-hero-badge tabular-nums">
                  {stepIndex + 1}/{questions.length}
                </span>
              ) : undefined
            }
            icon={<Icon icon={Note01Icon} size={19} />}
            iconVariant="system"
            subtitle={secondaryPrompt}
            title={primaryPrompt}
          />
          <CardFlushList className="mt-3">
            {(activeQuestion.options ?? []).map((option) => (
              <ChoiceRow
                checkbox={checkbox}
                disabled={submitting || !canDecide}
                key={option.id}
                onSelect={
                  canDecide
                    ? () =>
                        checkbox
                          ? toggleCheckbox(activeQuestion, option.id)
                          : writeAnswer(activeQuestion, option.id)
                    : undefined
                }
                selected={
                  Array.isArray(value)
                    ? value.includes(option.id)
                    : value === option.id
                }
              >
                {option.label}
              </ChoiceRow>
            ))}
            {canDecide ? (
              <OtherRow
                checkbox={checkbox}
                disabled={submitting}
                key={activeQuestion.id}
                onWrite={(text) => writeAnswer(activeQuestion, text)}
                question={activeQuestion}
                value={writtenAnswer(activeQuestion, value)}
              />
            ) : null}
          </CardFlushList>
        </div>
        {canDecide ? (
          <CardActions leading={leadingControl}>
            <CardButton
              data-voice-risk={isFinalStep ? "never" : undefined}
              disabled={submitting || !hasAnswer(activeQuestion, value)}
              loading={submitting}
              onClick={() => {
                if (isFinalStep) {
                  void submit({
                    decision: "submit",
                    answers: openingSubmissionAnswers(
                      card,
                      answers,
                      language,
                      t,
                    ),
                  });
                  return;
                }
                goToStep(stepIndex + 1);
              }}
              tone="primary"
            >
              {t(isFinalStep ? cardsMessages.send : cardsMessages.next)}
            </CardButton>
          </CardActions>
        ) : null}
        {decisionError ? <CardError>{decisionError}</CardError> : null}
      </AutoHeight>
    </CardBox>
  );
}

/**
 * The "Other…" row: a muted row that becomes a field for the Human's own
 * answer once clicked, in place of a radio choice or beside checkbox picks.
 */
function OtherRow({
  checkbox,
  disabled,
  onWrite,
  question,
  value,
}: {
  checkbox: boolean;
  disabled?: boolean;
  onWrite: (text: string) => void;
  question: InteractionQuestion;
  value: string;
}) {
  const t = useT();
  const [writing, setWriting] = useState(value !== "");
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (writing) field.current?.focus();
  }, [writing]);
  if (!writing) {
    return (
      <button
        className="question-choice question-choice-other"
        disabled={disabled}
        onClick={() => setWriting(true)}
        type="button"
      >
        <span
          aria-hidden="true"
          className={cn("question-choice-indicator", checkbox && "is-checkbox")}
        />
        <span>{t(cardsMessages.other)}</span>
      </button>
    );
  }
  return (
    <label className="question-choice question-choice-writing">
      <span
        aria-hidden="true"
        className={cn(
          "question-choice-indicator",
          checkbox && "is-checkbox",
          value.trim() && "border-app-ink bg-app-ink text-app-surface",
        )}
      >
        {value.trim() ? (
          checkbox ? (
            <Icon icon={Tick02Icon} size={10} />
          ) : (
            <span className="question-choice-indicator-dot" />
          )
        ) : null}
      </span>
      <input
        aria-label={t(cardsMessages.ownAnswerTo, {
          question: question.prompt,
        })}
        className="min-w-0 flex-1 bg-transparent text-sm text-app-ink outline-none placeholder:text-app-placeholder"
        disabled={disabled}
        maxLength={question.input === "checkbox" ? 200 : 10000}
        onChange={(event) => onWrite(event.target.value)}
        placeholder={t(cardsMessages.ownAnswer)}
        ref={field}
        value={value}
      />
    </label>
  );
}

function isOptionId(question: InteractionQuestion, value: string) {
  return (question.options ?? []).some((option) => option.id === value);
}

/** The part of an answer that names no option: the Human's own words. */
function writtenAnswer(
  question: InteractionQuestion,
  value: string | string[] | undefined,
) {
  const values = Array.isArray(value) ? value : value ? [value] : [];
  return values.find((item) => !isOptionId(question, item)) ?? "";
}

function ChoiceRow({
  checkbox,
  children,
  disabled,
  onSelect,
  selected,
}: {
  checkbox: boolean;
  children: string;
  disabled?: boolean;
  onSelect?: () => void;
  selected: boolean;
}) {
  const className = cn(
    "question-choice",
    selected && "question-choice-selected",
  );
  const content = (
    <>
      <span
        aria-hidden="true"
        className={cn("question-choice-indicator", checkbox && "is-checkbox")}
      >
        {selected ? (
          checkbox ? (
            <Icon icon={Tick02Icon} size={10} />
          ) : (
            <span className="question-choice-indicator-dot" />
          )
        ) : null}
      </span>
      <span className="min-w-0 flex-1">{children}</span>
    </>
  );
  if (!onSelect) {
    return (
      <div className={`${className} question-choice-readonly`}>{content}</div>
    );
  }
  return (
    <button
      aria-pressed={selected}
      className={className}
      disabled={disabled}
      onClick={onSelect}
      type="button"
    >
      {content}
    </button>
  );
}

function hasAnswer(
  question: InteractionQuestion,
  value: string | string[] | undefined,
) {
  return question.input === "checkbox"
    ? Array.isArray(value) && value.length > 0
    : typeof value === "string" && value.trim() !== "";
}
