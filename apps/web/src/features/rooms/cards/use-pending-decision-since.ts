import { useEffect, useMemo, useState } from "react";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { knownRoomMessageCard } from "./room-message-card-contract";

export function usePendingDecisionSince(
  messages: readonly TeamHubMessage[],
  currentActorId: string | undefined,
) {
  // Re-read the clock when the next pending card lapses, so an expired card
  // stops holding its Agent's line at waiting without a new Message.
  const [now, setNow] = useState(Date.now);
  const pending = useMemo(
    () => pendingDecisionsByRequester(messages, currentActorId, now),
    [messages, currentActorId, now],
  );
  useEffect(() => {
    if (pending.nextExpiry === undefined) return;
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.max(0, pending.nextExpiry - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [pending.nextExpiry]);
  return pending.since;
}

/**
 * The decision cards in these Messages that still wait on `ownerId`: for each
 * requesting Agent, when its newest one was posted, and when the first of
 * them lapses. Cards another Human decides are left out, since this Human
 * cannot answer them.
 */
export function pendingDecisionsByRequester(
  messages: readonly TeamHubMessage[],
  ownerId: string | undefined,
  now: number,
): { since: ReadonlyMap<string, string>; nextExpiry?: number } {
  const since = new Map<string, string>();
  let nextExpiry: number | undefined;
  if (!ownerId) return { since };
  for (const { card: raw, created_at } of messages) {
    const card = knownRoomMessageCard(raw);
    if (card?.status !== "pending" || card.decision_owner.id !== ownerId)
      continue;
    // Non-blocking search_key tip cards never pause or wake the Agent.
    if (
      card.kind === "search_key" &&
      (card.search_key?.reason === "setup_tip" ||
        card.search_key?.reason === "quota_tip")
    )
      continue;
    const expiry = card.expires_at ? Date.parse(card.expires_at) : undefined;
    if (expiry !== undefined && expiry <= now) continue;
    if (
      expiry !== undefined &&
      (nextExpiry === undefined || expiry < nextExpiry)
    )
      nextExpiry = expiry;
    const newest = since.get(card.requester.id);
    if (!newest || Date.parse(newest) < Date.parse(created_at))
      since.set(card.requester.id, created_at);
  }
  return nextExpiry === undefined ? { since } : { since, nextExpiry };
}
