import {
  ArrowDown01Icon,
  ComputerIcon,
  Cursor01Icon,
  Mic01Icon,
  RefreshIcon,
  Tick02Icon,
  ViewIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { fieldControlClassName } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { SegmentedTabs } from "@/components/ui/segmented-tabs";
import { Select, SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  SettingRow,
  SettingsCard,
  SettingsPage,
  SettingsSection,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import { commonMessages } from "@/i18n/common.messages";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  getSkydiveBridge,
  type SkydiveControlOption,
  type SkydiveDesktopApi,
  type SkydiveDryRunResult,
  type SkydiveMode,
  type SkydivePermissionAction,
  type SkydivePermissionId,
  type SkydivePermissionsStatus,
  type SkydivePermissionState,
  type SkydiveSettingControl,
  type SkydiveSettingsSection,
  type SkydiveStatus,
} from "./skydive-bridge";
import { skydiveMessages as m } from "./skydive.messages";

const ESSENTIAL_CONTROL_IDS = new Set([
  "launcherShortcut",
  "opensWithVoice",
  "provider",
]);

const MODE_DISPLAY_ORDER: readonly SkydiveMode[] = [
  "drive",
  "guide",
  "background",
  "dry-run",
];

const SECRET_PROVIDERS = [
  { id: "openai", label: "OpenAI" },
  { id: "anthropic", label: "Anthropic" },
  { id: "gemini", label: "Gemini" },
  { id: "xai", label: "xAI (Grok Live Voice)" },
  { id: "openai-compatible", label: "OpenAI-Compatible (BYOK)" },
  { id: "soniox", label: "Soniox" },
] as const;

function isNonLoopbackUrl(raw: string | undefined): boolean {
  const trimmed = raw?.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host !== "127.0.0.1" && host !== "localhost" && host !== "::1";
  } catch {
    return true;
  }
}

interface LoadedSkydiveState {
  readonly status: SkydiveStatus;
  readonly permissions: SkydivePermissionsStatus;
  readonly sections: readonly SkydiveSettingsSection[];
}

function findControl(
  sections: readonly SkydiveSettingsSection[],
  id: string,
): SkydiveSettingControl | undefined {
  for (const section of sections) {
    const found = section.controls.find((control) => control.id === id);
    if (found) return found;
  }
  return undefined;
}

function orderModeChoices(
  choices: readonly SkydiveControlOption[],
): readonly SkydiveControlOption[] {
  const rank = new Map<string, number>(
    MODE_DISPLAY_ORDER.map((value, index) => [value, index]),
  );
  return [...choices].sort(
    (a, b) => (rank.get(a.value) ?? 99) - (rank.get(b.value) ?? 99),
  );
}

function modeDescription(mode: string, t: ReturnType<typeof useT>): string {
  switch (mode) {
    case "drive":
      return t(m.modeDriveDesc);
    case "guide":
      return t(m.modeGuideDesc);
    case "background":
      return t(m.modeBackgroundDesc);
    default:
      return t(m.modeDryRunDesc);
  }
}

function permissionBadgeTone(
  state: SkydivePermissionState,
): "danger" | "neutral" | "warning" {
  switch (state) {
    case "granted":
      return "neutral";
    case "denied":
      return "danger";
    default:
      return "warning";
  }
}

function permissionBadgeText(
  state: SkydivePermissionState,
  t: ReturnType<typeof useT>,
): string {
  switch (state) {
    case "granted":
      return t(m.permissionGranted);
    case "denied":
      return t(m.permissionDenied);
    default:
      return t(m.permissionNotDetermined);
  }
}

/** Settings › Skydive (`/t/:tenantId/settings/skydive`). */
export function SkydiveSettingsPage() {
  const t = useT();
  const [bridge] = useState(getSkydiveBridge);

  if (!bridge) {
    return (
      <SettingsPage title={t(m.settingsTitle)}>
        <SettingsCard divided={false}>
          <p className="px-4 py-6 text-sm text-muted-foreground">
            {t(m.desktopOnly)}
          </p>
        </SettingsCard>
      </SettingsPage>
    );
  }

  return <SkydiveSettingsContent bridge={bridge} />;
}

