import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { agentOpeningMessages as opening } from "./agent-opening.messages";
import { isDecisionCardSettled } from "./card-lifecycle";
import { decisionCardHeading } from "./card-prompts";
import { SettledCardReceipt } from "./card-receipt";
import type { DecisionMessageCard } from "./room-message-card-contract";
import { QuestionDecision } from "./decision-question-view";

const assignee = {
  display_name: "mallory",
  id: "actor_other_mallory",
  kind: "human" as const,
};

function questionsCard(
  status: "pending" | "answered" | "expired",
): DecisionMessageCard {
  const question = {
    questions: [
      {
        id: "hobby",
        input: "radio" as const,
        options: [
          { id: "walk", label: "Go for a walk" },
          { id: "home", label: "Rest at home" },
        ],
        prompt: "What would you rather do this weekend?",
      },
      {
        id: "day",
        input: "radio" as const,
        options: [
          { id: "sat", label: "Saturday" },
          { id: "sun", label: "Sunday" },
        ],
        prompt: "Which day?",
      },
    ],
  };
  const common = {
    card_type: "personal_notice" as const,
    decision_id: "decision-1",
    decision_owner: assignee,
    intent: "decision_requested" as const,
    kind: "question" as const,
    question,
    requester: {
      display_name: "Another Me",
      id: "actor_agent",
      kind: "agent" as const,
    },
    title: "Please answer a few easy questions.",
  };
  if (status === "pending") {
    return { ...common, status: "pending", version: 1 };
  }
  if (status === "expired") {
    return { ...common, status: "expired", version: 2 };
  }
  return {
    ...common,
    answer: {
      answers: { day: "sat", hobby: "walk" },
      decision: "submit",
    },
    decided_at: "2026-08-20T07:00:00Z",
    decided_by: assignee,
    status: "answered",
    version: 2,
  };
}

