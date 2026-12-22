import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { COMPOSIO_LOGO_URL } from "@/features/apps/app-icon-registry";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { SettledCardReceipt } from "./card-receipt";
import type { DecisionMessageCard } from "./room-message-card-contract";

const owner = { display_name: "Alice", id: "alice", kind: "human" as const };
const agent = { display_name: "Linger", id: "linger", kind: "agent" as const };

function baseCard(
  overrides: Partial<DecisionMessageCard>,
): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    decision_id: "dec-1",
    decision_owner: owner,
    intent: "decision_requested",
    kind: "runtime_permission",
    requester: agent,
    runtime_permission: {
      input: '{"command":"pnpm --filter @linger/web check"}',
      kind: "code",
      rationale: "Run full web checks before pushing",
      title: "Run full web checks",
      tool: "shell",
    },
    status: "approved",
    title: "Run full web checks",
    version: 2,
    ...overrides,
  };
}

describe("SettledCardReceipt", () => {
  it("renders a 40px receipt that expands in place to the original card and collapses back", async () => {
    render(
      <SettledCardReceipt
        card={baseCard({
          answer: { comment: "Not now", decision: "deny" },
          status: "denied",
        })}
        currentActorId="alice"
        messageId="msg-1"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );

    const receipt = screen.getByRole("button", {
      name: /Declined Run full web checks/,
    });
    expect(receipt).toHaveClass("card-receipt");
    expect(receipt).toHaveTextContent("Not now");
    expect(receipt).toHaveTextContent("View");

    fireEvent.click(receipt);
    const region = await screen.findByRole("region", {
      name: "Permission request",
    });
    expect(region).toBeVisible();
    expect(screen.getByText(/Not allowed/)).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Collapse" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Declined Run full web checks/ }),
      ).toBeVisible(),
    );
  });

  it.each([
    [
      { outcome_code: "withdrawn_by_agent", status: "expired" as const },
      /Withdrawn Run full web checks/,
    ],
    [
      { outcome_code: "stopped_by_user", status: "expired" as const },
      /Stopped Run full web checks/,
    ],
    [{ status: "expired" as const }, /Expired Run full web checks/],
  ])("renders %j terminal receipt cleanly", (overrides, label) => {
    render(
      <SettledCardReceipt
        card={baseCard(overrides)}
        currentActorId="alice"
        messageId="msg-1"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );
    expect(screen.getByRole("button", { name: label })).toHaveClass(
      "card-receipt",
    );
  });

  it("uses the same expiry rule for collapsed receipts and expanded cards on timed, consumed, and always approvals", async () => {
    // 1. Timed once-approval past expires_at: BOTH collapsed and expanded show Expired.
    const { unmount: unmountExpired } = render(
      <SettledCardReceipt
        card={baseCard({
          answer: { approval_scope: "once", decision: "approve" },
          expires_at: "2001-01-01T00:00:00Z",
          status: "approved",
        })}
        currentActorId="alice"
        messageId="msg-exp"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );
    const expiredReceipt = screen.getByRole("button", {
      name: /Expired Run full web checks/,
    });
    expect(expiredReceipt).toBeVisible();
    fireEvent.click(expiredReceipt);
    expect(await screen.findByText("Expired")).toBeVisible();
    unmountExpired();

    // 2. Consumed grant with past expires_at stays Allowed in both views.
    const { unmount: unmountConsumed } = render(
      <SettledCardReceipt
        card={baseCard({
          answer: { approval_scope: "once", decision: "approve" },
          expires_at: "2001-01-01T00:00:00Z",
          status: "consumed",
        })}
        currentActorId="alice"
        messageId="msg-used"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );
    const consumedReceipt = screen.getByRole("button", {
      name: /Allowed Run full web checks/,
    });
    expect(consumedReceipt).toBeVisible();
    fireEvent.click(consumedReceipt);
    expect(await screen.findByText(/Allowed once · Used/)).toBeVisible();
    unmountConsumed();

    // 3. Always-allowed grant with past expires_at stays Always allowed in both views.
    render(
      <SettledCardReceipt
        card={baseCard({
          answer: { approval_scope: "always", decision: "approve" },
          expires_at: "2001-01-01T00:00:00Z",
          status: "approved",
        })}
        currentActorId="alice"
        messageId="msg-always"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );
    const alwaysReceipt = screen.getByRole("button", {
      name: /Allowed Run full web checks/,
    });
    expect(alwaysReceipt).toHaveTextContent("Always allowed");
    fireEvent.click(alwaysReceipt);
    expect(await screen.findByText("Always allowed")).toBeVisible();
  });

  it("shows the actually authorized account on connection_auth receipts instead of the requested account, and omits unconfirmed accounts", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.seed.externalSources.connections = [
      {
        auto_reminders: false,
        created_at: "2026-10-01T00:00:00Z",
        id: "notion-a",
        identity_label: "requested@acme.test",
        provider: "notion",
        revision: 1,
        status: "active",
        updated_at: "2026-10-01T00:00:00Z",
      },
      {
        auto_reminders: false,
        created_at: "2026-10-02T00:00:00Z",
        id: "notion-b",
        identity_label: "actual@personal.test",
        provider: "notion",
        revision: 1,
        status: "active",
        updated_at: "2026-10-02T00:00:00Z",
      },
    ];
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const authCard: DecisionMessageCard = {
      card_type: "personal_notice",
      connection_auth: {
        account: "requested@acme.test",
        app_key: "notion",
        connection_id: "notion-b",
      },
      decision_id: "auth-1",
      decision_owner: owner,
      intent: "decision_requested",
      kind: "connection_auth",
      requester: agent,
      status: "succeeded",
      title: "Connect Notion",
      version: 2,
    };

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <SettledCardReceipt
            card={authCard}
            currentActorId="alice"
            messageId="msg-auth"
            onDecision={vi.fn()}
            roomId="room-1"
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const receipt = screen.getByRole("button", { name: /Authorized Notion/ });
    await waitFor(() =>
      expect(receipt).toHaveTextContent("actual@personal.test"),
    );
    expect(receipt).not.toHaveTextContent("requested@acme.test");

    // When the authorized connection ID is no longer present, omit secondary instead of falling back to the requested account.
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <SettledCardReceipt
            card={{
              ...authCard,
              connection_auth: {
                account: "requested@acme.test",
                app_key: "notion",
                connection_id: "notion-deleted",
              },
            }}
            currentActorId="alice"
            messageId="msg-auth"
            onDecision={vi.fn()}
            roomId="room-1"
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(
      screen.getByRole("button", { name: /Authorized Notion/ }),
    ).not.toHaveTextContent("requested@acme.test");
  });

  it("renders the Composio brand logo on provider_key receipts", () => {
    const { container } = render(
      <SettledCardReceipt
        card={{
          answer: { decision: "configured" },
          card_type: "personal_notice",
          decision_id: "prov-1",
          decision_owner: owner,
          intent: "decision_requested",
          kind: "provider_key",
          provider_key: {},
          requester: agent,
          status: "answered",
          title: "Add a Composio API key",
          version: 2,
        }}
        currentActorId="alice"
        messageId="msg-prov"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );
    expect(
      container.querySelector(`img[src="${COMPOSIO_LOGO_URL}"]`),
    ).not.toBeNull();
  });

  it("expands a settled question receipt read-only with its note and collapses back", async () => {
    const questionCard: DecisionMessageCard = {
      answer: {
        answers: { day: "thu" },
        comment: "Prefer after 10am",
        decision: "submit",
      },
      card_type: "personal_notice",
      decision_id: "q-1",
      decision_owner: owner,
      intent: "decision_requested",
      kind: "question",
      question: {
        questions: [
          {
            id: "day",
            input: "radio",
            options: [
              { id: "thu", label: "Thursday morning" },
              { id: "fri", label: "Friday afternoon" },
            ],
            prompt: "Which day works best?",
          },
        ],
      },
      requester: agent,
      status: "answered",
      title: "Schedule interview",
      version: 2,
    };

    render(
      <SettledCardReceipt
        card={questionCard}
        currentActorId="alice"
        messageId="msg-q"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );

    const receipt = screen.getByRole("button", {
      name: /Answered Which day works best\?/,
    });
    expect(receipt).toHaveTextContent("Thursday morning");
    fireEvent.click(receipt);
    expect(
      await screen.findByRole("region", {
        name: "Human interaction requested",
      }),
    ).toBeVisible();
    expect(screen.getByText("Thursday morning")).toBeVisible();
    expect(screen.getByText("Prefer after 10am")).toBeVisible();
    expect(screen.getByText("Done")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Collapse" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Answered Which day works best\?/ }),
      ).toBeVisible(),
    );
  });

  it("includes the first question prompt in expired, withdrawn, and stopped question receipts when title is blank", () => {
    const expiredQuestion: DecisionMessageCard = {
      card_type: "personal_notice",
      decision_id: "q-exp",
      decision_owner: owner,
      intent: "decision_requested",
      kind: "question",
      question: {
        questions: [
          {
            id: "release",
            input: "radio",
            options: [{ id: "now", label: "Ship now" }],
            prompt: "When should we cut the release?",
          },
        ],
      },
      requester: agent,
      status: "expired",
      title: "",
      version: 2,
    };

    const { rerender } = render(
      <SettledCardReceipt
        card={expiredQuestion}
        currentActorId="alice"
        messageId="msg-q-exp"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );
    expect(
      screen.getByRole("button", {
        name: /Expired When should we cut the release\?/,
      }),
    ).toHaveClass("card-receipt");

    rerender(
      <SettledCardReceipt
        card={{ ...expiredQuestion, outcome_code: "withdrawn_by_agent" }}
        currentActorId="alice"
        messageId="msg-q-exp"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );
    expect(
      screen.getByRole("button", {
        name: /Withdrawn When should we cut the release\?/,
      }),
    ).toHaveClass("card-receipt");
  });
});
