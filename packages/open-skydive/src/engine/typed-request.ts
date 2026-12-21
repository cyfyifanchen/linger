import type { ModelAdapter, PlannerTurnInput } from "../models/adapters.js";

type TypedDecision =
  | { readonly kind: "desktop" }
  | { readonly kind: "reply"; readonly text: string };

function parseDecision(raw: string): TypedDecision | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || !("kind" in value))
    return undefined;
  if (value.kind === "desktop" && Object.keys(value).length === 1)
    return { kind: "desktop" };
  if (
    value.kind === "reply" &&
    "text" in value &&
    typeof value.text === "string" &&
    value.text.trim() &&
    Object.keys(value).length === 2
  )
    return { kind: "reply", text: value.text.trim() };
  return undefined;
}

/** A reply is display data. Only a separate, fresh observation can produce input. */
export async function resolveTypedRequest(
  model: ModelAdapter,
  input: Pick<
    PlannerTurnInput,
    "turnId" | "coordinateSpace" | "userText" | "systemPrompt" | "onUsage"
  >,
  signal: AbortSignal,
  onOutput: () => void,
  onInvalid: () => void,
): Promise<TypedDecision | undefined> {
  for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
    let raw = "";
    for await (const chunk of model.planStream(
      {
        ...input,
        purpose: "typed_request",
        mode: "guide",
        turnId: input.turnId + "-text-" + attempt,
        taskSignal: signal,
        requiresVision: false,
        forceThreadRotation: attempt > 0,
        ...(attempt
          ? {
              validationFeedback:
                "The last response was invalid. Return one JSON object of the required shape, with no additional fields or command lines.",
            }
          : {}),
      },
      signal,
    )) {
      if (signal.aborted) return;
      if (chunk.length) onOutput();
      raw += chunk;
      if (raw.length > 65_536) break;
    }
    if (signal.aborted) return;
    const decision = raw.length <= 65_536 ? parseDecision(raw) : undefined;
    if (decision) return decision;
    onInvalid();
  }
  return undefined;
}