describe("QuestionDecision", () => {
  function renderCard(
    card: DecisionMessageCard,
    onDecision: (decision: unknown) => void = vi.fn(),
  ) {
    return render(
      <QuestionDecision
        card={card}
        currentActorId={assignee.id}
        messageId="message-1"
        onDecision={onDecision}
      />,
    );
  }

  it("localizes a legacy opening and submits the localized choice in zh-CN", async () => {
    const question = {
      id: "q1",
      input: "radio" as const,
      prompt: opening.question.source,
      options: [
        { id: "o1", label: opening.opening_review_code.source },
        { id: "o2", label: opening.opening_research_topic.source },
        { id: "o3", label: opening.opening_draft_writing.source },
      ],
    };
    const card = {
      ...questionsCard("pending"),
      title: opening.title.source,
      question: { questions: [question] },
    };
    const onDecision = vi.fn();
    renderCard(card, onDecision);
    expect(
      screen.getByRole("heading", { name: question.prompt }),
    ).toBeVisible();
    await act(() => setLanguage("zh-CN"));
    expect(decisionCardHeading(card, translate)).toBe(zhCN.agentOpening.title);
    expect(screen.getByText(zhCN.agentOpening.title)).toBeVisible();
    expect(screen.queryByText(opening.title.source)).toBeNull();
    expect(
      screen.getByRole("heading", { name: zhCN.agentOpening.question }),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", {
        name: zhCN.agentOpening.opening_review_code,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: zhCN.cards.send }));
    await vi.waitFor(() =>
      expect(onDecision).toHaveBeenCalledWith(
        expect.objectContaining({
          answers: { q1: zhCN.agentOpening.opening_review_code },
        }),
      ),
    );

    const receiptText = (settled: DecisionMessageCard) => {
      const view = render(
        <SettledCardReceipt
          card={settled}
          currentActorId={assignee.id}
          messageId="message-1"
          onDecision={vi.fn()}
          roomId="room-1"
          tenantId="tenant-1"
        />,
      );
      const text = view.container.textContent ?? "";
      view.unmount();
      return text;
    };

    const answeredById: DecisionMessageCard = {
      ...card,
      status: "answered",
      decided_by: assignee,
      answer: { decision: "submit", answers: { q1: "o1" } },
    };
    const noticeById = receiptText(answeredById);
    expect(noticeById).toContain(zhCN.agentOpening.question);
    expect(noticeById).toContain(zhCN.agentOpening.opening_review_code);
    const answeredByText: DecisionMessageCard = {
      ...answeredById,
      answer: {
        decision: "submit",
        answers: { q1: zhCN.agentOpening.opening_review_code },
      },
    };
    expect(receiptText(answeredByText)).toContain(
      zhCN.agentOpening.opening_review_code,
    );

    const ordinary = { ...answeredById, expires_at: "2099-01-01T00:00:00Z" };
    expect(decisionCardHeading(ordinary, translate)).toBe(card.title);
    expect(receiptText(ordinary)).toContain(question.prompt);
    expect(receiptText(ordinary)).toContain(question.options[0]!.label);
    const custom = {
      ...answeredById,
      question: {
        questions: [
          {
            ...question,
            options: [
              ...question.options.slice(0, 2),
              { id: "o3", label: "My own option" },
            ],
          },
        ],
      },
    };
    expect(decisionCardHeading(custom, translate)).toBe(custom.title);
    expect(receiptText(custom)).toContain(question.prompt);

    await act(() => setLanguage("en"));
    expect(
      screen.getByRole("heading", { name: question.prompt }),
    ).toBeVisible();
    expect(receiptText(answeredById)).toContain(question.options[0]!.label);
  });

  it("submits option IDs in English and localized labels in zh-CN for semantic opening keys", async () => {
    const options = [
      "opening_plan_week",
      "opening_track_project",
      "opening_write_scripts",
    ] as const;
    const card = {
      ...questionsCard("pending"),
      title: opening.title.source,
      question: {
        questions: [
          {
            id: "q1",
            input: "radio" as const,
            prompt: opening.question.source,
            options: options.map((id) => ({
              id,
              label: opening[id].source,
            })),
          },
        ],
      },
    };
    const onDecision = vi.fn();
    renderCard(card, onDecision);
    expect(
      screen.getByRole("heading", { name: opening.question.source }),
    ).toBeVisible();
    for (const id of options) {
      expect(
        screen.getByRole("button", { name: opening[id].source }),
      ).toBeVisible();
    }
    fireEvent.click(
      screen.getByRole("button", { name: opening.opening_plan_week.source }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await vi.waitFor(() =>
      expect(onDecision).toHaveBeenCalledWith(
        expect.objectContaining({ answers: { q1: "opening_plan_week" } }),
      ),
    );

    await act(() => setLanguage("zh-CN"));
    expect(
      screen.getByRole("heading", { name: zhCN.agentOpening.question }),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", {
        name: zhCN.agentOpening.opening_track_project,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: zhCN.cards.send }));
    await vi.waitFor(() =>
      expect(onDecision).toHaveBeenLastCalledWith(
        expect.objectContaining({
          answers: { q1: zhCN.agentOpening.opening_track_project },
        }),
      ),
    );

    await act(() => setLanguage("en"));
    fireEvent.click(
      screen.getByRole("button", {
        name: opening.opening_write_scripts.source,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await vi.waitFor(() =>
      expect(onDecision).toHaveBeenLastCalledWith(
        expect.objectContaining({
          answers: { q1: "opening_write_scripts" },
        }),
      ),
    );
  });

  it("lets the owner change a single choice before explicitly submitting", async () => {
    const onDecision = vi.fn();
    renderCard(questionsCard("pending"), onDecision);
    expect(
      screen.getByRole("heading", {
        level: 3,
        name: "What would you rather do this weekend?",
      }),
    ).toBeVisible();
    // Options carry no letter keys.
    expect(screen.queryByText("A")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Go for a walk" }));
    expect(
      screen.getByRole("button", { name: "Go for a walk" }),
    ).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(
      await screen.findByRole("heading", { name: "Which day?" }),
    ).toBeVisible();
    expect(onDecision).not.toHaveBeenCalled();
    const send = screen.getByRole("button", { name: "Send" });
    expect(send).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Sunday" }));
    fireEvent.click(screen.getByRole("button", { name: "Saturday" }));
    expect(onDecision).not.toHaveBeenCalled();
    fireEvent.click(send);
    expect(onDecision).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(onDecision).toHaveBeenCalled());
    expect(onDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        answers: { day: "sat", hobby: "walk" },
        decision: "submit",
      }),
    );
  });

  it("takes an answer of their own through Other… in place of an option", async () => {
    const onDecision = vi.fn();
    renderCard(questionsCard("pending"), onDecision);
    fireEvent.click(screen.getByRole("button", { name: "Other…" }));
    fireEvent.change(
      screen.getByRole("textbox", {
        name: "Your own answer to What would you rather do this weekend?",
      }),
      { target: { value: "Go hiking" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByRole("button", { name: "Sunday" }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await vi.waitFor(() => expect(onDecision).toHaveBeenCalled());
    expect(onDecision).toHaveBeenCalledWith(
      expect.objectContaining({ answers: { day: "sun", hobby: "Go hiking" } }),
    );
  });

  it("lets a multiple choice pick any options and add its own before sending", () => {
    const onDecision = vi.fn();
    const card = questionsCard("pending");
    renderCard(
      {
        ...card,
        question: {
          questions: [
            {
              id: "sides",
              input: "checkbox",
              options: [
                { id: "egg", label: "Egg" },
                { id: "tofu", label: "Tofu" },
              ],
              prompt: "Sides?",
            },
          ],
        },
      },
      onDecision,
    );
    expect(screen.getByText("Choose any")).toBeVisible();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Egg" }));
    expect(screen.getByRole("button", { name: "Egg" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Other…" }));
    fireEvent.change(
      screen.getByRole("textbox", { name: "Your own answer to Sides?" }),
      { target: { value: "Kimchi" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onDecision).toHaveBeenCalledWith(
      expect.objectContaining({ answers: { sides: ["egg", "Kimchi"] } }),
    );
  });

  it("collapses an answered question into a receipt and expands to show all answers", async () => {
    const card = questionsCard("answered");
    const { container, unmount } = renderCard(card);
    expect(container).toBeEmptyDOMElement();
    unmount();

    expect(isDecisionCardSettled(card)).toBe(true);
    render(
      <SettledCardReceipt
        card={card}
        currentActorId={assignee.id}
        messageId="message-1"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );
    const receipt = screen.getByRole("button", {
      name: /Answered What would you rather do this weekend\?/,
    });
    expect(receipt).toHaveTextContent("Go for a walk");

    fireEvent.click(receipt);
    expect(await screen.findByText("Which day?")).toBeVisible();
    expect(screen.getByText("Go for a walk")).toBeVisible();
    expect(screen.getByText("Saturday")).toBeVisible();
  });

  it("shows custom answers and historical answer.comment when expanding a settled receipt and across remounts", async () => {
    const card: DecisionMessageCard = {
      ...questionsCard("answered"),
      answer: {
        answers: { day: "sun", hobby: "Go hiking" },
        comment: "Back by six.",
        decision: "submit",
      },
    };
    const { unmount } = render(
      <SettledCardReceipt
        card={card}
        currentActorId="someone-else"
        messageId="message-1"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );
    const receipt = screen.getByRole("button", {
      name: /Answered What would you rather do this weekend\?/,
    });
    expect(receipt).toHaveTextContent("Go hiking");
    fireEvent.click(receipt);
    expect(await screen.findByText("Go hiking")).toBeVisible();
    expect(screen.getByText("Sunday")).toBeVisible();
    expect(screen.getByText("Back by six.")).toBeVisible();

    // Simulate reload / remount and verify comment remains accessible on expand.
    unmount();
    render(
      <SettledCardReceipt
        card={card}
        currentActorId="someone-else"
        messageId="message-1"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: /Answered What would you rather do this weekend\?/,
      }),
    );
    expect(await screen.findByText("Back by six.")).toBeVisible();
  });

  it("keeps a receipt when the question expires before the Room event", () => {
    renderCard({
      ...questionsCard("pending"),
      expires_at: "2001-01-01T00:00:00Z",
    });
    expect(screen.getByText("Expired")).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("announces a failed answer and leaves the draft available", async () => {
    renderCard(
      questionsCard("pending"),
      vi.fn().mockRejectedValue(new Error("Try again")),
    );
    for (const name of ["Go for a walk", "Next", "Sunday", "Send"]) {
      fireEvent.click(await screen.findByRole("button", { name }));
    }
    expect(await screen.findByRole("alert")).toHaveTextContent("Try again");
    expect(screen.getByRole("button", { name: "Sunday" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("shows an expired question receipt with its first prompt", () => {
    const expired = questionsCard("expired");
    expect(isDecisionCardSettled(expired)).toBe(true);
    render(
      <SettledCardReceipt
        card={expired}
        currentActorId={assignee.id}
        messageId="message-1"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );
    expect(
      screen.getByRole("button", {
        name: /Expired What would you rather do this weekend\?/,
      }),
    ).toBeVisible();
  });

  it("keeps a waiting question a card", () => {
    expect(isDecisionCardSettled(questionsCard("pending"))).toBe(false);
  });
});
