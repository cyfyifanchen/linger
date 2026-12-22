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

export function imageCapability(runtime: Runtime, computer?: LocalComputer) {
  const type = runtime.placement?.runtime_type;
  if (!type || runtime.placement?.type !== "local") return;
  const catalog = computer?.runtimes.find((item) => item.type === type);
  const match = confirmedRuntimeModel(catalog?.models, type, runtime.model);
  if (match?.supports_vision === false) return { model: match, textOnly: true };
  if (match?.supports_vision === true) return;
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

export function installedVisionModels(
  registration: TeamHubTenantAgent,
  computer?: LocalComputer,
  view?: LocalModelsView,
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
    view.computer.status !== "online" ||
    view.computer.computer_id !== computer.computer_id ||
    !view.observed_at ||
    !Number.isFinite(Date.parse(view.observed_at))
  )
    return { choices, reason: "unavailable" as const };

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
    const selector = normalizeLocalPiModel(model.pi_model);
    if (
      !selector ||
      counts.get(selector) !== 1 ||
      !(
        selector.startsWith("localmodels-lib-") ||
        selector.startsWith("localmodels-library/")
      )
    )
      continue;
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
  return { choices, reason, currentIdle };
}
