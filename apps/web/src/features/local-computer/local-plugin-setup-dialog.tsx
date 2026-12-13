import {
  ArrowDown01Icon,
  ViewIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { type FormEvent, useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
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

import { CommandLine } from "./computer-app-setup-dialog";
import { computersMessages } from "./computers.messages";

type LocalComputer = TeamHubLocalComputerPage["items"][number];

export interface PluginSetupDialogProps {
  computer: LocalComputer;
  plugin: TeamHubLocalComputerPlugin;
  onClose: () => void;
  onSave: (
    body: TeamHubPluginConfigureRequest,
  ) => Promise<TeamHubPluginConfigureView>;
}

function localPluginErrorText(error: unknown, t: Translate): string {
  if (error instanceof TeamHubError) {
    switch (error.code) {
      case "LOCAL_PLUGIN_FORBIDDEN":
        return t(computersMessages.acpErrorForbidden);
      case "LOCAL_COMPUTER_OFFLINE":
        return t(computersMessages.acpErrorOffline);
      case "LOCAL_PLUGIN_AUTH_FAILED":
        return t(computersMessages.acpErrorAuthFailed);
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

  const primarySpecs = plugin.allowed_env.filter(
    (spec) => spec.required || spec.secret,
  );
  const advancedSpecs = plugin.allowed_env.filter(
    (spec) => !spec.required && !spec.secret,
  );
  const firstDocsSpecKey = primarySpecs[0]?.key ?? plugin.allowed_env[0]?.key;

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    setErrorMessage(null);

    const env: Record<string, string> = {};
    const clearEnvKeys: string[] = [];
    for (const spec of plugin.allowed_env) {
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
      enabled,
      ...(plugin.fingerprint ? { fingerprint: plugin.fingerprint } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(clearEnvKeys.length > 0 ? { clear_env_keys: clearEnvKeys } : {}),
    };

    setSaving(true);
    try {
      const view = await onSave(request);
      if (
        enabled &&
        view.plugin.status === "authentication_required" &&
        Object.keys(env).length > 0
      ) {
        setErrorMessage(t(computersMessages.acpErrorAuthFailed));
        setSaving(false);
        return;
      }
      onClose();
    } catch (error) {
      setErrorMessage(localPluginErrorText(error, t));
      setSaving(false);
    }
  }

  function renderEnvSpec(spec: TeamHubPluginEnvKeySpec) {
    const isAlreadySaved = configuredSet.has(spec.key);
    const isCleared = Boolean(clearedKeys[spec.key]);
    const isReplacing = Boolean(replacingKeys[spec.key]);
    const showSavedMask = isAlreadySaved && !isCleared && !isReplacing;
    const isVisible = Boolean(visibleKeys[spec.key]);
    const docsLink =
      plugin.docs_url && spec.key === firstDocsSpecKey ? (
        <a
          className="text-xs font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          href={plugin.docs_url}
          rel="noopener noreferrer"
          target="_blank"
        >
          {t(computersMessages.acpGetKeyLink)}
        </a>
      ) : null;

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
          <Button data-voice-close disabled={saving} onClick={onClose}>
            {t(commonMessages.cancel)}
          </Button>
          <Button
            disabled={saving}
            form={formId}
            loading={saving}
            tone="primary"
            type="submit"
          >
            {t(
              saving
                ? computersMessages.acpSaving
                : computersMessages.acpSaveAndProbe,
            )}
          </Button>
        </>
      }
      onClose={onClose}
      size="md"
      title={t(computersMessages.acpDialogTitle, { plugin: plugin.name })}
    >
      <form
        className="space-y-4 px-1 pb-1"
        id={formId}
        onSubmit={(event) => void handleSubmit(event)}
      >
        {plugin.description ? (
          <p className="text-sm text-muted-foreground">{plugin.description}</p>
        ) : null}

        <label className="flex cursor-pointer items-center justify-between gap-4 rounded-xl border border-border/70 bg-muted/30 px-3.5 py-3">
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium text-foreground">
              {t(computersMessages.acpEnableLabel, {
                computer: computer.display_name,
              })}
            </span>
            <span className="mt-0.5 block text-xs text-muted-foreground">
              {t(computersMessages.acpEnableHint)}
            </span>
          </span>
          <input
            aria-label={t(computersMessages.acpEnableLabel, {
              computer: computer.display_name,
            })}
            checked={enabled}
            className="agent-connector-switch"
            disabled={saving}
            onChange={(event) => {
              setErrorMessage(null);
              setEnabled(event.target.checked);
            }}
            role="switch"
            type="checkbox"
          />
        </label>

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

        {errorMessage ? (
          <p
            className="rounded-xl border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3.5 py-2.5 text-xs text-app-danger"
            role="alert"
          >
            {errorMessage}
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
