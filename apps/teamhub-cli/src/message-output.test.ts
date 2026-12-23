import { describe, expect, it } from "vitest";
import {
  renderMessageRead,
  renderMessageSearch,
  renderMessageDirect,
  renderMessageEmoji,
  renderMessageSequence,
  renderMessageSend,
} from "./message-output.js";
const message = {
  message_id: "message_one",
  inbox_id: "task:task.with:colon",
  author: "Alice",
  author_actor_id: "actor_alice",
  author_kind: "human",
  created_at: "2026-10-13T08:00:00Z",
  body: "Complete\nbody",
  segments: [{ type: "text", content: "Complete\nbody" }],
  context_message_ids: ["message_old", "message_hidden"],
  context_messages: [
    {
      message_id: "message_old",
      author: "Bob",
      body: 'Line\nwith tabs\tand "quotes"',
    },
  ],
  resource_references: [{ document_id: "document_one" }],
};
describe("message output", () => {
  it("shows complete content, direct reply context and explicit unavailable IDs", () => {
    const result = renderMessageRead({
      mode: "messages",
      requested_message_ids: ["message_one", "message_missing"],
      messages: [message],
      unavailable_message_ids: ["message_missing"],
      has_more: false,
    });
    expect(result).toContain("1 of 2 messages");
    expect(result).toContain("Target: --inbox task:task.with:colon");
    expect(result).toContain(
      'reply to message_id="message_old" Bob: "Line\\nwith tabs\\tand \\"quotes\\""'.replace(
        '\\"quotes',
        '\\"quotes',
      ),
    );
    expect(result).toContain(
      'reply to message_id="message_hidden" [unavailable]',
    );
    expect(result).toContain('Unavailable message IDs: ["message_missing"]');
    expect(result).not.toContain("Has more");
  });
  it("retains Thread root with no replies and pagination", () => {
    const result = renderMessageRead({
      mode: "inbox",
      root: message,
      messages: [],
      has_more: false,
    });
    expect(result).toContain("Root");
    expect(result).toContain("No replies found.");
    expect(result).toContain("Has more: no");
  });
  it("prints unchanged search and explicit Inbox filters without changing JSON", () => {
    const response = { messages: [], has_more: false };
    expect(
      renderMessageSearch(response, {
        query: " Query %_ ",
        inbox_ids: ["meta:actor_a:task_a"],
      }),
    ).toContain("Query:  Query %_ ");
    expect(renderMessageSearch(response, { query: "Q" })).toContain(
      "Inboxes: all authorized",
    );
    expect(response).toEqual({ messages: [], has_more: false });
  });
  it("keeps every direct ID and says queued for sequences", () => {
    const direct = renderMessageDirect({
      inbox_id: "room:room_sponsor",
      message_ids: ["message_a", "message_b"],
      room_created: true,
      duplicate_request: true,
      reason: "Original messages returned.",
    });
    expect(direct).toContain("Already accepted");
    expect(direct).toContain("message_a\n  message_b");
    expect(direct).toContain("Room created  true");
    expect(
      renderMessageSequence({
        inbox_id: "room_example",
        sequence_id: "sequence_one",
        duplicate_request: false,
      }),
    ).toContain("Presentation is queued.");
  });
  it("renders inbox names when present and keeps compact columns when absent", () => {
    const withNames = renderMessageRead({
      mode: "inboxes",
      inboxes: [
        { inbox_id: "room:room_1", kind: "room", name: "QA-CrossRoom-Target" },
        { inbox_id: "meta:actor_a:task_1", kind: "meta" },
      ],
    });
    expect(withNames).toBe(
      "2 inboxes\n\nINBOX  KIND  NAME\nroom:room_1  room  QA-CrossRoom-Target\nmeta:actor_a:task_1  meta",
    );
    const withoutNames = renderMessageRead({
      mode: "inboxes",
      inboxes: [{ inbox_id: "room:room_1", kind: "room" }],
    });
    expect(withoutNames).toBe("1 inboxes\n\nINBOX  KIND\nroom:room_1  room");
  });
  it("escapes newlines and control characters in inbox names so table rows cannot be spoofed", () => {
    const rendered = renderMessageRead({
      mode: "inboxes",
      inboxes: [
        {
          inbox_id: "room:room_1",
          kind: "room",
          name: "Safe\nroom:room_spoof  room  Fake\r\t\u0000\u001b\u007f",
        },
      ],
    });
    expect(rendered).toBe(
      "1 inboxes\n\nINBOX  KIND  NAME\nroom:room_1  room  Safe\\nroom:room_spoof  room  Fake\\r\\t\\u0000\\u001b\\u007f",
    );
    expect(rendered.split("\n")).toHaveLength(4);
  });
  it("does not invent duplicate status and retains complete tree resource identities", () => {
    expect(() => renderMessageDirect({ message_ids: [] })).toThrow(
      "duplicate-request",
    );
    const rendered = renderMessageSend({
      target: { type: "room", id: "room_example" },
      message_id: "message_one",
      duplicate_request: false,
      resources: [
        {
          kind: "tree",
          segment_index: 0,
          status: "published",
          publication_group_id: "group_one",
          root_placement_path: "reports",
          file_count: 1,
          directory_count: 0,
          total_bytes: 20,
          documents: [
            {
              relative_path: "nested/report.md",
              document_id: "document_report",
              document_version_id: "version_one",
            },
          ],
        },
      ],
    });
    expect(rendered).toContain(
      "nested/report.md  document_report  version_one",
    );
    expect(rendered).not.toContain("Duplicate request");
    const lines = rendered.split("\n");
    expect(lines.at(-2)).toBe("");
    expect(lines.at(-1)).toBe(
      "Next     Message delivered. If you still have more tool calls, files to attach, cards, or another message to send, run the next step now; otherwise end the turn immediately with no tool calls (a short silent reply like 'Done.' is fine; do not re-send this message).",
    );
  });
  it("appends turn-closing Next guidance for default, thread, card, and non-continuing sends without mutating inputs", () => {
    const expectedNext =
      "Next     Message delivered. If you still have more tool calls, files to attach, cards, or another message to send, run the next step now; otherwise end the turn immediately with no tool calls (a short silent reply like 'Done.' is fine; do not re-send this message).";
    const roomResult = {
      target: { type: "room", id: "room_example" },
      message_id: "message_one",
      duplicate_request: false,
      resources: [],
    };
    const withoutInput = renderMessageSend(roomResult);
    expect(withoutInput).toBe(
      [
        "Message accepted",
        "Target   --room room_example",
        "Message  message_one",
        expectedNext,
      ].join("\n"),
    );

    const falseInput = { continues: false };
    const withFalseContinues = renderMessageSend(roomResult, falseInput);
    expect(withFalseContinues.split("\n").at(-1)).toBe(expectedNext);

    const nonBooleanInput = { continues: "true" };
    const withNonBoolean = renderMessageSend(roomResult, nonBooleanInput);
    expect(withNonBoolean.split("\n").at(-1)).toBe(expectedNext);

    const threadResult = {
      target: { type: "thread", id: "thread_one" },
      message_id: "message_two",
      duplicate_request: false,
      resources: [],
    };
    const cardInput = { card_title: "Summary" };
    const threadCard = renderMessageSend(threadResult, cardInput);
    expect(threadCard).toBe(
      [
        "Message accepted",
        "Target   --thread thread_one",
        "Message  message_two",
        expectedNext,
      ].join("\n"),
    );

    expect(roomResult).toEqual({
      target: { type: "room", id: "room_example" },
      message_id: "message_one",
      duplicate_request: false,
      resources: [],
    });
    expect(falseInput).toEqual({ continues: false });
    expect(nonBooleanInput).toEqual({ continues: "true" });
    expect(cardInput).toEqual({ card_title: "Summary" });
  });
  it("distinguishes continuing, duplicate, and duplicate-continuing Next guidance on message send", () => {
    const continuing = renderMessageSend(
      {
        target: { type: "room", id: "room_example" },
        message_id: "message_ack",
        duplicate_request: false,
        resources: [],
      },
      { continues: true },
    );
    expect(continuing.split("\n").at(-1)).toBe(
      "Next     Acknowledgement delivered. Continue your remaining steps and send the final result when ready.",
    );
    expect(continuing).not.toContain("end the turn");

    const duplicateFinal = renderMessageSend({
      target: { type: "room", id: "room_example" },
      message_id: "message_dup",
      duplicate_request: true,
      reason: "Original message returned.",
      resources: [],
    });
    expect(duplicateFinal).toBe(
      [
        "Already accepted",
        "Target   --room room_example",
        "Message  message_dup",
        "Duplicate request: yes",
        "Reason: Original message returned.",
        "Next     Already delivered. Do not send this message again; if no further actions remain, end the turn immediately with no tool calls (a short silent reply like 'Done.' is fine).",
      ].join("\n"),
    );

    const duplicateContinuing = renderMessageSend(
      {
        target: { type: "room", id: "room_example" },
        message_id: "message_ack",
        duplicate_request: true,
        reason: "Original acknowledgement returned.",
        resources: [],
      },
      { continues: true },
    );
    expect(duplicateContinuing).toBe(
      [
        "Already accepted",
        "Target   --room room_example",
        "Message  message_ack",
        "Duplicate request: yes",
        "Reason: Original acknowledgement returned.",
        "Next     Acknowledgement was already delivered. Do not send it again; continue your remaining steps and send the final result when ready.",
      ].join("\n"),
    );
    expect(duplicateContinuing).not.toContain("end the turn");
  });
  it("renders Next guidance for direct messages, emoji reactions, and sequences", () => {
    const directFresh = renderMessageDirect({
      inbox_id: "room:room_sponsor",
      message_ids: ["message_a"],
      room_created: false,
      duplicate_request: false,
    });
    expect(directFresh).toBe(
      [
        "Direct messages accepted",
        "Target        room:room_sponsor",
        "Room created  false",
        "Messages      1",
        "  message_a",
        "Next          Direct messages delivered. If you still have more steps to run, continue now; otherwise end the turn immediately with no tool calls (a short silent reply like 'Done.' is fine).",
      ].join("\n"),
    );

    const directDuplicate = renderMessageDirect({
      inbox_id: "room:room_sponsor",
      message_ids: ["message_a"],
      room_created: false,
      duplicate_request: true,
      reason: "Original messages returned.",
    });
    expect(directDuplicate.split("\n").at(-1)).toBe(
      "Next          Already delivered. Do not send these direct messages again; if no further actions remain, end the turn immediately with no tool calls (a short silent reply like 'Done.' is fine).",
    );

    const emoji = renderMessageEmoji({
      accepted: true,
      message_id: "message_one",
      emoji: "ok_hand",
    });
    expect(emoji).toBe(
      [
        "Reacted :ok_hand: to message_one",
        "Next: Reaction delivered (a reaction is not a text reply). If the message still needs a reply or more work, run the next step now; otherwise end the turn immediately with no tool calls (a short silent reply like 'Done.' is fine).",
      ].join("\n"),
    );

    const sequenceFresh = renderMessageSequence({
      inbox_id: "room:room_example",
      sequence_id: "sequence_one",
      duplicate_request: false,
    });
    expect(sequenceFresh).toBe(
      [
        "Sequence accepted",
        "Room      room_example",
        "Sequence  sequence_one",
        "Presentation is queued.",
        "Next      Sequence queued. If you still have more steps to run, continue now; otherwise end the turn immediately with no tool calls (a short silent reply like 'Done.' is fine).",
      ].join("\n"),
    );

    const sequenceDuplicate = renderMessageSequence({
      inbox_id: "room:room_example",
      sequence_id: "sequence_one",
      duplicate_request: true,
      reason: "Original sequence returned.",
    });
    expect(sequenceDuplicate).toBe(
      [
        "Already accepted",
        "Room      room_example",
        "Sequence  sequence_one",
        "Presentation is queued.",
        "Duplicate request: yes",
        "Reason: Original sequence returned.",
        "Next      Already queued. Do not queue this sequence again; if no further actions remain, end the turn immediately with no tool calls (a short silent reply like 'Done.' is fine).",
      ].join("\n"),
    );
  });
  it("still rejects missing or unexplained duplicate_request across send, direct, and sequence", () => {
    expect(() =>
      renderMessageSend({
        target: { type: "room", id: "room_one" },
        message_id: "message_one",
        resources: [],
      }),
    ).toThrow("duplicate-request");
    expect(() =>
      renderMessageSend(
        {
          target: { type: "room", id: "room_one" },
          message_id: "message_one",
          duplicate_request: true,
          reason: "   ",
          resources: [],
        },
        { continues: true },
      ),
    ).toThrow("explain the duplicate request");

    expect(() =>
      renderMessageDirect({
        inbox_id: "room:room_sponsor",
        message_ids: ["message_a"],
        room_created: false,
      }),
    ).toThrow("duplicate-request");
    expect(() =>
      renderMessageDirect({
        inbox_id: "room:room_sponsor",
        message_ids: ["message_a"],
        room_created: false,
        duplicate_request: true,
        reason: "",
      }),
    ).toThrow("explain the duplicate request");

    expect(() =>
      renderMessageSequence({
        inbox_id: "room:room_example",
        sequence_id: "sequence_one",
      }),
    ).toThrow("duplicate-request");
    expect(() =>
      renderMessageSequence({
        inbox_id: "room:room_example",
        sequence_id: "sequence_one",
        duplicate_request: true,
      }),
    ).toThrow("explain the duplicate request");
  });
});

it("preserves Room report routing in readable message output", () => {
  const route = {
    handoff_id: "handoff_one",
    room_id: "room_travel",
    room_name: "Travel",
    state: "waiting_for_user",
  };
  const rendered = renderMessageRead({
    mode: "messages",
    messages: [
      {
        message_id: "message_report",
        inbox_id: "room:room_direct",
        author: "Linger",
        author_kind: "agent",
        author_actor_id: "actor_linger",
        body: "What is the budget?",
        room_handoff: route,
      },
    ],
    has_more: false,
  });
  expect(rendered).toContain(`room_handoff=${JSON.stringify(route)}`);
});
