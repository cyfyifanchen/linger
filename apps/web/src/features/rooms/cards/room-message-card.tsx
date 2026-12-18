import { lazy, Suspense } from "react";

import type { RoomMessageCardProps } from "./room-message-card-contract";

const DecisionCard = lazy(async () => {
  const module = await import("./decision-card");
  return { default: module.DecisionCard };
});

/** Every Room card is a decision waiting on one Human. */
export function RoomMessageCard(props: RoomMessageCardProps) {
  return (
    <Suspense fallback={null}>
      <DecisionCard {...props} />
    </Suspense>
  );
}
