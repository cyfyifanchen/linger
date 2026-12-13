import { sameLocalPiModel } from "@linger/service-kit/local-pi-model";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useId, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { SelectItem } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import {
  PluginLogo,
  hasAcpRuntimeCapability,
  pluginModelName,
  resolveAgentPlugin,
  stripPluginPrefixFromModelLabel,
} from "@/features/local-computer/local-plugin-brand";
import {
  appNames,
  runtimeStatusLabels,
} from "@/features/local-computer/computer-readiness";
import { computerSetupMessages } from "@/features/local-computer/computer-setup.messages";
import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import { LocalRuntimeAuthenticationGuidance } from "@/features/local-computer/local-runtime-authentication-guidance";
import { LocalRuntimeInstallGuidance } from "@/features/local-computer/local-runtime-install-guidance";
import { localRuntimeMessage } from "@/features/local-computer/local-runtime-message";
import { LocalRuntimeUpdateGuidance } from "@/features/local-computer/local-runtime-update-guidance";
import { RuntimeLogo } from "@/features/local-computer/runtime-logo";
import {
  classifyPiLocalModelsState,
  piAuthRequiredStatusMessage,
  type PiLocalModelsState,
  PiRuntimeSetupGuidance,
} from "@/features/local-computer/pi-runtime-setup-guidance";
import { localModelsQueryOptions } from "@/features/local-models/local-models-queries";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubAgentReasoningEffort,
  TeamHubLocalRuntimeType,
  TeamHubTenantAgent,
  TeamHubTenantAgentUpdateInput,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";

import { createAgentMessages } from "../create-agent.messages";

import {
  agentRuntimeUpdate,
  describeMissingDefault,
  type LocalComputer,
  runtimeLabels,
} from "./agent-move-target";
import { agentRuntimeMessages } from "./agent-runtime.messages";
import { formatRuntimeModel } from "./runtime-model-label";
import {
  ChoiceLabel,
  ComputerStatus,
  hasMultipleLocalPiEngines,
  localPiModelMap,
  RuntimeModelOption,
  RuntimeModelTriggerLabel,
  SettingSelect,
  StatusDot,
} from "./runtime-setting-rows";
import { useAgentMoveTarget } from "./use-agent-move-target";
import {
  normalizeLocalPiModel,
  reasoningEffortLabel,
} from "./use-agent-model-selection";

type Runtime = NonNullable<TeamHubTenantAgentUpdateInput["runtime"]>;

/** The row that opened the dialog. Opened from Computer or Runtime, every
 * field is editable; opened from Model or Reasoning, the placement stays
 * locked, and Reasoning also locks the model. */
export type AgentRuntimeField = "computer" | "runtime" | "model" | "reasoning";

export interface AgentRuntimeUpdateInput {
  runtime: Runtime;
}