function SkydiveSettingsContent({ bridge }: { bridge: SkydiveDesktopApi }) {
  const t = useT();
  const [data, setData] = useState<LoadedSkydiveState | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [actionFailed, setActionFailed] = useState(false);
  const [busyPermission, setBusyPermission] = useState(false);
  const [savingControlId, setSavingControlId] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setLoadFailed(false);
    try {
      const [status, permissions, sections] = await Promise.all([
        bridge.getStatus(),
        bridge.getPermissions(),
        bridge.getSettings(),
      ]);
      setData({ status, permissions, sections });
    } catch {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, [bridge]);

  useEffect(() => {
    let active = true;
    let wasConnected = false;
    void Promise.all([
      bridge.getStatus(),
      bridge.getPermissions(),
      bridge.getSettings(),
    ])
      .then(([status, permissions, sections]) => {
        if (!active) return;
        wasConnected = status.companionConnected;
        setData({ status, permissions, sections });
        setLoadFailed(false);
      })
      .catch(() => {
        if (!active) return;
        setLoadFailed(true);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    const refreshLivePermissions = () => {
      void bridge
        .getPermissions()
        .then((nextPermissions) => {
          if (!active) return;
          setData((prev) =>
            prev ? { ...prev, permissions: nextPermissions } : prev,
          );
        })
        .catch(() => undefined);
    };

    const unsubscribe = bridge.onStatus((nextStatus) => {
      if (!active) return;
      const becameConnected = !wasConnected && nextStatus.companionConnected;
      wasConnected = nextStatus.companionConnected;
      setData((prev) => (prev ? { ...prev, status: nextStatus } : prev));
      if (becameConnected) {
        refreshLivePermissions();
      }
    });

    const onWindowFocus = () => refreshLivePermissions();
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        refreshLivePermissions();
      }
    };
    window.addEventListener("focus", onWindowFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      active = false;
      unsubscribe();
      window.removeEventListener("focus", onWindowFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [bridge]);

  const handleRequestPermission = useCallback(
    async (
      permission: SkydivePermissionId,
      action: SkydivePermissionAction,
    ) => {
      setBusyPermission(true);
      setActionFailed(false);
      try {
        const nextPermissions = await bridge.requestPermission(
          permission,
          action,
        );
        setData((prev) =>
          prev ? { ...prev, permissions: nextPermissions } : prev,
        );
      } catch {
        setActionFailed(true);
      } finally {
        setBusyPermission(false);
      }
    },
    [bridge],
  );

  const handleRefreshPermissions = useCallback(async () => {
    setBusyPermission(true);
    setActionFailed(false);
    try {
      const nextPermissions = await bridge.getPermissions();
      setData((prev) =>
        prev ? { ...prev, permissions: nextPermissions } : prev,
      );
    } catch {
      setActionFailed(true);
    } finally {
      setBusyPermission(false);
    }
  }, [bridge]);

  const handleUpdateSetting = useCallback(
    async (id: string, value: string) => {
      setSavingControlId(id);
      setActionFailed(false);
      try {
        const nextSections = await bridge.updateSetting(id, value);
        setData((prev) => {
          if (!prev) return prev;
          const nextStatus: SkydiveStatus =
            id === "enabled"
              ? { ...prev.status, enabled: value === "true" }
              : id === "mode" &&
                  (value === "dry-run" ||
                    value === "background" ||
                    value === "drive" ||
                    value === "guide")
                ? { ...prev.status, mode: value }
                : prev.status;
          return { ...prev, status: nextStatus, sections: nextSections };
        });
      } catch {
        setActionFailed(true);
      } finally {
        setSavingControlId(null);
      }
    },
    [bridge],
  );

  const {
    shortcutControl,
    openWithVoiceControl,
    voiceModeControl,
    providerControl,
    modelNameControl,
    baseUrlControl,
  } = useMemo(() => {
    const sections = data?.sections ?? [];
    return {
      shortcutControl: findControl(sections, "launcherShortcut"),
      openWithVoiceControl: findControl(sections, "opensWithVoice"),
      voiceModeControl: findControl(sections, "voiceMode"),
      providerControl: findControl(sections, "provider"),
      modelNameControl: findControl(sections, "modelName"),
      baseUrlControl: findControl(sections, "baseUrl"),
    };
  }, [data?.sections]);

  const showLocalVoiceCloudPlannerNotice = useMemo(() => {
    if (voiceModeControl?.value !== "local-live") return false;
    if (voiceModeControl.hint?.startsWith("[Remote Planner Active]")) {
      return true;
    }
    const provider = providerControl?.value;
    if (!provider || provider === "fake") return false;
    if (
      provider === "openai" ||
      provider === "anthropic" ||
      provider === "gemini" ||
      provider === "codex-cli"
    ) {
      return true;
    }
    if (provider === "openai-compatible") {
      return isNonLoopbackUrl(baseUrlControl?.value);
    }
    return false;
  }, [
    baseUrlControl?.value,
    providerControl?.value,
    voiceModeControl?.hint,
    voiceModeControl?.value,
  ]);

  const advancedSections = useMemo(
    () =>
      (data?.sections ?? [])
        .map((section) => ({
          ...section,
          controls: section.controls.filter(
            (control) => !ESSENTIAL_CONTROL_IDS.has(control.id),
          ),
        }))
        .filter((section) => section.controls.length > 0),
    [data?.sections],
  );

  const headerActions = data ? (
    <div className="flex items-center gap-3">
      <span
        className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
        data-skydive-connection={
          data.status.companionConnected ? "connected" : "offline"
        }
      >
        <span
          aria-hidden="true"
          className={cn(
            "size-2 rounded-full",
            data.status.companionConnected
              ? "bg-app-success"
              : "bg-muted-foreground/40",
          )}
        />
        {data.status.companionConnected
          ? t(m.companionConnected)
          : t(m.companionOffline)}
      </span>
      <input
        aria-checked={data.status.enabled}
        aria-label={t(m.enableSkydive)}
        checked={data.status.enabled}
        className="agent-connector-switch"
        disabled={savingControlId === "enabled"}
        onChange={(event) =>
          void handleUpdateSetting(
            "enabled",
            event.target.checked ? "true" : "false",
          )
        }
        role="switch"
        type="checkbox"
      />
    </div>
  ) : undefined;

  return (
    <SettingsPage actions={headerActions} title={t(m.settingsTitle)}>
      {loading && !data ? (
        <div
          aria-busy="true"
          className="flex flex-col gap-5"
          data-testid="skydive-settings-loading"
          role="status"
        >
          <Skeleton className="h-14 w-full rounded-2xl" />
          <Skeleton className="h-44 w-full rounded-2xl" />
        </div>
      ) : loadFailed && !data ? (
        <div className="flex flex-col items-start gap-3">
          <FormFeedback tone="danger">{t(m.loadFailed)}</FormFeedback>
          <Button onClick={() => void loadAll()} size="compact" tone="subtle">
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : data ? (
        <>
          {actionFailed ? (
            <FormFeedback tone="danger">{t(m.actionFailed)}</FormFeedback>
          ) : null}

          {!data.status.available ? (
            <FormFeedback tone="warning">{t(m.unavailable)}</FormFeedback>
          ) : null}

          {data.status.error ? (
            <FormFeedback tone="danger">{data.status.error}</FormFeedback>
          ) : null}

          <SkydivePermissionsCard
            busy={busyPermission}
            onRefresh={() => void handleRefreshPermissions()}
            onRequest={(permission, action) =>
              void handleRequestPermission(permission, action)
            }
            permissions={data.permissions}
          />

          {data.sections.length > 0 ? (
            <>
              <SkydiveEssentialsCard
                modelNameControl={modelNameControl}
                onUpdate={(id, value) => void handleUpdateSetting(id, value)}
                openWithVoiceControl={openWithVoiceControl}
                providerControl={providerControl}
                reusingLingerXaiVoiceKey={
                  voiceModeControl?.value === "xai-live" &&
                  Boolean(
                    voiceModeControl.hint?.startsWith(
                      "[Reusing Linger Voice Key]",
                    ),
                  )
                }
                savingControlId={savingControlId}
                shortcutControl={shortcutControl}
              />
              {showLocalVoiceCloudPlannerNotice ? (
                <FormFeedback tone="warning">
                  {t(m.localVoiceCloudPlannerNotice)}
                </FormFeedback>
              ) : null}
            </>
          ) : (
            <SettingsCard divided={false}>
              <p className="px-4 py-4 text-sm text-muted-foreground">
                {t(m.noDynamicSections)}
              </p>
            </SettingsCard>
          )}

          <SkydiveAdvancedDisclosure
            bridge={bridge}
            onToggle={() => setAdvancedOpen((prev) => !prev)}
            onUpdate={(id, value) => void handleUpdateSetting(id, value)}
            open={advancedOpen}
            savingControlId={savingControlId}
            sections={advancedSections}
          />
        </>
      ) : null}
    </SettingsPage>
  );
}

interface PermissionRowDescriptor {
  readonly id: SkydivePermissionId;
  readonly icon: IconSvgElement;
  readonly label: Message<string>;
  readonly state: SkydivePermissionState;
}

function SkydivePermissionsCard({
  busy,
  onRefresh,
  onRequest,
  permissions,
}: {
  busy: boolean;
  onRefresh: () => void;
  onRequest: (
    permission: SkydivePermissionId,
    action: SkydivePermissionAction,
  ) => void;
  permissions: SkydivePermissionsStatus;
}) {
  const t = useT();
  const allGranted =
    permissions.screen_recording === "granted" &&
    permissions.accessibility === "granted" &&
    permissions.microphone === "granted" &&
    !permissions.relaunch_required;

  if (allGranted) {
    return (
      <section aria-label={t(m.permissionsTitle)}>
        <SettingsCard data-skydive-permissions="granted" divided={false}>
          <div className="flex items-center justify-between gap-3 px-4 py-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-app-success/12 text-app-success">
                <Icon icon={Tick02Icon} size={12} />
              </span>
              <p className="truncate text-sm font-medium text-foreground">
                {t(m.permissionsTitle)}
                <span className="ml-2 font-normal text-muted-foreground">
                  · {t(m.permissionsAllGranted)}
                </span>
              </p>
            </div>
            <Button
              aria-label={t(m.refresh)}
              disabled={busy}
              onClick={onRefresh}
              size="compact"
              tone="ghost"
            >
              <Icon icon={RefreshIcon} size={14} />
            </Button>
          </div>
        </SettingsCard>
      </section>
    );
  }

  const rows: readonly PermissionRowDescriptor[] = [
    {
      id: "screen_recording",
      icon: ComputerIcon,
      label: m.permissionScreenRecording,
      state: permissions.screen_recording,
    },
    {
      id: "accessibility",
      icon: Cursor01Icon,
      label: m.permissionAccessibility,
      state: permissions.accessibility,
    },
    {
      id: "microphone",
      icon: Mic01Icon,
      label: m.permissionMicrophone,
      state: permissions.microphone,
    },
  ];

  const showRelaunch =
    permissions.relaunch_required || permissions.screen_recording === "denied";

  return (
    <SettingsSection
      actions={
        <>
          {showRelaunch ? (
            <Button
              disabled={busy}
              onClick={() => onRequest("screen_recording", "relaunch")}
              size="compact"
              tone={permissions.relaunch_required ? "primary" : "subtle"}
            >
              {t(m.permissionRelaunch)}
            </Button>
          ) : null}
          <Button
            aria-label={t(m.refresh)}
            disabled={busy}
            onClick={onRefresh}
            size="compact"
            tone="ghost"
          >
            <Icon icon={RefreshIcon} size={14} />
          </Button>
        </>
      }
      title={t(m.permissionsTitle)}
    >
      <SettingsCard data-skydive-permissions="incomplete">
        {rows.map((row) => (
          <SettingRow
            data-skydive-permission={row.id}
            key={row.id}
            label={t(row.label)}
            leading={<Icon icon={row.icon} size={17} />}
          >
            <SettingsStatusBadge tone={permissionBadgeTone(row.state)}>
              {permissionBadgeText(row.state, t)}
            </SettingsStatusBadge>
            {row.state === "not_determined" ? (
              <Button
                data-voice-risk="confirm"
                disabled={busy}
                onClick={() => onRequest(row.id, "prompt")}
                size="compact"
                tone="subtle"
              >
                {t(m.permissionGrant)}
              </Button>
            ) : row.state === "denied" ? (
              <div className="flex items-center gap-1.5">
                {row.id !== "microphone" ? (
                  <Button
                    data-voice-risk="confirm"
                    disabled={busy}
                    onClick={() => onRequest(row.id, "prompt")}
                    size="compact"
                    tone="subtle"
                  >
                    {t(m.permissionGrant)}
                  </Button>
                ) : null}
                <Button
                  disabled={busy}
                  onClick={() => onRequest(row.id, "open_settings")}
                  size="compact"
                  tone="ghost"
                >
                  {t(m.permissionOpenSettings)}
                </Button>
              </div>
            ) : null}
          </SettingRow>
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}

function SkydiveEssentialsCard({
  modelNameControl,
  onUpdate,
  openWithVoiceControl,
  providerControl,
  reusingLingerXaiVoiceKey,
  savingControlId,
  shortcutControl,
}: {
  modelNameControl: SkydiveSettingControl | undefined;
  onUpdate: (id: string, value: string) => void;
  openWithVoiceControl: SkydiveSettingControl | undefined;
  providerControl: SkydiveSettingControl | undefined;
  reusingLingerXaiVoiceKey: boolean;
  savingControlId: string | null;
  shortcutControl: SkydiveSettingControl | undefined;
}) {
  const t = useT();
  const reusedByokSummary = providerControl?.hint?.startsWith(
    "[Reusing Linger BYOK]",
  )
    ? providerControl.hint.slice("[Reusing Linger BYOK]".length).trim()
    : undefined;
  const modelSummary =
    modelNameControl?.value &&
    modelNameControl.value !== "fake-v1" &&
    providerControl?.value !== "fake"
      ? modelNameControl.value
      : reusedByokSummary || t(m.modelAutoSummary);

  return (
    <SettingsCard data-skydive-essentials="">
      {shortcutControl ? (
        <SettingRow
          data-skydive-control={shortcutControl.id}
          description={t(m.essentialShortcutDesc)}
          label={t(m.essentialShortcut)}
        >
          <SkydiveTextControlInput
            compact
            control={shortcutControl}
            disabled={
              !shortcutControl.enabled || savingControlId === "launcherShortcut"
            }
            onCommit={(value) => onUpdate("launcherShortcut", value)}
          />
        </SettingRow>
      ) : null}

      {openWithVoiceControl ? (
        <SettingRow
          data-skydive-control={openWithVoiceControl.id}
          description={
            reusingLingerXaiVoiceKey
              ? t(m.essentialOpenWithVoiceReusingXaiDesc)
              : t(m.essentialOpenWithVoiceDesc)
          }
          label={t(m.essentialOpenWithVoice)}
        >
          <input
            aria-checked={openWithVoiceControl.value === "true"}
            aria-label={t(m.essentialOpenWithVoice)}
            checked={openWithVoiceControl.value === "true"}
            className="agent-connector-switch"
            disabled={
              !openWithVoiceControl.enabled ||
              savingControlId === "opensWithVoice"
            }
            onChange={(event) =>
              onUpdate(
                "opensWithVoice",
                event.target.checked ? "true" : "false",
              )
            }
            role="switch"
            type="checkbox"
          />
        </SettingRow>
      ) : null}

      {providerControl ? (
        <SettingRow
          data-skydive-control={providerControl.id}
          description={modelSummary}
          label={t(m.essentialModel)}
        >
          <div className="min-w-0 sm:max-w-56">
            <Select
              align="right"
              aria-label={providerControl.label}
              disabled={
                !providerControl.enabled || savingControlId === "provider"
              }
              onValueChange={(value) => onUpdate("provider", value)}
              value={providerControl.value}
              variant="pill"
            >
              {(providerControl.choices ?? []).map((choice) => (
                <SelectItem key={choice.value} value={choice.value}>
                  {choice.label}
                </SelectItem>
              ))}
            </Select>
          </div>
        </SettingRow>
      ) : null}
    </SettingsCard>
  );
}

function SkydiveAdvancedDisclosure({
  bridge,
  onToggle,
  onUpdate,
  open,
  savingControlId,
  sections,
}: {
  bridge: SkydiveDesktopApi;
  onToggle: () => void;
  onUpdate: (id: string, value: string) => void;
  open: boolean;
  savingControlId: string | null;
  sections: readonly SkydiveSettingsSection[];
}) {
  const t = useT();

  return (
    <div className="flex flex-col gap-6">
      <SettingsCard divided={false}>
        <button
          aria-controls="skydive-advanced-panel"
          aria-expanded={open}
          className="flex w-full items-center justify-between gap-3 rounded-2xl px-4 py-3 text-left text-sm font-medium text-foreground transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          data-skydive-advanced-toggle=""
          onClick={onToggle}
          type="button"
        >
          <span>{t(m.advancedTitle)}</span>
          <Icon
            className={cn(
              "text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
              open ? "rotate-0" : "-rotate-90",
            )}
            icon={ArrowDown01Icon}
            size={15}
          />
        </button>
      </SettingsCard>

      {open ? (
        <div
          className="flex flex-col gap-6"
          data-skydive-advanced-panel=""
          id="skydive-advanced-panel"
        >
          {sections.map((section) => (
            <SettingsSection key={section.title} title={section.title}>
              <SettingsCard>
                {section.controls.map((control) => (
                  <SkydiveControlRow
                    busy={savingControlId === control.id}
                    control={control}
                    key={control.id}
                    onUpdate={onUpdate}
                  />
                ))}
              </SettingsCard>
            </SettingsSection>
          ))}

          {typeof bridge.setSecret === "function" ? (
            <SkydiveSecretSection setSecret={bridge.setSecret.bind(bridge)} />
          ) : null}

          <SkydiveDryRunSection
            runDryRunCheck={bridge.runDryRunCheck.bind(bridge)}
          />
        </div>
      ) : null}
    </div>
  );
}

function SkydiveControlRow({
  busy,
  control,
  onUpdate,
}: {
  busy: boolean;
  control: SkydiveSettingControl;
  onUpdate: (id: string, value: string) => void;
}) {
  const t = useT();
  const disabled = !control.enabled || busy;
  const choices =
    control.id === "mode"
      ? orderModeChoices(control.choices ?? [])
      : (control.choices ?? []);
  const description =
    control.id === "mode" ? modeDescription(control.value, t) : control.hint;

  return (
    <SettingRow
      data-skydive-control={control.id}
      description={description}
      label={control.label}
    >
      {control.kind === "toggle" ? (
        <input
          aria-checked={control.value === "true"}
          aria-label={control.label}
          checked={control.value === "true"}
          className="agent-connector-switch"
          disabled={disabled}
          onChange={(event) =>
            onUpdate(control.id, event.target.checked ? "true" : "false")
          }
          role="switch"
          type="checkbox"
        />
      ) : control.kind === "choice" ? (
        choices.length <= 4 ? (
          <SegmentedTabs
            disabled={disabled}
            items={choices.map((choice) => ({
              id: choice.value,
              label: choice.label,
            }))}
            label={control.label}
            onChange={(value) => onUpdate(control.id, value)}
            value={control.value}
          />
        ) : (
          <div className="min-w-0 sm:max-w-64">
            <Select
              align="right"
              aria-label={control.label}
              disabled={disabled}
              onValueChange={(value) => onUpdate(control.id, value)}
              value={control.value}
              variant="pill"
            >
              {choices.map((choice) => (
                <SelectItem key={choice.value} value={choice.value}>
                  {choice.label}
                </SelectItem>
              ))}
            </Select>
          </div>
        )
      ) : control.kind === "slider" ? (
        <div className="flex items-center gap-3">
          <input
            aria-label={control.label}
            className="voice-range-slider w-32"
            disabled={disabled}
            max={control.maximum ?? 100}
            min={control.minimum ?? 0}
            onChange={(event) => onUpdate(control.id, event.target.value)}
            step={control.step ?? 1}
            type="range"
            value={control.value}
          />
          <span className="min-w-10 text-right text-xs text-muted-foreground tabular-nums">
            {control.value}
          </span>
        </div>
      ) : control.kind === "text" || control.kind === "shortcut" ? (
        <SkydiveTextControlInput
          control={control}
          disabled={disabled}
          onCommit={(value) => onUpdate(control.id, value)}
        />
      ) : control.kind === "action" ? (
        <Button
          disabled={disabled}
          onClick={() => onUpdate(control.id, control.value || "trigger")}
          size="compact"
          tone="subtle"
        >
          {control.label}
        </Button>
      ) : (
        <span className="text-sm text-muted-foreground">{control.value}</span>
      )}
    </SettingRow>
  );
}

function SkydiveTextControlInput({
  compact = false,
  control,
  disabled,
  onCommit,
}: {
  compact?: boolean;
  control: SkydiveSettingControl;
  disabled: boolean;
  onCommit: (value: string) => void;
}) {
  const [draft, setDraft] = useState<{
    readonly base: string;
    readonly value: string;
  } | null>(null);
  const currentValue =
    draft && draft.base === control.value ? draft.value : control.value;

  function commit() {
    if (currentValue !== control.value) {
      onCommit(currentValue);
    }
    setDraft(null);
  }

  return (
    <input
      aria-label={control.label}
      className={cn(
        fieldControlClassName,
        compact ? "w-36 sm:w-44" : "w-56 sm:w-64",
        control.kind === "shortcut" && "font-mono",
      )}
      disabled={disabled}
      onBlur={commit}
      onChange={(event) =>
        setDraft({ base: control.value, value: event.target.value })
      }
      onKeyDown={(event) => {
        if (event.key === "Enter" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          commit();
        }
      }}
      type="text"
      value={currentValue}
    />
  );
}

function SkydiveSecretSection({
  setSecret,
}: {
  setSecret: NonNullable<SkydiveDesktopApi["setSecret"]>;
}) {
  const t = useT();
  const [provider, setProvider] = useState<string>("openai");
  const [apiKey, setApiKey] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedProvider, setSavedProvider] = useState<string | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);

  async function handleSave() {
    const trimmed = apiKey.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    setSaveFailed(false);
    setSavedProvider(null);
    try {
      await setSecret(provider, trimmed);
      setApiKey("");
      setRevealed(false);
      setSavedProvider(provider);
    } catch {
      setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsSection
      description={t(m.apiKeySectionDescription)}
      title={t(m.apiKeySectionTitle)}
    >
      <SettingsCard>
        <SettingRow label={t(m.apiKeyProvider)}>
          <div className="min-w-0 sm:max-w-64">
            <Select
              align="right"
              aria-label={t(m.apiKeyProvider)}
              disabled={saving}
              onValueChange={(next) => {
                setProvider(next);
                setSavedProvider(null);
                setSaveFailed(false);
              }}
              value={provider}
              variant="pill"
            >
              {SECRET_PROVIDERS.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.label}
                </SelectItem>
              ))}
            </Select>
          </div>
        </SettingRow>
        <SettingRow
          footer={
            saveFailed ? (
              <div className="mt-2.5">
                <FormFeedback tone="danger">
                  {t(m.apiKeySaveFailed)}
                </FormFeedback>
              </div>
            ) : savedProvider ? (
              <p className="mt-2.5 text-xs text-muted-foreground" role="status">
                {t(m.apiKeySaved, { provider: savedProvider })}
              </p>
            ) : null
          }
          label={t(m.apiKeyLabel)}
        >
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <input
                aria-label={t(m.apiKeyLabel)}
                autoComplete="off"
                className={cn(fieldControlClassName, "w-56 pr-9")}
                disabled={saving}
                onChange={(event) => {
                  setApiKey(event.target.value);
                  setSavedProvider(null);
                  setSaveFailed(false);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void handleSave();
                  }
                }}
                placeholder={t(m.apiKeyPlaceholder)}
                type={revealed ? "text" : "password"}
                value={apiKey}
              />
              <button
                aria-label={t(m.apiKeyToggleVisibility)}
                aria-pressed={revealed}
                className="absolute inset-y-0 right-0 flex w-9 items-center justify-center text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                onClick={() => setRevealed((prev) => !prev)}
                type="button"
              >
                <Icon icon={revealed ? ViewOffIcon : ViewIcon} size={15} />
              </button>
            </div>
            <Button
              disabled={!apiKey.trim()}
              loading={saving}
              onClick={() => void handleSave()}
              size="compact"
              tone="primary"
            >
              {t(m.apiKeySave)}
            </Button>
          </div>
        </SettingRow>
      </SettingsCard>
    </SettingsSection>
  );
}

function SkydiveDryRunSection({
  runDryRunCheck,
}: {
  runDryRunCheck: SkydiveDesktopApi["runDryRunCheck"];
}) {
  const t = useT();
  const [prompt, setPrompt] = useState("");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<SkydiveDryRunResult | null>(null);
  const [runFailed, setRunFailed] = useState(false);

  async function handleRun() {
    if (running) return;
    setRunning(true);
    setRunFailed(false);
    setResult(null);
    try {
      const next = await runDryRunCheck(prompt.trim() || undefined);
      setResult(next);
    } catch {
      setRunFailed(true);
    } finally {
      setRunning(false);
    }
  }

  return (
    <SettingsSection title={t(m.dryRunSectionTitle)}>
      <SettingsCard>
        <SettingRow
          description={t(m.dryRunRowDescription)}
          footer={
            runFailed ? (
              <div className="mt-2.5">
                <FormFeedback tone="danger">{t(m.dryRunFailed)}</FormFeedback>
              </div>
            ) : result ? (
              result.ok ? (
                <div className="mt-2.5 space-y-1.5" role="status">
                  <p className="text-xs text-muted-foreground">
                    {result.commands.length > 0
                      ? t(m.dryRunPassed, { count: result.commands.length })
                      : t(m.dryRunPassedEmpty)}
                  </p>
                  {result.commands.length > 0 ? (
                    <ul className="space-y-1 rounded-xl bg-muted/50 px-3 py-2 font-mono text-xs text-foreground">
                      {result.commands.map((cmd, index) => (
                        <li key={`${index}:${cmd}`}>{cmd}</li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : (
                <div className="mt-2.5">
                  <FormFeedback tone="danger">
                    {result.error || t(m.dryRunFailed)}
                  </FormFeedback>
                </div>
              )
            ) : null
          }
          label={t(m.dryRunRowLabel)}
        >
          <div className="flex flex-wrap items-center gap-2">
            <input
              aria-label={t(m.dryRunPromptPlaceholder)}
              className={cn(fieldControlClassName, "w-56")}
              disabled={running}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder={t(m.dryRunPromptPlaceholder)}
              type="text"
              value={prompt}
            />
            <Button
              loading={running}
              onClick={() => void handleRun()}
              size="compact"
              tone="primary"
            >
              {running ? t(m.dryRunRunning) : t(m.dryRunRun)}
            </Button>
          </div>
        </SettingRow>
      </SettingsCard>
    </SettingsSection>
  );
}
