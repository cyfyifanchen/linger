import { findRuntimeModelMatch } from "@linger/service-kit/local-pi-model";
import { useState } from "react";

import {
  type LocalRuntimeChoice,
  pluginRuntimeSelection,
} from "@/features/local-computer/local-plugin";
import type {
  TeamHubAgentReasoningEffort,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";

import {
  type AgentMoveTarget,
  findReadyRuntime,
  findWritableGrant,
  type LocalComputer,
  resolveModelOnRuntime,
  resolveReasoningEffort,
} from "./agent-move-target";

/** The Computer, Runtime, model, and reasoning an Agent's Runtime settings
 * change to. Choosing another Computer applies the move defaults: the current
 * Runtime stays when it is ready there (model kept or first, reasoning kept
 * or default); otherwise the Runtime is left empty for an explicit choice. */
export function useAgentMoveTarget(
  registration: TeamHubTenantAgent,
  computers: readonly LocalComputer[] | undefined,
) {
  const current = registration.runtime.placement;
  const currentComputerId = current?.computer_id ?? "";
  const initial: LocalRuntimeChoice = {
    computerId: currentComputerId,
    runtimeType: current?.runtime_type ?? "codex",
    modelId: registration.runtime.model,
    effort: registration.runtime.reasoning_effort,
  };
  const [choice, setChoice] = useState(initial);
  const {
    computerId,
    runtimeType = "" as const,
    pluginId,
    modelId: requestedModel,
    effort: requestedReasoningEffort,
  } = choice;
  const moving = computerId !== currentComputerId;
  const computer = computers?.find((item) => item.computer_id === computerId);
  // Keep the Agent's current writable workspace on its Computer; if that
  // grant was removed or downgraded, fall back to a writable workspace on the
  // same Computer because Runtime settings does not offer a workspace picker.
  const grant = !computer
    ? undefined
    : moving
      ? findWritableGrant(computer)
      : (computer.workspace_grants.find(
          (item) =>
            item.grant_id === current?.workspace_grant_id &&
            item.mode === "workspace-write",
        ) ?? findWritableGrant(computer));
  const reported = computer?.runtimes.find((item) => item.type === runtimeType);
  const plugins = pluginRuntimeSelection({
    computer,
    runtime: reported,
    pluginId,
    modelId: requestedModel,
    models: reported?.status === "ready" ? reported.models : [],
  });
  const { runtime, modelOptions } = plugins;
  // A Runtime chosen before it was ready has no model yet; once the Computer
  // reports it ready, it gets the model it would have had if chosen then.
  const rawModel =
    requestedModel ||
    (pluginId
      ? (plugins.defaultModel?.id ?? "")
      : runtime?.status === "ready"
        ? resolveModelOnRuntime(registration, runtime).model
        : "");
  const selectedModel = runtimeType
    ? findRuntimeModelMatch(modelOptions, runtimeType, rawModel)
    : undefined;
  const model = selectedModel?.id ?? rawModel;
  // The Runtime as the Computer last reported it; an offline Computer runs
  // the Agent once it connects.
  const localReady = runtime?.status === "ready" && !computer?.upgrade_required;
  const savedUnavailableEffort =
    !selectedModel && model === registration.runtime.model
      ? registration.runtime.reasoning_effort
      : undefined;
  const reasoningEffort = (() => {
    const allowed = selectedModel?.allowed_reasoning_effort ?? [];
    if (
      requestedReasoningEffort &&
      allowed.includes(requestedReasoningEffort)
    ) {
      return requestedReasoningEffort;
    }
    const saved = registration.runtime.reasoning_effort;
    const savedMatchesSelected =
      registration.runtime.model === model ||
      (runtimeType === "pi" &&
        selectedModel !== undefined &&
        findRuntimeModelMatch(modelOptions, "pi", registration.runtime.model)
          ?.id === selectedModel.id);
    if (
      current?.runtime_type === runtimeType &&
      savedMatchesSelected &&
      saved &&
      allowed.includes(saved)
    ) {
      return saved;
    }
    return resolveReasoningEffort(selectedModel, undefined);
  })();
  const target: AgentMoveTarget | undefined =
    computer && grant && runtimeType && model
      ? {
          computerId: computer.computer_id,
          model,
          reasoningEffort,
          runtimeType,
          workspaceGrantId: grant.grant_id,
        }
      : undefined;

  function selectComputer(nextComputerId: string) {
    if (nextComputerId === computerId) return;
    if (nextComputerId === currentComputerId) {
      setChoice(initial);
      return;
    }
    const target = computers?.find(
      (item) => item.computer_id === nextComputerId,
    );
    const ready = target
      ? findReadyRuntime(target, current?.runtime_type)
      : undefined;
    const selection = ready && resolveModelOnRuntime(registration, ready);
    setChoice({
      computerId: nextComputerId,
      runtimeType:
        ready?.type === "acp" && !selection?.model ? undefined : ready?.type,
      modelId: selection?.model,
      effort: selection?.reasoningEffort,
    });
  }

  function selectRuntime(value: string) {
    const next = plugins.runtimeChoice(value);
    if (next.runtimeType === runtimeType && next.pluginId === pluginId) return;
    const ready =
      computer && !next.pluginId
        ? findReadyRuntime(computer, next.runtimeType)
        : undefined;
    const selection = ready && resolveModelOnRuntime(registration, ready);
    setChoice({
      computerId,
      ...next,
      modelId: selection?.model,
      effort: selection?.reasoningEffort,
    });
  }

  return {
    computer,
    computerId,
    activePlugin: plugins.activePlugin,
    enabledPlugins: plugins.enabledPlugins,
    grant,
    localReady,
    model,
    modelOptions,
    moving,
    reasoningEffort,
    runtime,
    runtimeType,
    savedUnavailableEffort,
    selectComputer,
    selectModel: (modelId: string) => setChoice({ ...choice, modelId }),
    selectReasoningEffort: (effort: TeamHubAgentReasoningEffort) =>
      setChoice({ ...choice, effort }),
    selectRuntime,
    selectedModel,
    target,
  };
}