export function EditAgentRuntimeDialog({
  busy = false,
  field = "runtime",
  client,
  error,
  isPending,
  onClose,
  onSave,
  registration,
  tenantId,
}: {
  busy?: boolean;
  client: Pick<TeamHubClient, "listTenantLocalComputers"> &
    Partial<Pick<TeamHubClient, "api">>;
  field?: AgentRuntimeField;
  error?: string;
  isPending: boolean;
  onClose: () => void;
  onSave: (input: AgentRuntimeUpdateInput) => void;
  registration: TeamHubTenantAgent;
  tenantId: string;
}) {
  const t = useT();
  const formId = useId();
  const [selectedPluginId, setSelectedPluginId] = useState("");
  const computers = useQuery({
    queryFn: () => client.listTenantLocalComputers(tenantId),
    queryKey: localComputersQueryKey(tenantId),
    retry: false,
    refetchInterval: 5_000,
  });
  const selection = useAgentMoveTarget(registration, computers.data?.items);
  const { computer, grant, localReady, model, moving, runtime, target } =
    selection;
  const enabledPlugins = (computer?.local_plugins ?? []).filter(
    (item) => item.enabled && hasAcpRuntimeCapability(item),
  );
  const explicitPlugin = selectedPluginId
    ? enabledPlugins.find((item) => item.id === selectedPluginId)
    : undefined;
  const activePlugin =
    selection.runtimeType === "acp"
      ? (explicitPlugin ??
        resolveAgentPlugin(computer, "acp", model) ??
        enabledPlugins[0])
      : undefined;
  const effectiveRuntime =
    runtime?.type === "acp" && activePlugin
      ? {
          ...runtime,
          status: activePlugin.status,
          message: activePlugin.message ?? runtime.message,
        }
      : runtime;
  const effectiveLocalReady =
    selection.runtimeType === "acp" && activePlugin
      ? localReady && activePlugin.status === "ready"
      : localReady;
  const filteredModelOptions =
    selection.runtimeType === "acp" && activePlugin
      ? selection.modelOptions.filter((item) =>
          item.id.startsWith(`${activePlugin.id}/`),
        )
      : selection.modelOptions;
  const effectiveModelValue =
    activePlugin && !model.startsWith(`${activePlugin.id}/`) ? "" : model;
  const modelIsAvailable = Boolean(
    selection.selectedModel &&
    (!activePlugin ||
      selection.selectedModel.id.startsWith(`${activePlugin.id}/`)),
  );
  const piAuthRequiredOnComputer = Boolean(
    computer?.runtimes.some(
      (item) => item.type === "pi" && item.status === "authentication_required",
    ),
  );
  const localModels = useQuery({
    ...localModelsQueryOptions(
      client as TeamHubClient,
      tenantId,
      selection.computerId,
    ),
    enabled: Boolean(
      client.api &&
      selection.computerId &&
      (selection.runtimeType === "pi" || piAuthRequiredOnComputer),
    ),
  });
  const piModelsState = classifyPiLocalModelsState(localModels.data);
  const localPiModels =
    selection.runtimeType === "pi"
      ? localPiModelMap(localModels.data)
      : undefined;
  const showStandardEngine = hasMultipleLocalPiEngines(localPiModels);
  const unavailableModelLabel =
    (selection.runtimeType === "pi" && localModels.data?.available
      ? localModels.data.models.find((item) =>
          sameLocalPiModel(item.model.pi_model, model),
        )?.model.name
      : undefined) ??
    (selection.runtimeType === "acp" ? pluginModelName(model) : model);
  const loading = computers.isPending;
  const placementLocked = field === "model" || field === "reasoning";
  const reboundGrant =
    !moving &&
    grant &&
    grant.grant_id !== registration.runtime.placement?.workspace_grant_id
      ? grant
      : undefined;
  const noWritableGrant = Boolean(computer) && !grant;
  const unavailable =
    (computers.isError && !computers.data) || (!loading && !computer);
  const canSave = Boolean(modelIsAvailable && effectiveLocalReady && target);

  const modelsLink = (text: string) =>
    selection.computerId ? (
      <LocalModelsLink
        computerId={selection.computerId}
        onNavigate={onClose}
        tenantId={tenantId}
      >
        {text}
      </LocalModelsLink>
    ) : (
      text
    );

  const computersLink = (text: string) => (
    <Link
      className="whitespace-nowrap font-medium text-foreground underline underline-offset-2"
      onClick={onClose}
      to={`/t/${encodeURIComponent(tenantId)}/settings/computers`}
    >
      {text}
    </Link>
  );

  const pluginsLink = (text: string) => (
    <Link
      className="whitespace-nowrap font-medium text-foreground underline underline-offset-2"
      onClick={onClose}
      to={
        selection.computerId
          ? `/t/${encodeURIComponent(tenantId)}/settings/plugins?computer=${encodeURIComponent(selection.computerId)}`
          : `/t/${encodeURIComponent(tenantId)}/settings/plugins`
      }
    >
      {text}
    </Link>
  );

  const piGuidanceCoversLocalModels =
    runtime?.type === "pi" &&
    (runtime.status === "authentication_required" ||
      runtime.status === "not_installed");

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSave || !target || isPending || busy) return;
    onSave({ runtime: agentRuntimeUpdate(target) });
  }

  return (
    <ModalDialog
      className="runtime-settings-dialog"
      onClose={onClose}
      size="md"
      title={t(agentRuntimeMessages.title)}
      footer={
        <>
          <Button onClick={onClose} type="button">
            {t(commonMessages.cancel)}
          </Button>
          <Button
            disabled={busy || isPending || loading || unavailable || !canSave}
            form={formId}
            loading={isPending}
            tone="primary"
            type="submit"
          >
            {t(
              moving
                ? agentRuntimeMessages.moveAgent
                : agentRuntimeMessages.saveRuntime,
            )}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit}>
        <fieldset className="min-w-0 px-3 pb-1" disabled={isPending || loading}>
          <SettingSelect
            aria-label={t(agentRuntimeMessages.computerLabel)}
            disabled={placementLocked}
            label={t(agentRuntimeMessages.computer)}
            onValueChange={(nextComputerId) => {
              setSelectedPluginId("");
              selection.selectComputer(nextComputerId);
            }}
            placeholder={t(agentRuntimeMessages.chooseComputer)}
            value={selection.computerId}
          >
            {(computers.data?.items ?? []).map((item) => (
              <SelectItem
                disabled={item.upgrade_required}
                key={item.computer_id}
                triggerLabel={
                  <ChoiceLabel
                    name={item.display_name}
                    status={<ComputerStatus computer={item} />}
                  />
                }
                value={item.computer_id}
              >
                <ChoiceLabel
                  name={item.display_name}
                  status={<ComputerStatus computer={item} labelled />}
                />
              </SelectItem>
            ))}
          </SettingSelect>
          <SettingSelect
            aria-label={t(agentRuntimeMessages.runtimeLabel)}
            disabled={placementLocked}
            label={t(agentRuntimeMessages.runtime)}
            onValueChange={(value) => {
              if (value.startsWith("acp:")) {
                const nextPluginId = value.slice(4);
                setSelectedPluginId(nextPluginId);
                const nextHarness = enabledPlugins.find(
                  (item) => item.id === nextPluginId,
                );
                selection.selectRuntime("acp");
                if (nextHarness?.models[0]?.id) {
                  selection.selectModel(nextHarness.models[0].id);
                }
                return;
              }
              setSelectedPluginId("");
              selection.selectRuntime(value as TeamHubLocalRuntimeType);
            }}
            placeholder={t(agentRuntimeMessages.chooseRuntime)}
            value={
              selection.runtimeType === "acp" && activePlugin
                ? `acp:${activePlugin.id}`
                : selection.runtimeType
            }
          >
            {(computer?.runtimes ?? []).flatMap((item) => {
              if (item.type === "acp") {
                if (enabledPlugins.length > 0) {
                  return enabledPlugins.map((plugin) => (
                    <SelectItem
                      key={`acp:${plugin.id}`}
                      triggerLabel={
                        <ChoiceLabel
                          leading={<PluginLogo iconSvg={plugin.icon_svg} />}
                          name={plugin.name}
                        />
                      }
                      value={`acp:${plugin.id}`}
                    >
                      <ChoiceLabel
                        leading={<PluginLogo iconSvg={plugin.icon_svg} />}
                        name={plugin.name}
                        status={
                          <>
                            <StatusDot
                              tone={plugin.status === "ready" ? "ok" : "warn"}
                            />
                            {t(runtimeStatusLabels[plugin.status])}
                          </>
                        }
                      />
                    </SelectItem>
                  ));
                }
                if (
                  item.status === "not_installed" &&
                  selection.runtimeType !== "acp"
                ) {
                  return [];
                }
              }
              return [
                <SelectItem
                  key={item.type}
                  triggerLabel={
                    <ChoiceLabel
                      leading={<RuntimeLogo type={item.type} />}
                      name={runtimeLabels[item.type]}
                    />
                  }
                  value={item.type}
                >
                  <ChoiceLabel
                    leading={<RuntimeLogo type={item.type} />}
                    name={runtimeLabels[item.type]}
                    status={
                      <>
                        <StatusDot
                          tone={item.status === "ready" ? "ok" : "warn"}
                        />
                        {t(
                          item.type === "pi" &&
                            item.status === "authentication_required"
                            ? piAuthRequiredStatusMessage(piModelsState)
                            : runtimeStatusLabels[item.status],
                        )}
                      </>
                    }
                  />
                </SelectItem>,
              ];
            })}
          </SettingSelect>
          <SettingSelect
            aria-label={t(agentRuntimeMessages.modelLabel)}
            disabled={
              field === "reasoning" ||
              (selection.modelOptions.length === 0 && !model)
            }
            label={t(agentRuntimeMessages.model)}
            onValueChange={selection.selectModel}
            placeholder={t(agentRuntimeMessages.noModels)}
            popupClassName="runtime-model-select-popup"
            value={effectiveModelValue}
          >
            {/* Until the computers load, the saved model is shown as it is;
                only a loaded catalog that lacks it marks it unavailable. */}
            {effectiveModelValue && !modelIsAvailable ? (
              <SelectItem disabled value={effectiveModelValue}>
                {loading
                  ? unavailableModelLabel
                  : t(agentRuntimeMessages.unavailableOption, {
                      name: unavailableModelLabel,
                    })}
              </SelectItem>
            ) : null}
            {filteredModelOptions.map((item) => {
              const displayLabel = activePlugin
                ? stripPluginPrefixFromModelLabel(item.label, activePlugin.name)
                : item.label;
              const localModel = localPiModels?.get(
                normalizeLocalPiModel(item.id),
              );
              const formatted = formatRuntimeModel(
                { ...item, label: displayLabel },
                t,
              );
              return (
                <SelectItem
                  key={item.id}
                  triggerLabel={
                    <RuntimeModelTriggerLabel
                      formatted={formatted}
                      localModel={localModel}
                      showStandardEngine={showStandardEngine}
                    />
                  }
                  value={item.id}
                >
                  <RuntimeModelOption
                    formatted={formatted}
                    localModel={localModel}
                    selected={item.id === model}
                    showStandardEngine={showStandardEngine}
                  />
                </SelectItem>
              );
            })}
          </SettingSelect>
          {selection.runtimeType === "pi" &&
          selection.computerId &&
          !loading &&
          !unavailable &&
          localReady &&
          selection.modelOptions.length > 0 ? (
            <p className="pb-1 pl-[calc(7rem+1.5rem+1px)] text-xs text-muted-foreground">
              <RichMessage
                message={createAgentMessages.manageModels}
                tags={{ link: modelsLink }}
              />
            </p>
          ) : null}
          <ReasoningSelect
            allowed={selection.selectedModel?.allowed_reasoning_effort}
            onChange={selection.selectReasoningEffort}
            savedUnavailableEffort={selection.savedUnavailableEffort}
            value={selection.reasoningEffort}
          />
          <div className="space-y-3 px-2.5 pb-2 pt-2 empty:hidden">
            <EditAgentRuntimeFeedback
              acpAppName={activePlugin?.name}
              acpInstallCommand={activePlugin?.install_hint}
              busy={busy}
              computer={computer}
              computersLink={computersLink}
              error={error}
              hasModelOptions={filteredModelOptions.length > 0}
              isLoadingLocalModels={localModels.isLoading}
              loading={loading}
              localModelsAvailable={localModels.data?.available}
              localReady={effectiveLocalReady}
              modelIsAvailable={modelIsAvailable}
              modelsLink={modelsLink}
              moving={moving}
              noWritableGrant={noWritableGrant}
              onRetryComputers={() => void computers.refetch()}
              piGuidanceCoversLocalModels={piGuidanceCoversLocalModels}
              piModelsState={piModelsState}
              placementLocked={placementLocked}
              pluginsLink={pluginsLink}
              reboundGrant={reboundGrant}
              registration={registration}
              runtime={effectiveRuntime}
              runtimeType={selection.runtimeType}
              unavailable={unavailable}
            />
          </div>
        </fieldset>
      </form>
    </ModalDialog>
  );
}

