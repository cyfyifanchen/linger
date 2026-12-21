import { describe, expect, it } from "vitest";

import {
  hasSingleWakeableAgentForCompose,
  shouldWarnNoAgentMention,
  shouldWarnNoAgentMentionInThread,
} from "./room-chat-composer-section";

const base = {
  agentDirectoryReady: true,
  direct: false,
  memberAgentTypes: ["general"],
  mentionOptionKinds: ["agent", "human"],
};

describe("shouldWarnNoAgentMention", () => {
  it("warns in a collaboration Room with a mentionable general Agent", () => {
    expect(shouldWarnNoAgentMention(base)).toBe(true);
  });

  it("never warns in a Direct Room", () => {
    expect(shouldWarnNoAgentMention({ ...base, direct: true })).toBe(false);
  });

  it("does not warn when an Another Me member wakes without a mention", () => {
    expect(
      shouldWarnNoAgentMention({
        ...base,
        memberAgentTypes: ["general", "anotherme"],
      }),
    ).toBe(false);
  });

  it("does not warn before the Agent directory loads", () => {
    expect(
      shouldWarnNoAgentMention({ ...base, agentDirectoryReady: false }),
    ).toBe(false);
  });

  it("does not warn when no Agent is actually mentionable", () => {
    expect(
      shouldWarnNoAgentMention({ ...base, mentionOptionKinds: ["human"] }),
    ).toBe(false);
  });
});

describe("shouldWarnNoAgentMentionInThread", () => {
  it("warns in a collaboration Thread with a mentionable Agent", () => {
    expect(
      shouldWarnNoAgentMentionInThread({
        direct: false,
        mentionOptionKinds: ["agent", "human"],
      }),
    ).toBe(true);
  });

  it("warns even when an Another Me is a member, because a Thread skips it", () => {
    expect(
      shouldWarnNoAgentMentionInThread({
        direct: false,
        mentionOptionKinds: ["agent"],
      }),
    ).toBe(true);
  });

  it("does not warn in a Direct Thread or with no mentionable Agent", () => {
    expect(
      shouldWarnNoAgentMentionInThread({
        direct: true,
        mentionOptionKinds: ["agent"],
      }),
    ).toBe(false);
    expect(
      shouldWarnNoAgentMentionInThread({
        direct: false,
        mentionOptionKinds: ["human"],
      }),
    ).toBe(false);
  });
});

describe("hasSingleWakeableAgentForCompose", () => {
  it("enables compose warm-up in a Direct Room with an Agent peer", () => {
    expect(
      hasSingleWakeableAgentForCompose({
        agentDirectoryReady: false,
        direct: true,
        directPeerKind: "agent",
        memberAgentTypes: [],
      }),
    ).toBe(true);
    expect(
      hasSingleWakeableAgentForCompose({
        agentDirectoryReady: true,
        direct: true,
        directPeerKind: "human",
        memberAgentTypes: [],
      }),
    ).toBe(false);
  });

  it("disables compose warm-up in a non-direct Room with 1 ordinary general Agent", () => {
    expect(
      hasSingleWakeableAgentForCompose({
        agentDirectoryReady: true,
        direct: false,
        memberAgentTypes: ["general"],
      }),
    ).toBe(false);
  });

  it("enables compose warm-up in a non-direct Room with 1 Another Me Agent once directory loads", () => {
    expect(
      hasSingleWakeableAgentForCompose({
        agentDirectoryReady: true,
        direct: false,
        memberAgentTypes: ["anotherme"],
      }),
    ).toBe(true);
    expect(
      hasSingleWakeableAgentForCompose({
        agentDirectoryReady: false,
        direct: false,
        memberAgentTypes: ["anotherme"],
      }),
    ).toBe(false);
  });

  it("disables compose warm-up in a non-direct Room with 2 Agents even when one is Another Me", () => {
    expect(
      hasSingleWakeableAgentForCompose({
        agentDirectoryReady: true,
        direct: false,
        memberAgentTypes: ["anotherme", "general"],
      }),
    ).toBe(false);
    expect(
      hasSingleWakeableAgentForCompose({
        agentDirectoryReady: true,
        direct: false,
        memberAgentTypes: ["anotherme", "anotherme"],
      }),
    ).toBe(false);
  });
});
