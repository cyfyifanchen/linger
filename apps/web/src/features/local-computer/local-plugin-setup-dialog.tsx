import {
  ArrowDown01Icon,
  Delete02Icon,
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
  pluginRuntimeStatus,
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
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [removing, setRemoving] = useState<TeamHubPluginEnvKeySpec | null>(
    null,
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
  const ready = pluginRuntimeStatus(plugin) === "ready";
  // Saved values never enter the form. Empty input always preserves them.
  const env = Object.fromEntries<string>(
    plugin.allowed_env.flatMap(({ key }) => {
      const value = drafts[key]?.trim();
      return value ? [[key, value]] : [];
    }),
  );
  const changed = Object.keys(env).length > 0;
  const checkOnly = ready && !changed;
  const clearingRequired =
    plugin.enabled && removing?.required && isStandaloneRuntime(plugin);
  const blocked = runtimeBlockedByPolicy(computer, plugin);
  const offline = computer.status !== "online";

  async function save(request: TeamHubPluginConfigureRequest) {
    if (saving || offline || (blocked && request.enabled)) return;
    setErrorMessage(null);
    // A CLI may already be signed in locally. Let its probe decide first.
    const missing = plugin.allowed_env.find(
      (spec) =>
        spec.required &&
        !configuredSet.has(spec.key) &&
        !request.env?.[spec.key],
    );
    const authError = missing
      ? t(computersMessages.acpFieldRequired, { label: missing.label })
      : t(computersMessages.acpErrorAuthFailed);
    setRemoving(null);
    setSaving(true);
    try {
      const view = await onSave({
        ...request,
        ...(plugin.fingerprint ? { fingerprint: plugin.fingerprint } : {}),
      });
      if (
        request.enabled &&
        isStandaloneRuntime(plugin) &&
        view.plugin.status === "authentication_required"
      ) {
        setErrorMessage(authError);
        return;
      }
      onClose();
    } catch (error) {
      setErrorMessage(localPluginErrorText(error, t, authError));
    } finally {
      setSaving(false);
    }
  }

  const linkField = primarySpecs.find((spec) => spec.secret) ?? primarySpecs[0];
  const links =
    plugin.docs_url || isRuntime ? (
      <div className="flex shrink-0 items-center gap-3 text-xs text-muted-foreground">
        {plugin.docs_url ? (
          <a
            className="hover:text-foreground"
            href={plugin.docs_url}
            rel="noopener noreferrer"
            target="_blank"
          >
            {t(computersMessages.acpGetKeyLink)}
          </a>
        ) : null}
        {plugin.subscription_url ? (
          <a
            className="hover:text-foreground"
            href={plugin.subscription_url}
            rel="noopener noreferrer"
            target="_blank"
          >
            {t(computersMessages.acpSubscriptionLink)}
          </a>
        ) : isRuntime ? (
          <button className="opacity-50" disabled type="button">
            {t(computersMessages.acpSubscriptionLink)}
          </button>
        ) : null}
      </div>
    ) : null;
  function renderEnvSpec(spec: TeamHubPluginEnvKeySpec) {
    const saved = configuredSet.has(spec.key);
    const draft = drafts[spec.key] ?? "";
    const isVisible = Boolean(visibleKeys[spec.key]);
    const removeLabel = t(computersMessages.acpRemoveValue, {
      label: spec.label,
    });
    return (
      <Field
        key={spec.key}
        autoComplete={spec.secret ? "new-password" : "off"}
        disabled={saving}
        className="[overflow-wrap:anywhere]"
        label={spec.label}
        labelAction={spec === linkField ? links : undefined}
        aria-description={
          saved ? t(computersMessages.acpReplaceValue) : undefined
        }
        onChange={(event) => {
          const value = event.target.value;
          setErrorMessage(null);
          setDrafts((current) => ({ ...current, [spec.key]: value }));
          if (!value && isVisible)
            setVisibleKeys((current) => ({ ...current, [spec.key]: false }));
        }}
        placeholder={
          saved
            ? spec.secret
              ? "••••••••••••"
              : t(computersMessages.acpSavedBadge)
            : (spec.placeholder ?? spec.key)
        }
        spellCheck={false}
        suffix={
          saved && !changed ? (
            <Button
              aria-label={removeLabel}
              title={removeLabel}
              size="icon"
              tone="ghost"
              disabled={
                saving ||
                offline ||
                (blocked && plugin.enabled && !spec.required)
              }
              data-voice-risk="never"
              onClick={() => setRemoving(spec)}
              type="button"
            >
              <Icon icon={Delete02Icon} size={16} />
            </Button>
          ) : spec.secret && (draft || !saved) ? (
            <Button
              aria-label={t(
                isVisible
                  ? computersMessages.acpHideSecret
                  : computersMessages.acpShowSecret,
              )}
              aria-pressed={isVisible}
              size="icon"
              tone="ghost"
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
            </Button>
          ) : undefined
        }
        type={spec.secret && !isVisible ? "password" : "text"}
        value={draft}
      />
    );
  }

  return (
    <>
      <ModalDialog
        footer={
          <div className="flex w-full flex-wrap items-center justify-end gap-2">
            {!linkField && links ? (
              <div className="mr-auto">{links}</div>
            ) : null}
            {advancedSpecs.length > 0 ? (
              <button
                aria-expanded={advancedOpen}
                className="mr-auto flex items-center gap-1 rounded-sm py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
            ) : null}
            {setup && plugin.enabled ? (
              <Button
                disabled={saving || offline}
                onClick={() => void save({ enabled: false })}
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
              tone={checkOnly ? "secondary" : "primary"}
              type="submit"
            >
              {t(
                saving
                  ? computersMessages.acpSaving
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
        size={isRuntime ? "lg" : "md"}
        headerActions={
          hasSecrets ? (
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
            void save({ enabled: true, ...(changed ? { env } : {}) });
          }}
        >
          {isRuntime ? (
            <RuntimeSetupSteps
              icon={
                <PluginLogo
                  active={ready}
                  iconSvg={plugin.icon_svg}
                  size={14}
                />
              }
              name={plugin.name}
              installed={plugin.installed}
              ready={ready}
              installCommand={
                plugin.installed ? undefined : plugin.install_hint
              }
            />
          ) : plugin.description ? (
            <p className="text-sm text-muted-foreground">
              {plugin.description}
            </p>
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

          {advancedOpen && advancedSpecs.length > 0 ? (
            <div className="space-y-3.5">
              {advancedSpecs.map(renderEnvSpec)}
            </div>
          ) : null}

          {blocked || errorMessage ? (
            <p
              className="rounded-xl border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3.5 py-2.5 text-xs text-app-danger"
              role="alert"
            >
              {errorMessage ?? t(computersMessages.acpExecutionBlocked)}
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
      {removing ? (
        <ModalDialog
          size="sm"
          title={t(computersMessages.acpConfirmRemoval, {
            label: removing.label,
          })}
          onClose={() => setRemoving(null)}
          footer={
            <>
              <Button data-autofocus onClick={() => setRemoving(null)}>
                {t(commonMessages.cancel)}
              </Button>
              <Button
                tone="danger"
                data-voice-risk="never"
                disabled={saving || offline}
                onClick={() =>
                  void save({
                    enabled: plugin.enabled && !clearingRequired,
                    clear_env_keys: [removing.key],
                  })
                }
              >
                {t(
                  clearingRequired
                    ? computersMessages.acpClearAndDisable
                    : commonMessages.remove,
                )}
              </Button>
            </>
          }
        >
          <p className="px-5 py-3 text-sm text-muted-foreground">
            {t(
              clearingRequired
                ? computersMessages.acpDisableOnRemoval
                : computersMessages.acpRemovalNotice,
              { plugin: plugin.name },
            )}
          </p>
        </ModalDialog>
      ) : null}
    </>
  );
}
