import {
  findRuntimeModelMatch,
  managedPiModelSource,
  normalizeLocalPiModel,
  sameLocalPiModel,
} from "@linger/service-kit/local-pi-model";
import type { LocalModelsView } from "@/features/local-models/local-models-queries";
import {
  blockedReason,
  hasMemoryFitShortfall,
  isStandbyNoRoomModel,
  loadCheck,
  poolOf,
} from "@/features/local-models/local-models-rules";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";

import type { LocalComputer } from "../members/agent-move-target";
import { confirmedRuntimeModel } from "../members/use-agent-model-selection";

type Runtime = TeamHubTenantAgent["runtime"];

export function imageCapability(
  runtime: Runtime,
  computer?: LocalComputer,
  selectedVision?: boolean,
) {
  const type = runtime.placement?.runtime_type;
  if (!type || runtime.placement?.type !== "local") return;
  const catalog = computer?.runtimes.find((item) => item.type === type);
  const match = confirmedRuntimeModel(catalog?.models, type, runtime.model);
  const support = computer ? match?.supports_vision : selectedVision;
  if (support === false) return { model: match, textOnly: true };
  if (support === true) return;
  const selector = match?.id ?? runtime.model;
  if (
    type === "pi" &&
    (managedPiModelSource(selector) ||
      selector.startsWith("localmodels-") ||
      selector.startsWith("localmodels/") ||
      selector === "pi-default")
  ) {
    return { model: match, textOnly: false };
  }
}

// Pi splits at the first slash. The rest can be a provider-specific path.
// Legacy source selectors resolve a default, never a particular installation.
function librarySelector(raw: string | undefined) {
  const selector = normalizeLocalPiModel(raw);
  if (
    !selector ||
    selector === "localmodels/localmodels-agent" ||
    selector === "localmodels/localmodels-byok"
  )
    return;
  const slash = selector.indexOf("/");
  if (slash <= 0 || !selector.slice(slash + 1).trim()) return;
  const provider = selector.slice(0, slash);
  if (
    provider === "localmodels" ||
    provider === "localmodels-library" ||
    provider === "localmodels-llm" ||
    provider.startsWith("localmodels-lib-")
  )
    return selector;
}

export const inventoryFreshnessMs = 30_000;

export interface InventoryObservation {
  observedAt: number;
  confirmedAt?: number;
}

// The Computer and browser can disagree about wall time. A recent first
// report can be used immediately. Otherwise wait for the Computer's clock
// to advance from the initial snapshot, even if that clock runs behind.
// If a future-skewed observation was recorded before the Computer's clock
// was corrected, accept a fresh normal-time snapshot and rebase.
export function currentObservation(
  view: LocalModelsView,
  previous?: InventoryObservation,
): InventoryObservation | undefined {
  const observedAt = Date.parse(view.observed_at ?? "");
  if (!Number.isFinite(observedAt)) return;
  const now = Date.now();
  const age = now - observedAt;
  if (previous) {
    if (observedAt < previous.observedAt) {
      if (
        previous.observedAt - now > inventoryFreshnessMs &&
        Math.abs(age) <= inventoryFreshnessMs
      ) {
        return {
          observedAt,
          confirmedAt: performance.now() - Math.max(0, age),
        };
      }
      return;
    }
    if (observedAt === previous.observedAt) return previous;
    return { observedAt, confirmedAt: performance.now() };
  }
  if (Math.abs(age) > inventoryFreshnessMs) return { observedAt };
  return { observedAt, confirmedAt: performance.now() - Math.max(0, age) };
}

export function installedVisionModels(
  registration: TeamHubTenantAgent,
  computer?: LocalComputer,
  view?: LocalModelsView,
  latestObservation?: InventoryObservation,
) {
  const { runtime, agent_management_id } = registration;
  const placement = runtime.placement;
  const pi = computer?.runtimes.find((item) => item.type === "pi");
  const choices: {
    id: string;
    name: string;
    loaded: boolean;
    allowed: readonly string[];
  }[] = [];
  if (computer?.status === "offline" || view?.computer.status === "offline")
    return { choices, reason: "offline" as const };
  if (
    !computer ||
    placement?.type !== "local" ||
    placement.computer_id !== computer.computer_id ||
    computer.upgrade_required ||
    pi?.status !== "ready" ||
    !computer.workspace_grants.some(
      (grant) =>
        grant.grant_id === placement.workspace_grant_id &&
        grant.mode === "workspace-write",
    ) ||
    !view?.available ||
    !view.viewer_is_owner ||
    view.computer.status !== "online" ||
    view.computer.computer_id !== computer.computer_id
  )
    return { choices, reason: "unavailable" as const };
  const observation = currentObservation(view, latestObservation);
  if (observation?.confirmedAt === undefined)
    return { choices, reason: "stale" as const };

  // A saved default can point at an installed model even when the selectors differ.
  const current =
    placement.runtime_type === "pi"
      ? confirmedRuntimeModel(pi.models, "pi", runtime.model)
      : undefined;
  if (
    !current &&
    placement.runtime_type === "pi" &&
    findRuntimeModelMatch(pi.models, "pi", runtime.model)
  )
    return { choices, reason: "unavailable" as const };
  let currentIdle = false;
  let reason: "unavailable" | "memory" | "loading" | "failed" = "unavailable";
  const selectable = new Map<string, (typeof pi.models)[number] | undefined>();
  for (const item of pi.models) {
    const id = normalizeLocalPiModel(item.id);
    selectable.set(id, selectable.has(id) ? undefined : item);
  }
  const counts = new Map<string, number>();
  for (const { model } of view.models) {
    const id = normalizeLocalPiModel(model.pi_model);
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  for (const { model, used_by } of view.models) {
    if (model.vision !== true) continue;
    if (
      model.state === "loading" ||
      model.state === "downloading" ||
      model.concurrency_probing
    ) {
      reason = "loading";
      continue;
    }
    if (model.state === "failed") {
      reason = "failed";
      continue;
    }
    if (model.state !== "loaded" && model.state !== "idle") continue;
    const selector = librarySelector(model.pi_model);
    if (!selector || counts.get(selector) !== 1) continue;
    const target = selectable.get(selector);
    if (
      !target ||
      target.supports_vision === false ||
      model.error ||
      model.storage?.files_present === false ||
      model.storage?.files.some((file) => !file.present) ||
      (model.availability.reason && blockedReason(model) === "unsupported")
    )
      continue;
    if (
      hasMemoryFitShortfall(model) ||
      isStandbyNoRoomModel(model) ||
      (model.state === "idle" &&
        (model.fits_now === false ||
          !poolOf(view, model.pool) ||
          loadCheck(view, model)))
    ) {
      reason = "memory";
      continue;
    }
    if (sameLocalPiModel(current?.id ?? runtime.model, selector)) {
      // The daemon omits runtime vision for idle library rows. Only the
      // same loadable row we could offer as a switch confirms idle support.
      currentIdle = model.state === "idle" && current?.id === target.id;
      continue;
    }
    if (used_by.some((user) => user.agent_id === agent_management_id)) continue;
    choices.push({
      id: target.id,
      allowed: target.allowed_reasoning_effort ?? [],
      name: model.display_name?.trim() || model.name,
      loaded: model.state === "loaded",
    });
  }
  choices.sort((a, b) => Number(b.loaded) - Number(a.loaded));
  return { choices, reason, currentIdle, observation };
}
