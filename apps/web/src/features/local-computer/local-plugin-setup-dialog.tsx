import {
  ArrowDown01Icon,
  InformationCircleIcon,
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
  const [enabled, setEnabled] = useState(plugin.enabled);
  const [values, setValues] = useState<Record<string, string>>({});
  const [replacingKeys, setReplacingKeys] = useState<Record<string, boolean>>(
    {},
  );
  const [clearedKeys, setClearedKeys] = useState<Record<string, boolean>>({});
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
  const firstDocsSpecKey = primarySpecs[0]?.key ?? plugin.allowed_env[0]?.key;

  const clearingRequired =
    isStandaloneRuntime(plugin) &&
    plugin.allowed_env.some(
      (field) => field.required && clearedKeys[field.key],
    );
  const activate = !clearingRequired && (setup || enabled);
  const blocked = activate && runtimeBlockedByPolicy(computer, plugin);
  const offline = computer.status !== "online";

  async function save(disableOnly = false) {
    if (saving || offline || (blocked && !disableOnly)) return;
    setErrorMessage(null);

    const env: Record<string, string> = {};
    const clearEnvKeys: string[] = [];
    for (const spec of disableOnly ? [] : plugin.allowed_env) {
      if (clearedKeys[spec.key]) {
        clearEnvKeys.push(spec.key);
        continue;
      }
      const draft = values[spec.key]?.trim() ?? "";
      if (draft.length > 0) {
        env[spec.key] = draft;
      }
    }

    const request: TeamHubPluginConfigureRequest = {
      enabled: !disableOnly && activate,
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

  const showSteps = setup || Boolean(plugin.subscription_url);
  const ready = plugin.enabled && plugin.status === "ready";
  const keyLink = plugin.docs_url ? (
    <a
      className="text-xs font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
      href={plugin.docs_url}
      rel="noopener noreferrer"
      target="_blank"
    >
      {t(computersMessages.acpGetKeyLink)}
    </a>
  ) : null;

  function renderEnvSpec(spec: TeamHubPluginEnvKeySpec) {
    const isAlreadySaved = configuredSet.has(spec.key);
    const isCleared = Boolean(clearedKeys[spec.key]);
    const isReplacing = Boolean(replacingKeys[spec.key]);
    const showSavedMask = isAlreadySaved && !isCleared && !isReplacing;
    const isVisible = Boolean(visibleKeys[spec.key]);
    const docsLink = spec.key === firstDocsSpecKey ? keyLink : null;

    if (showSavedMask) {
      return (
        <div className="space-y-1.5" key={spec.key}>
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-sm font-medium text-foreground">
              {spec.label}
            </span>
            {docsLink}
          </div>
          <div className="flex h-10 items-center justify-between gap-3 rounded-xl bg-muted/50 px-3.5">
            <span className="flex items-center gap-2">
              <span
                aria-hidden
                className="font-mono text-xs tracking-widest text-foreground/65"
              >
                ••••••••••••
              </span>
              <span className="inline-flex h-5 items-center rounded-full bg-[var(--app-status-success-surface)] px-2 text-[11px] font-medium text-app-success">
                {t(computersMessages.acpSavedBadge)}
              </span>
            </span>
            <span className="flex items-center gap-3">
              <button
                className="text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                disabled={saving}
                onClick={() => {
                  setErrorMessage(null);
                  setReplacingKeys((current) => ({
                    ...current,
                    [spec.key]: true,
                  }));
                }}
                type="button"
              >
                {t(computersMessages.acpReplaceKey)}
              </button>
              <button
                className="text-xs font-medium text-app-danger transition-colors hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                disabled={saving}
                onClick={() => {
                  setErrorMessage(null);
                  setValues((current) => ({ ...current, [spec.key]: "" }));
                  setClearedKeys((current) => ({
                    ...current,
                    [spec.key]: true,
                  }));
                }}
                type="button"
              >
                {t(computersMessages.acpClearKey)}
              </button>
            </span>
          </div>
        </div>
      );
    }

    const labelRight =
      isAlreadySaved && (isReplacing || isCleared) ? (
        <button
          className="text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          disabled={saving}
          onClick={() => {
            setErrorMessage(null);
            setReplacingKeys((current) => ({ ...current, [spec.key]: false }));
            setClearedKeys((current) => ({ ...current, [spec.key]: false }));
            setValues((current) => ({ ...current, [spec.key]: "" }));
          }}
          type="button"
        >
          {t(computersMessages.acpKeepSavedKey)}
        </button>
      ) : (
        docsLink
      );

    return (
      <Field
        autoComplete={spec.secret ? "new-password" : "off"}
        disabled={saving}
        hint={
          isCleared
            ? t(computersMessages.acpWillClearHint, {
                computer: computer.display_name,
              })
            : undefined
        }
        inputClassName={spec.secret ? undefined : "font-mono text-[13px]"}
        key={spec.key}
        label={spec.label}
        labelAction={labelRight}
        onChange={(event) => {
          const next = event.target.value;
          setErrorMessage(null);
          setClearedKeys((current) => ({ ...current, [spec.key]: false }));
          setValues((current) => ({ ...current, [spec.key]: next }));
        }}
        placeholder={spec.placeholder ?? spec.key}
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
        value={values[spec.key] ?? ""}
      />
    );
  }

  return (
    <ModalDialog
      footer={
        <>
          {setup && plugin.enabled ? (
            <Button
              disabled={saving || offline}
              onClick={() => void save(true)}
            >
              {t(computersMessages.acpDisable)}
            </Button>
          ) : null}
          <Button data-voice-close disabled={saving} onClick={onClose}>
            {t(commonMessages.cancel)}
          </Button>
          <Button
            disabled={saving || offline || blocked}
            form={formId}
            loading={saving}
            tone="primary"
            type="submit"
          >
            {t(
              saving
                ? computersMessages.acpSaving
                : setup && !clearingRequired
                  ? computersMessages.acpSaveAndEnable
                  : computersMessages.acpSaveAndProbe,
            )}
          </Button>
        </>
      }
      onClose={onClose}
      size={showSteps ? "lg" : "md"}
      headerActions={
        showSteps && hasSecrets ? (
          <Hint
            focusable
            align="end"
            placement="bottom"
            className="text-muted-foreground/70"
            text={t(computersMessages.acpEnableHint)}
          >
            <Icon icon={InformationCircleIcon} size={15} />
          </Hint>
        ) : null
      }
      title={
        <span className="flex min-w-0 items-center gap-2">
          {showSteps ? (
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
            signInAction={
              plugin.subscription_url ? (
                <a
                  className="rounded-md bg-primary px-2.5 py-0.5 text-xs font-medium text-primary-foreground hover:bg-primary/85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  href={plugin.subscription_url}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  {t(computersMessages.acpSubscriptionLink)}
                </a>
              ) : undefined
            }
          />
        ) : plugin.description ? (
          <p className="text-sm text-muted-foreground">{plugin.description}</p>
        ) : null}
        {!firstDocsSpecKey ? keyLink : null}
        {!setup && (
          <label className="flex cursor-pointer items-center justify-between gap-4 rounded-xl border border-border/70 bg-muted/30 px-3.5 py-3">
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium text-foreground">
                {t(computersMessages.acpEnableLabel, {
                  computer: computer.display_name,
                })}
              </span>
              {hasSecrets && !showSteps && (
                <span className="mt-0.5 block text-xs text-muted-foreground">
                  {t(computersMessages.acpEnableHint)}
                </span>
              )}
            </span>
            <input
              aria-label={t(computersMessages.acpEnableLabel, {
                computer: computer.display_name,
              })}
              checked={enabled && !clearingRequired}
              className="agent-connector-switch"
              disabled={saving || clearingRequired}
              onChange={(event) => {
                setErrorMessage(null);
                setEnabled(event.target.checked);
              }}
              role="switch"
              type="checkbox"
            />
          </label>
        )}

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
          <div className="rounded-xl border border-border/60">
            <button
              aria-expanded={advancedOpen}
              className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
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
              <div className="space-y-3.5 border-t border-border/60 p-3.5">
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