function EditAgentRuntimeFeedback({
  acpAppName,
  acpInstallCommand,
  busy,
  computer,
  computersLink,
  error,
  hasModelOptions,
  isLoadingLocalModels,
  loading,
  localModelsAvailable,
  localReady,
  modelIsAvailable,
  modelsLink,
  moving,
  noWritableGrant,
  onRetryComputers,
  piGuidanceCoversLocalModels,
  piModelsState,
  placementLocked,
  pluginsLink,
  reboundGrant,
  registration,
  runtime,
  runtimeType,
  unavailable,
}: {
  acpAppName?: string;
  acpInstallCommand?: string;
  busy: boolean;
  computer: LocalComputer | undefined;
  computersLink: (text: string) => ReactNode;
  error?: string;
  hasModelOptions: boolean;
  isLoadingLocalModels: boolean;
  loading: boolean;
  localModelsAvailable?: boolean;
  localReady: boolean;
  modelIsAvailable: boolean;
  modelsLink: (text: string) => ReactNode;
  moving: boolean;
  noWritableGrant: boolean;
  onRetryComputers: () => void;
  piGuidanceCoversLocalModels: boolean;
  piModelsState: PiLocalModelsState;
  placementLocked: boolean;
  pluginsLink: (text: string) => ReactNode;
  reboundGrant?: LocalComputer["workspace_grants"][number];
  registration: TeamHubTenantAgent;
  runtime: LocalComputer["runtimes"][number] | undefined;
  runtimeType: TeamHubLocalRuntimeType | "";
  unavailable: boolean;
}) {
  const t = useT();
  const missingDefault = moving && computer && !runtimeType;
  const modelMissing =
    !loading &&
    !unavailable &&
    !modelIsAvailable &&
    runtime?.status === "ready";
  const showsError =
    Boolean(missingDefault) ||
    noWritableGrant ||
    modelMissing ||
    unavailable ||
    Boolean(error);
  const piHasNoModels =
    modelMissing &&
    !hasModelOptions &&
    !missingDefault &&
    !noWritableGrant &&
    !error;
  // One muted hint at most, and none while an error explains the state.
  const hint = showsError
    ? undefined
    : busy
      ? agentRuntimeMessages.waitForAgent
      : moving && computer
        ? agentRuntimeMessages.moveHint
        : undefined;
  return (
    <>
      {hint ? (
        <p className="text-sm text-app-subtle" role="status">
          {t(hint)}
        </p>
      ) : null}
      {reboundGrant && !showsError ? (
        <p className="text-sm text-app-subtle" role="status">
          {t(agentRuntimeMessages.workspaceRebindHint, {
            workspace: reboundGrant.label,
          })}
        </p>
      ) : null}
      {missingDefault ? (
        <p className="text-sm text-app-danger" role="alert">
          {describeMissingDefault(registration, [computer], t)}
        </p>
      ) : null}
      {noWritableGrant ? (
        <p className="text-sm text-app-danger" role="alert">
          {placementLocked ? (
            <RichMessage
              message={agentRuntimeMessages.noWritableWorkspaceLocked}
              tags={{ link: computersLink }}
            />
          ) : (
            t(agentRuntimeMessages.noWritableWorkspace)
          )}
        </p>
      ) : null}
      {modelMissing ? (
        <p className="text-sm text-app-danger" role="alert">
          {t(
            hasModelOptions
              ? agentRuntimeMessages.currentModelUnavailable
              : agentRuntimeMessages.noRuntimeModels,
          )}
        </p>
      ) : null}
      {!localReady && !loading && !unavailable && computer && runtime ? (
        <RuntimeSetupGuidance
          acpAppName={acpAppName}
          acpInstallCommand={acpInstallCommand}
          computer={computer}
          computersLink={computersLink}
          isLoadingLocalModels={isLoadingLocalModels}
          modelsLink={modelsLink}
          piModelsState={piModelsState}
          pluginsLink={pluginsLink}
          runtime={runtime}
        />
      ) : null}
      {runtimeType === "pi" &&
      computer &&
      !loading &&
      !unavailable &&
      (!localReady || !hasModelOptions) &&
      !computer.upgrade_required &&
      runtime?.status !== "incompatible" &&
      runtime?.status !== "unknown" &&
      localModelsAvailable !== false &&
      !piGuidanceCoversLocalModels &&
      !hint &&
      // An empty Pi model list is only fixable from Settings › Models, so
      // its link stays beside that error.
      (!showsError || piHasNoModels) ? (
        <p className="text-xs text-muted-foreground">
          <RichMessage
            message={createAgentMessages.downloadModel}
            tags={{ link: modelsLink }}
          />
        </p>
      ) : null}
      {unavailable ? (
        <p className="text-sm text-app-danger" role="alert">
          {t(agentRuntimeMessages.optionsUnavailable)}
          <button
            className="ml-2 underline"
            type="button"
            onClick={onRetryComputers}
          >
            {t(commonMessages.retry)}
          </button>
        </p>
      ) : null}
      {error ? (
        <p className="text-sm text-app-danger" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}

/* Desktop setup installs only the runtime the person chose, so the other
   runtimes usually show up here not installed or signed out. Say which, and
   give the command that fixes it on that computer. */
function RuntimeSetupGuidance({
  acpAppName,
  acpInstallCommand,
  computer,
  computersLink,
  isLoadingLocalModels,
  modelsLink,
  piModelsState,
  pluginsLink,
  runtime,
}: {
  acpAppName?: string;
  acpInstallCommand?: string;
  computer: LocalComputer;
  computersLink: (text: string) => ReactNode;
  isLoadingLocalModels: boolean;
  modelsLink: (text: string) => ReactNode;
  piModelsState: PiLocalModelsState;
  pluginsLink: (text: string) => ReactNode;
  runtime: LocalComputer["runtimes"][number];
}) {
  const t = useT();
  const displayAppName =
    runtime.type === "acp" && acpAppName ? acpAppName : appNames[runtime.type];
  if (computer.upgrade_required)
    return (
      <div
        className="rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] p-3 text-sm text-app-body"
        role="alert"
      >
        <RichMessage
          message={computerSetupMessages.computerUpgradeRequired}
          tags={{ link: computersLink }}
          values={{ computer: computer.display_name }}
        />
      </div>
    );
  if (runtime.status === "incompatible")
    return (
      <LocalRuntimeUpdateGuidance
        computerName={computer.display_name}
        diagnosticMessage={runtime.message}
        platform={computer.platform}
        runtimeType={runtime.type}
      />
    );
  if (runtime.status === "not_installed") {
    if (runtime.type === "pi")
      return (
        <PiRuntimeSetupGuidance
          computerName={computer.display_name}
          isLoadingModels={isLoadingLocalModels}
          modelsLink={modelsLink}
          state={piModelsState}
        />
      );
    return (
      <div role="status">
        <LocalRuntimeInstallGuidance
          acpAppName={acpAppName}
          acpInstallCommand={acpInstallCommand}
          computerName={computer.display_name}
          platform={computer.platform}
          runtimeTypes={[runtime.type]}
        />
      </div>
    );
  }
  if (runtime.status === "authentication_required") {
    if (runtime.type === "pi")
      return (
        <PiRuntimeSetupGuidance
          computerName={computer.display_name}
          isLoadingModels={isLoadingLocalModels}
          modelsLink={modelsLink}
          state={piModelsState}
        />
      );
    return (
      <div
        className="rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] p-3 text-sm text-app-body"
        role="status"
      >
        <LocalRuntimeAuthenticationGuidance
          appName={acpAppName}
          computer={computer}
          computerName={computer.display_name}
          pluginsLink={pluginsLink}
          runtimeType={runtime.type}
        />
      </div>
    );
  }
  if (runtime.status === "unknown")
    return (
      <div
        className="rounded-lg border border-border bg-muted/40 p-3 text-sm text-app-body"
        role="status"
      >
        <p className="flex items-center gap-2 font-medium text-foreground">
          <Spinner size={14} />
          {t(computerSetupMessages.checkingRuntimeTitle, {
            app: displayAppName,
          })}
        </p>
        <p className="mt-1 text-muted-foreground">
          {t(computerSetupMessages.checkingRuntimeBody, {
            app: displayAppName,
            computer: computer.display_name,
          })}
        </p>
      </div>
    );
  if (runtime.status === "error")
    return (
      <div
        className="rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] p-3 text-sm text-app-body"
        role="alert"
      >
        <p className="font-medium text-foreground">
          {t(computerSetupMessages.runtimeCheckFailedTitle, {
            app: displayAppName,
          })}
        </p>
        {runtime.message ? (
          <p className="mt-1.5 rounded-md bg-background/60 px-2.5 py-1.5 font-mono text-xs text-muted-foreground">
            {runtime.message}
          </p>
        ) : null}
        <p className="mt-2 text-xs text-muted-foreground">
          <RichMessage
            message={computerSetupMessages.runtimeCheckFailedBody}
            tags={{
              link: runtime.type === "acp" ? pluginsLink : computersLink,
            }}
            values={{
              app: displayAppName,
              computer: computer.display_name,
            }}
          />
        </p>
      </div>
    );
  return (
    <p className="text-sm text-app-danger" role="alert" title={runtime.message}>
      {localRuntimeMessage(runtime, runtime.type, computer.display_name, t) ??
        t(agentRuntimeMessages.installAndSignIn)}
    </p>
  );
}

/* Model and Reasoning are separate choices. While the model's options can't
   be read, its saved Reasoning still shows, marked unavailable like the
   model. */
function ReasoningSelect({
  allowed,
  onChange,
  savedUnavailableEffort,
  value,
}: {
  allowed?: readonly TeamHubAgentReasoningEffort[];
  onChange: (value: TeamHubAgentReasoningEffort) => void;
  savedUnavailableEffort?: TeamHubAgentReasoningEffort;
  value?: TeamHubAgentReasoningEffort;
}) {
  const t = useT();
  if (!allowed?.length) {
    if (!savedUnavailableEffort) return null;
    return (
      <SettingSelect
        aria-label={t(agentRuntimeMessages.reasoningLabel)}
        disabled
        label={t(agentRuntimeMessages.reasoning)}
        onValueChange={() => {}}
        value={savedUnavailableEffort}
      >
        <SelectItem disabled value={savedUnavailableEffort}>
          {t(agentRuntimeMessages.unavailableOption, {
            name: reasoningEffortLabel(savedUnavailableEffort, t),
          })}
        </SelectItem>
      </SettingSelect>
    );
  }
  return (
    <SettingSelect
      aria-label={t(agentRuntimeMessages.reasoningLabel)}
      label={t(agentRuntimeMessages.reasoning)}
      onValueChange={(next) => onChange(next)}
      value={value ?? ""}
    >
      {allowed.map((effort) => (
        <SelectItem key={effort} value={effort}>
          {reasoningEffortLabel(effort, t)}
        </SelectItem>
      ))}
    </SettingSelect>
  );
}

function LocalModelsLink({
  children,
  computerId,
  onNavigate,
  tenantId,
}: {
  children: string;
  computerId: string;
  onNavigate: () => void;
  tenantId: string;
}) {
  const to = `/t/${encodeURIComponent(tenantId)}/settings/models?computer=${encodeURIComponent(computerId)}`;
  return (
    <Link
      className="whitespace-nowrap font-medium text-foreground underline underline-offset-2"
      onClick={onNavigate}
      to={to}
    >
      {children}
    </Link>
  );
}
