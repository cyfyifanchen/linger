import {
  ArrowDown01Icon,
  InformationCircleIcon,
  Tick02Icon,
  ViewIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type {
  TeamHubPluginConfigureRequest,
  TeamHubPluginConfigureView,
  TeamHubPluginEnvKeySpec,
  TeamHubLocalComputerPlugin,
  TeamHubLocalComputerPage,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { CommandLine, RuntimeSetupSteps } from "./computer-app-setup-dialog";
import { Hint } from "./computer-hint";
import { PluginLogo } from "./local-plugin-brand";
import { computersMessages } from "./computers.messages";
import { localComputersQueryKey } from "./local-computer-queries";
import { configureLocalComputerPlugin } from "./local-plugin-api";
import {
  hasAcpRuntimeCapability,
  isStandaloneRuntime,
  needsRuntimeSetup,
  runtimeBlockedByPolicy,
} from "./local-plugin";

type LocalComputer = TeamHubLocalComputerPage["items"][number];

export interface PluginSetupDialogProps {
  computer: LocalComputer;
  plugin: TeamHubLocalComputerPlugin;
  onClose: () => void;
  onSave: (
    body: TeamHubPluginConfigureRequest,
  ) => Promise<TeamHubPluginConfigureView>;
}

export function ComputerPluginSetupDialog({
  tenantId,
  computer,
  plugin,
  onClose,
}: Omit<PluginSetupDialogProps, "onSave"> & { tenantId: string }) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return (
    <PluginSetupDialog
      key={[computer.computer_id, plugin.id, plugin.fingerprint].join(":")}
      computer={computer}
      plugin={plugin}
      onClose={onClose}
      onSave={async (body) => {
        try {
          return await configureLocalComputerPlugin(
            client,
            tenantId,
            computer.computer_id,
            plugin.id,
            body,
          );
        } finally {
          // Refresh even if the reply was lost after the Computer saved the change.
          await queryClient.invalidateQueries({
            queryKey: localComputersQueryKey(tenantId),
          });
        }
      }}
    />
  );
}

function localPluginErrorText(
  error: unknown,
  t: Translate,
  authError: string,
): string {
  if (error instanceof TeamHubError) {
    switch (error.code) {
      case "LOCAL_PLUGIN_FORBIDDEN":
        return t(computersMessages.acpErrorForbidden);
      case "LOCAL_COMPUTER_OFFLINE":
        return t(computersMessages.acpErrorOffline);
      case "LOCAL_PLUGIN_AUTH_FAILED":
        return authError;
      case "LOCAL_PLUGIN_INVALID_CONFIG":
        return t(computersMessages.acpErrorInvalidConfig);
      case "LOCAL_PLUGIN_PROBE_FAILED":
        return t(computersMessages.acpErrorProbeFailed);
      case "LOCAL_PLUGIN_UNAVAILABLE":
        return t(computersMessages.acpErrorUnavailable);
      case "LOCAL_PLUGIN_UNCONFIRMED":
        return t(computersMessages.acpErrorTimeout);
    }
  }
  return t(computersMessages.acpErrorGeneric);
}

export function PluginSetupDialog({
  computer,
  plugin,
  onClose,
  onSave,
}: PluginSetupDialogProps) {
  const t = useT();
  const formId = useId();
  const configuredSet = new Set(plugin.configured_env_keys);
  const setup = needsRuntimeSetup(plugin);
  // Missing keeps the saved value, a string edits it, and null stages removal.
  const [drafts, setDrafts] = useState<Partial<Record<string, string | null>>>(
    {},
  );
  const [visibleKeys, setVisibleKeys] = useState<Record<string, boolean>>({});
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const hasSecrets = plugin.allowed_env.some((field) => field.secret);
  const primarySpecs = plugin.allowed_env.filter(
    (spec) => spec.required || spec.secret,
  );
  const advancedSpecs = plugin.allowed_env.filter(
    (spec) => !spec.required && !spec.secret,
  );
  const isRuntime = hasAcpRuntimeCapability(plugin);
  const ready = plugin.enabled && plugin.status === "ready";
  const showSteps = isRuntime && !ready;
  const checkOnly =
    ready &&
    !plugin.allowed_env.some((field) => drafts[field.key] !== undefined);
  const clearingRequired =
    isStandaloneRuntime(plugin) &&
    plugin.allowed_env.some(
      (field) => field.required && drafts[field.key] === null,
    );
  const blocked = !clearingRequired && runtimeBlockedByPolicy(computer, plugin);
  const offline = computer.status !== "online";

  async function save(disableOnly = false) {
    if (saving || offline || (blocked && !disableOnly)) return;
    setErrorMessage(null);

    const env: Record<string, string> = {};
    const clearEnvKeys: string[] = [];
    for (const spec of disableOnly ? [] : plugin.allowed_env) {
      const value = drafts[spec.key];
      if (value === null) {
        clearEnvKeys.push(spec.key);
        continue;
      }
      const draft = value?.trim();
      if (draft) env[spec.key] = draft;
    }

    const request: TeamHubPluginConfigureRequest = {
      enabled: !disableOnly && !clearingRequired,
      ...(plugin.fingerprint ? { fingerprint: plugin.fingerprint } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(clearEnvKeys.length > 0 ? { clear_env_keys: clearEnvKeys } : {}),
    };

    // A CLI may already be signed in locally. Let its probe decide first.
    const missing = plugin.allowed_env.find(
      (spec) => spec.required && !configuredSet.has(spec.key) && !env[spec.key],
    );
    const authError = missing
      ? t(computersMessages.acpFieldRequired, { label: missing.label })
      : t(computersMessages.acpErrorAuthFailed);
    setSaving(true);
    try {
      const view = await onSave(request);
      if (
        request.enabled &&
        isStandaloneRuntime(plugin) &&
        view.plugin.status === "authentication_required"
      ) {
        setErrorMessage(authError);
        setSaving(false);
        return;
      }
      onClose();
    } catch (error) {
      setErrorMessage(localPluginErrorText(error, t, authError));
      setSaving(false);
    }
  }

  function edit(key: string, value: string | null | undefined) {
    setErrorMessage(null);
    setDrafts((current) => ({ ...current, [key]: value }));
    if (value == null)
      setVisibleKeys((current) => ({ ...current, [key]: false }));
  }

  function renderEnvSpec(spec: TeamHubPluginEnvKeySpec) {
    const saved = configuredSet.has(spec.key);
    const draft = drafts[spec.key];
    const isVisible = Boolean(visibleKeys[spec.key]);
    const removing = draft === null;
    if (removing || (saved && draft === undefined)) {
      return (
        <button
          key={spec.key}
          type="button"
          disabled={saving}
          className="flex min-h-12 w-full items-center gap-3 rounded-xl bg-muted/50 px-3.5 py-2 text-left text-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          onClick={() => edit(spec.key, removing ? undefined : "")}
        >
          <span className="min-w-0 flex-1 break-words font-medium">
            {spec.label}
          </span>
          {removing ? (
            <span className="text-xs text-app-danger">
              {t(computersMessages.acpPendingRemoval)}
            </span>
          ) : (
            <>
              <span
                aria-hidden
                className="text-xs tracking-widest text-muted-foreground"
              >
                ••••••••
              </span>
              <span className="sr-only">
                {t(computersMessages.acpSavedBadge)}
              </span>
            </>
          )}
          <span className="shrink-0 text-xs font-medium">
            {t(removing ? computersMessages.acpUndo : commonMessages.edit)}
          </span>
        </button>
      );
    }

    return (
      <Field
        autoComplete={spec.secret ? "new-password" : "off"}
        // eslint-disable-next-line jsx-a11y/no-autofocus -- Edit replaces the focused saved-value button with this input.
        autoFocus={saved}
        disabled={saving}
        inputClassName={spec.secret ? undefined : "font-mono text-[13px]"}
        key={spec.key}
        label={spec.label}
        labelAction={
          saved ? (
            <button
              className="text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
              disabled={saving}
              onClick={() => edit(spec.key, draft ? undefined : null)}
              type="button"
            >
              {t(
                draft
                  ? computersMessages.acpUndo
                  : computersMessages.acpClearKey,
              )}
            </button>
          ) : undefined
        }
        onChange={(event) => edit(spec.key, event.target.value)}
        placeholder={
          saved && spec.secret
            ? t(computersMessages.acpNewKey)
            : (spec.placeholder ?? spec.key)
        }
        spellCheck={false}
        suffix={
          spec.secret ? (
            <button
              aria-label={t(
                isVisible
                  ? computersMessages.acpHideSecret
                  : computersMessages.acpShowSecret,
              )}
              aria-pressed={isVisible}
              className="grid size-8 place-items-center rounded-lg text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
              disabled={saving}
              onClick={() =>
                setVisibleKeys((current) => ({
                  ...current,
                  [spec.key]: !isVisible,
                }))
              }
              type="button"
            >
              <Icon icon={isVisible ? ViewOffIcon : ViewIcon} size={16} />
            </button>
          ) : undefined
        }
        type={spec.secret && !isVisible ? "password" : "text"}
        value={draft ?? ""}
      />
    );
  }

  return (
    <ModalDialog
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          {plugin.docs_url || isRuntime ? (
            <div className="mr-auto flex items-center gap-4 text-xs font-medium text-muted-foreground">
              {plugin.docs_url ? (
                <a
                  className="py-2 hover:text-foreground"
                  href={plugin.docs_url}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  {t(computersMessages.acpGetKeyLink)}
                </a>
              ) : null}
              {plugin.subscription_url ? (
                <a
                  className="py-2 hover:text-foreground"
                  href={plugin.subscription_url}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  {t(computersMessages.acpSubscriptionLink)}
                </a>
              ) : isRuntime ? (
                <button className="py-2 opacity-50" disabled type="button">
                  {t(computersMessages.acpSubscriptionLink)}
                </button>
              ) : null}
            </div>
          ) : null}
          {setup && plugin.enabled ? (
            <Button
              disabled={saving || offline}
              onClick={() => void save(true)}
            >
              {t(computersMessages.acpDisable)}
            </Button>
          ) : null}
          {!checkOnly ? (
            <Button data-voice-close disabled={saving} onClick={onClose}>
              {t(commonMessages.cancel)}
            </Button>
          ) : null}
          <Button
            disabled={saving || offline || blocked}
            form={formId}
            loading={saving}
            tone={
              checkOnly ? "secondary" : clearingRequired ? "danger" : "primary"
            }
            data-voice-risk={clearingRequired ? "confirm" : undefined}
            type="submit"
          >
            {t(
              saving
                ? computersMessages.acpSaving
                : clearingRequired
                  ? computersMessages.acpClearAndDisable
                  : checkOnly
                    ? computersMessages.checkAgain
                    : setup || !plugin.enabled
                      ? computersMessages.acpSaveAndEnable
                      : computersMessages.acpSaveAndProbe,
            )}
          </Button>
        </div>
      }
      onClose={onClose}
      size={showSteps ? "lg" : "md"}
      headerActions={
        <>
          {isRuntime && ready ? (
            <span className="mr-1 inline-flex items-center gap-1 text-xs text-muted-foreground">
              <Icon icon={Tick02Icon} size={14} />
              {t(
                offline
                  ? computersMessages.lastSeenReady
                  : computersMessages.ready,
              )}
            </span>
          ) : null}
          {hasSecrets ? (
            <Hint
              focusable
              align="end"
              placement="bottom"
              className="text-muted-foreground/70"
              text={t(computersMessages.acpEnableHint)}
            >
              <Icon icon={InformationCircleIcon} size={15} />
            </Hint>
          ) : null}
        </>
      }
      title={
        <span className="flex min-w-0 items-center gap-2">
          {isRuntime ? (
            <PluginLogo active={ready} iconSvg={plugin.icon_svg} size={16} />
          ) : null}
          <span className="truncate">
            {setup
              ? t(
                  plugin.installed
                    ? computersMessages.signInToApp
                    : computersMessages.setUpApp,
                  { app: plugin.name },
                )
              : t(computersMessages.acpDialogTitle, { plugin: plugin.name })}
          </span>
        </span>
      }
    >
      <form
        className="space-y-4 px-5 py-4"
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {showSteps ? (
          <RuntimeSetupSteps
            icon={
              <PluginLogo active={ready} iconSvg={plugin.icon_svg} size={14} />
            }
            name={plugin.name}
            installed={plugin.installed}
            ready={ready}
            installCommand={plugin.installed ? undefined : plugin.install_hint}
          />
        ) : !isRuntime && plugin.description ? (
          <p className="text-sm text-muted-foreground">{plugin.description}</p>
        ) : null}
        {plugin.installed &&
        plugin.status === "authentication_required" &&
        plugin.allowed_env.length === 0 &&
        plugin.install_hint ? (
          <CommandLine command={plugin.install_hint} />
        ) : null}

        {!plugin.installed && plugin.install_hint ? (
          <div className="space-y-1.5 rounded-xl border border-border/70 bg-muted/25 p-3.5">
            <p className="text-sm font-medium text-foreground">
              {t(computersMessages.acpInstallTitle, {
                computer: computer.display_name,
              })}
            </p>
            <p className="text-xs text-muted-foreground">
              {t(computersMessages.acpInstallHint, {
                computer: computer.display_name,
              })}
            </p>
            <CommandLine command={plugin.install_hint} />
          </div>
        ) : null}

        {primarySpecs.length > 0 ? (
          <div className="space-y-3.5">{primarySpecs.map(renderEnvSpec)}</div>
        ) : null}

        {advancedSpecs.length > 0 ? (
          <div>
            <button
              aria-expanded={advancedOpen}
              className="flex items-center gap-1 rounded-sm py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setAdvancedOpen((open) => !open)}
              type="button"
            >
              <span>{t(computersMessages.acpAdvancedOptions)}</span>
              <Icon
                className={cn(
                  "transition-transform duration-150",
                  advancedOpen && "rotate-180",
                )}
                icon={ArrowDown01Icon}
                size={14}
              />
            </button>
            {advancedOpen ? (
              <div className="mt-3 space-y-3.5">
                {advancedSpecs.map(renderEnvSpec)}
              </div>
            ) : null}
          </div>
        ) : null}

        {blocked || errorMessage ? (
          <p
            className="rounded-xl border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3.5 py-2.5 text-xs text-app-danger"
            role="alert"
          >
            {blocked ? t(computersMessages.acpExecutionBlocked) : errorMessage}
          </p>
        ) : plugin.status === "error" && plugin.message ? (
          <p
            className="rounded-xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3.5 py-2.5 font-mono text-xs text-muted-foreground"
            role="status"
          >
            {plugin.message}
          </p>
        ) : null}
      </form>
    </ModalDialog>
  );
}
