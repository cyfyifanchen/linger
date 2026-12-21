import { defineGlobalProperty } from "@/test/global-properties";
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { tenantAgentsQueryOptions } from "../room-queries";
import { COMPOSE_WARMUP_DWELL_MS } from "../use-room-presence";

import {
  createTestStorage,
  createTestTeamHubRuntime,
  renderRoomChat,
  testQueryClient,
} from "./room-chat.fixtures";

beforeEach(() => {
  defineGlobalProperty(window, "localStorage", {
    configurable: true,
    value: createTestStorage(),
  });
  defineGlobalProperty(window, "sessionStorage", {
    configurable: true,
    value: createTestStorage(),
  });
});

afterEach(() => {
  vi.useRealTimers();
});

async function composePresenceRequests(
  fixture: ReturnType<typeof createTestTeamHubRuntime>,
) {
  const payloads = await Promise.all(
    fixture.server
      .requestsTo("POST", "/v0/rooms/{roomId}/presence")
      .map(async (request) => {
        const text = await request.clone().text();
        return {
          roomId: new URL(request.url).pathname.split("/")[3],
          body: text ? (JSON.parse(text) as { intent?: string }) : undefined,
        };
      }),
  );
  return payloads.filter((entry) => entry.body?.intent === "compose");
}

function setRoomMemberActors(
  fixture: ReturnType<typeof createTestTeamHubRuntime>,
  roomId: string,
  actorIds: readonly string[],
) {
  const existing = fixture.seed.membersByRoom.get("room-all") ?? [];
  const members = actorIds.map((actorId) => {
    const template = existing.find((member) => member.actor.id === actorId);
    if (!template) {
      throw new Error(`missing seed actor ${actorId}`);
    }
    return { ...template, room_id: roomId };
  });
  fixture.seed.membersByRoom.set(roomId, members);
}

async function renderColdRoomAndType(
  fixture: ReturnType<typeof createTestTeamHubRuntime>,
  roomId: string,
) {
  fixture.seed.messagesByRoom.set(roomId, []);
  fixture.seed.runStatusesByRoom.set(roomId, []);
  fixture.server.on("POST", "/v0/rooms/{roomId}/presence", () => undefined);

  const queryClient = testQueryClient();
  await queryClient.ensureQueryData(
    tenantAgentsQueryOptions(fixture.client, "tenant-northstar"),
  );
  await renderRoomChat(
    fixture,
    queryClient,
    `/t/tenant-northstar/rooms/${roomId}/chat`,
  );

  const composer = await screen.findByLabelText("Message Room");
  vi.useFakeTimers();
  act(() => {
    fireEvent.change(composer, { target: { value: "hi" } });
  });
  act(() => {
    vi.advanceTimersByTime(COMPOSE_WARMUP_DWELL_MS + 50);
  });
  vi.useRealTimers();
}

describe("RoomChat compose warm-up trigger scope", () => {
  it("enables compose warm-up for a cold Direct Room with 1 Agent", async () => {
    const fixture = createTestTeamHubRuntime();
    await renderColdRoomAndType(fixture, "room-dm-codex");

    expect(await composePresenceRequests(fixture)).toEqual([
      { roomId: "room-dm-codex", body: { intent: "compose" } },
    ]);
  });

  it("disables compose warm-up for a non-direct group Room with 1 ordinary general Agent", async () => {
    const fixture = createTestTeamHubRuntime();
    setRoomMemberActors(fixture, "room-enterprise-readiness", [
      "actor-jenny",
      "actor-codex",
    ]);
    await renderColdRoomAndType(fixture, "room-enterprise-readiness");

    expect(await composePresenceRequests(fixture)).toEqual([]);
  });

  it("enables compose warm-up for a non-direct group Room with 1 Another Me Agent", async () => {
    const fixture = createTestTeamHubRuntime();
    setRoomMemberActors(fixture, "room-enterprise-readiness", [
      "actor-jenny",
      "actor-delegate",
    ]);
    await renderColdRoomAndType(fixture, "room-enterprise-readiness");

    expect(await composePresenceRequests(fixture)).toEqual([
      { roomId: "room-enterprise-readiness", body: { intent: "compose" } },
    ]);
  });

  it("disables compose warm-up for a non-direct group Room with 2 Agents even if one is Another Me", async () => {
    const fixture = createTestTeamHubRuntime();
    setRoomMemberActors(fixture, "room-enterprise-readiness", [
      "actor-jenny",
      "actor-delegate",
      "actor-codex",
    ]);
    await renderColdRoomAndType(fixture, "room-enterprise-readiness");

    expect(await composePresenceRequests(fixture)).toEqual([]);
  });
});
