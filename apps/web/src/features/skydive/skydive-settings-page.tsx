import {
  Cancel01Icon,
  ComputerIcon,
  Cursor01Icon,
  Mic01Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  SettingRow,
  SettingsCard,
  SettingsPage,
  SettingsPageBody,
  SettingsPageHeader,
  SettingsSection,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import { commonMessages } from "@/i18n/common.messages";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  getSkydiveBridge,
  type SkydiveDesktopApi,
  type SkydivePermissionAction,
  type SkydivePermissionId,
  type SkydivePermissionsStatus,
  type SkydivePermissionState,
  type SkydiveSettingControl,
  type SkydiveSettingsSection,
  type SkydiveStatus,
} from "./skydive-bridge";
import { skydiveMessages as m } from "./skydive.messages";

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

const HOTKEY_PRESETS = [
  { value: "", label: "None" },
  { value: "Ctrl+Space", label: "Ctrl+Space" },
  { value: "Option+Space", label: "Option+Space" },
  { value: "Ctrl+Shift+Space", label: "Ctrl+Shift+Space" },
  { value: "Ctrl+Shift+S", label: "Ctrl+Shift+S" },
] as const;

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
  const [clearedNotice, setClearedNotice] = useState(false);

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

  const handleClearMemory = useCallback(async () => {
    setSavingControlId("clearMemory");
    setActionFailed(false);
    setClearedNotice(false);
    try {
      await bridge.stop();
      setClearedNotice(true);
    } catch {
      setActionFailed(true);
    } finally {
      setSavingControlId(null);
    }
  }, [bridge]);

  const {
    shortcutControl,
    providerControl,
    modelNameControl,
    pointerSpeedControl,
    systemPromptControl,
  } = useMemo(() => {
    const sections = data?.sections ?? [];
    return {
      shortcutControl: findControl(sections, "launcherShortcut"),
      providerControl: findControl(sections, "provider"),
      modelNameControl: findControl(sections, "modelName"),
      pointerSpeedControl: findControl(sections, "pointerSpeedMode"),
      systemPromptControl: findControl(sections, "systemPrompt"),
    };
  }, [data?.sections]);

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
    <SettingsPage>
      <SettingsPageHeader actions={headerActions} title={t(m.settingsTitle)} />
      <p className="mt-1.5 text-sm text-muted-foreground">
        {t(m.settingsSubtitle)}
      </p>
      <SettingsPageBody>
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

            <SkydivePermissionsBanner
              busy={busyPermission}
              onRefresh={() => void handleRefreshPermissions()}
              onRequest={(permission, action) =>
                void handleRequestPermission(permission, action)
              }
              permissions={data.permissions}
            />

            {data.sections.length > 0 ? (
              <SkydiveMinimalSettingsList
                clearedNotice={clearedNotice}
                modelNameControl={modelNameControl}
                onClearMemory={() => void handleClearMemory()}
                onUpdate={(id, value) => void handleUpdateSetting(id, value)}
                pointerSpeedControl={pointerSpeedControl}
                providerControl={providerControl}
                savingControlId={savingControlId}
                shortcutControl={shortcutControl}
                systemPromptControl={systemPromptControl}
              />
            ) : (
              <SettingsCard divided={false}>
                <p className="px-4 py-4 text-sm text-muted-foreground">
                  {t(m.noDynamicSections)}
                </p>
              </SettingsCard>
            )}
          </>
        ) : null}
      </SettingsPageBody>
    </SettingsPage>
  );
}

interface PermissionRowDescriptor {
  readonly id: SkydivePermissionId;
  readonly icon: IconSvgElement;
  readonly label: Message<string>;
  readonly state: SkydivePermissionState;
}

/** Shows macOS permission prompts only when at least one required permission is missing. */
function SkydivePermissionsBanner({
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
    return null;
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

const CUSTOM_MODEL_VALUE = "__skydive_custom_model__";

function SkydiveMinimalSettingsList({
  clearedNotice,
  modelNameControl,
  onClearMemory,
  onUpdate,
  pointerSpeedControl,
  providerControl,
  savingControlId,
  shortcutControl,
  systemPromptControl,
}: {
  clearedNotice: boolean;
  modelNameControl: SkydiveSettingControl | undefined;
  onClearMemory: () => void;
  onUpdate: (id: string, value: string) => void;
  pointerSpeedControl: SkydiveSettingControl | undefined;
  providerControl: SkydiveSettingControl | undefined;
  savingControlId: string | null;
  shortcutControl: SkydiveSettingControl | undefined;
  systemPromptControl: SkydiveSettingControl | undefined;
}) {
  const t = useT();
  const [customModelOpen, setCustomModelOpen] = useState(false);
  const [customModelDraft, setCustomModelDraft] = useState("");
  const [prevProvider, setPrevProvider] = useState(providerControl?.value);

  if (prevProvider !== providerControl?.value) {
    setPrevProvider(providerControl?.value);
    setCustomModelOpen(false);
    setCustomModelDraft("");
  }

  const activeProviderChoice = useMemo(
    () =>
      (providerControl?.choices ?? []).find(
        (choice) => choice.value === providerControl?.value,
      ),
    [providerControl?.choices, providerControl?.value],
  );
  const reusedByokSummary = providerControl?.hint?.startsWith(
    "[Reusing Linger BYOK]",
  )
    ? providerControl.hint.slice("[Reusing Linger BYOK]".length).trim()
    : undefined;
  const runtimeCaption = activeProviderChoice?.caption ?? reusedByokSummary;

  const modelOptions = useMemo(() => {
    const items: Array<{
      readonly value: string;
      readonly label: string;
      readonly caption?: string;
    }> = [];
    const seen = new Set<string>();
    for (const choice of modelNameControl?.choices ?? []) {
      const val = choice.value.trim();
      if (!val || seen.has(val)) continue;
      seen.add(val);
      items.push({
        value: val,
        label: choice.label,
        ...(choice.caption ? { caption: choice.caption } : {}),
      });
    }
    const current = modelNameControl?.value.trim() ?? "";
    if (
      current &&
      current !== "fake-v1" &&
      providerControl?.value !== "fake" &&
      !seen.has(current)
    ) {
      items.push({ value: current, label: current });
    }
    return items;
  }, [
    modelNameControl?.choices,
    modelNameControl?.value,
    providerControl?.value,
  ]);

  const effectiveModelValue =
    modelNameControl?.value &&
    modelNameControl.value !== "fake-v1" &&
    providerControl?.value !== "fake"
      ? modelNameControl.value
      : (modelOptions[0]?.value ?? "");
  const activeModelChoice = modelOptions.find(
    (option) => option.value === effectiveModelValue,
  );
  const modelCaption = activeModelChoice?.caption ?? reusedByokSummary;

  const handleModelSelectChange = (nextValue: string) => {
    if (nextValue === CUSTOM_MODEL_VALUE) {
      setCustomModelDraft(effectiveModelValue);
      setCustomModelOpen(true);
      return;
    }
    setCustomModelOpen(false);
    if (nextValue && nextValue !== modelNameControl?.value) {
      onUpdate("modelName", nextValue);
    }
  };

  const commitCustomModel = () => {
    const trimmed = customModelDraft.trim();
    if (!trimmed) return;
    setCustomModelOpen(false);
    if (trimmed !== modelNameControl?.value) {
      onUpdate("modelName", trimmed);
    }
  };

  const shortcutOptions = useMemo(() => {
    const current = shortcutControl?.value.trim() ?? "";
    const items: Array<{ readonly value: string; readonly label: string }> =
      HOTKEY_PRESETS.map((preset) => ({
        value: preset.value,
        label: preset.value === "" ? t(m.hotkeyPlaceholder) : preset.label,
      }));
    if (current && !items.some((item) => item.value === current)) {
      items.push({ value: current, label: current });
    }
    return items;
  }, [shortcutControl?.value, t]);

  const mouseSpeedOptions = useMemo(
    () => [
      { value: "balanced", label: t(m.mouseSpeedDefault) },
      { value: "deliberate", label: t(m.mouseSpeedDeliberate) },
      { value: "fast", label: t(m.mouseSpeedFast) },
    ],
    [t],
  );

  return (
    <div
      className="flex flex-col divide-y divide-border/70"
      data-skydive-essentials=""
    >
      {shortcutControl ? (
        <div
          className="flex items-center justify-between gap-4 py-4"
          data-skydive-control={shortcutControl.id}
        >
          <span className="text-sm font-medium text-foreground">
            {t(m.hotkeyLabel)}
          </span>
          <Select
            align="right"
            aria-label={t(m.hotkeyLabel)}
            disabled={
              !shortcutControl.enabled || savingControlId === "launcherShortcut"
            }
            onValueChange={(value) => onUpdate("launcherShortcut", value)}
            value={shortcutControl.value}
            variant="pill"
          >
            {shortcutOptions.map((choice) => (
              <SelectItem key={choice.value || "__none__"} value={choice.value}>
                {choice.label}
              </SelectItem>
            ))}
          </Select>
        </div>
      ) : null}

      {providerControl ? (
        <div
          className="flex items-center justify-between gap-4 py-4"
          data-skydive-control={providerControl.id}
        >
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground">
              {t(m.runtimeLabel)}
            </div>
            {runtimeCaption ? (
              <div className="mt-0.5 truncate text-xs text-muted-foreground">
                {runtimeCaption}
              </div>
            ) : null}
          </div>
          <div className="min-w-0 shrink-0 sm:max-w-60">
            <Select
              align="right"
              aria-label={t(m.runtimeLabel)}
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
        </div>
      ) : null}

      {modelNameControl && providerControl?.value !== "fake" ? (
        <div
          className="flex flex-col gap-2.5 py-4"
          data-skydive-control={modelNameControl.id}
        >
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="text-sm font-medium text-foreground">
                {t(m.modelLabel)}
              </div>
              {modelCaption ? (
                <div className="mt-0.5 truncate text-xs text-muted-foreground">
                  {modelCaption}
                </div>
              ) : null}
            </div>
            <div className="min-w-0 shrink-0 sm:max-w-72">
              <Select
                align="right"
                aria-label={t(m.modelLabel)}
                disabled={
                  !modelNameControl.enabled ||
                  savingControlId === "modelName" ||
                  savingControlId === "provider"
                }
                onValueChange={handleModelSelectChange}
                placeholder={t(m.modelCustomOption)}
                value={
                  customModelOpen ? CUSTOM_MODEL_VALUE : effectiveModelValue
                }
                variant="pill"
              >
                {modelOptions.map((choice) => (
                  <SelectItem key={choice.value} value={choice.value}>
                    {choice.label}
                  </SelectItem>
                ))}
                <SelectItem value={CUSTOM_MODEL_VALUE}>
                  {t(m.modelCustomOption)}
                </SelectItem>
              </Select>
            </div>
          </div>

          {customModelOpen ? (
            <div className="flex items-center gap-2">
              <input
                aria-label={t(m.modelCustomOption)}
                className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-card px-3 text-xs text-foreground placeholder:text-muted-foreground/70 focus:border-foreground/30 focus:ring-2 focus:ring-ring/30 focus:outline-none"
                onChange={(event) => setCustomModelDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    commitCustomModel();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    setCustomModelOpen(false);
                  }
                }}
                placeholder={t(m.modelCustomPlaceholder)}
                type="text"
                value={customModelDraft}
              />
              <Button
                disabled={
                  !customModelDraft.trim() || savingControlId === "modelName"
                }
                onClick={commitCustomModel}
                size="compact"
                tone="primary"
              >
                {t(m.modelCustomSave)}
              </Button>
              <Button
                onClick={() => setCustomModelOpen(false)}
                size="compact"
                tone="ghost"
              >
                {t(m.modelCustomCancel)}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {pointerSpeedControl ? (
        <div
          className="flex items-center justify-between gap-4 py-4"
          data-skydive-control={pointerSpeedControl.id}
        >
          <span className="text-sm font-medium text-foreground">
            {t(m.mouseSpeedLabel)}
          </span>
          <Select
            align="right"
            aria-label={t(m.mouseSpeedLabel)}
            disabled={
              !pointerSpeedControl.enabled ||
              savingControlId === "pointerSpeedMode"
            }
            onValueChange={(value) => onUpdate("pointerSpeedMode", value)}
            value={pointerSpeedControl.value || "balanced"}
            variant="pill"
          >
            {mouseSpeedOptions.map((choice) => (
              <SelectItem key={choice.value} value={choice.value}>
                {choice.label}
              </SelectItem>
            ))}
          </Select>
        </div>
      ) : null}

      {systemPromptControl ? (
        <div
          className="flex flex-col gap-2.5 py-4"
          data-skydive-control={systemPromptControl.id}
        >
          <label
            className="text-sm font-medium text-foreground"
            htmlFor="skydive-custom-instructions"
          >
            {t(m.customInstructionsLabel)}
          </label>
          <SkydiveCustomInstructionsBox
            disabled={
              !systemPromptControl.enabled || savingControlId === "systemPrompt"
            }
            onCommit={(value) => onUpdate("systemPrompt", value)}
            placeholder={t(m.customInstructionsPlaceholder)}
            value={systemPromptControl.value}
          />
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-4 py-4">
        <div className="min-w-0">
          <div className="text-sm font-medium text-foreground">
            {t(m.clearMemoryLabel)}
          </div>
          {clearedNotice ? (
            <div className="mt-0.5 text-xs text-muted-foreground" role="status">
              {t(m.clearedNotice)}
            </div>
          ) : null}
        </div>
        <Button
          disabled={savingControlId === "clearMemory"}
          onClick={onClearMemory}
          size="compact"
          tone="subtle"
        >
          <Icon icon={Cancel01Icon} size={13} />
          <span>{t(m.clearAction)}</span>
        </Button>
      </div>
    </div>
  );
}

function SkydiveCustomInstructionsBox({
  disabled,
  onCommit,
  placeholder,
  value,
}: {
  disabled: boolean;
  onCommit: (value: string) => void;
  placeholder: string;
  value: string;
}) {
  const [draft, setDraft] = useState(value);
  const [prevValue, setPrevValue] = useState(value);

  if (prevValue !== value) {
    setPrevValue(value);
    setDraft(value);
  }

  const commitIfChanged = () => {
    if (draft !== value) {
      onCommit(draft);
    }
  };

  return (
    <textarea
      className="min-h-28 w-full resize-y rounded-xl border border-border bg-card px-3.5 py-2.5 text-sm text-foreground placeholder:text-muted-foreground/70 focus:border-foreground/30 focus:ring-2 focus:ring-ring/30 focus:outline-none disabled:opacity-50"
      disabled={disabled}
      id="skydive-custom-instructions"
      onBlur={commitIfChanged}
      onChange={(event) => setDraft(event.target.value)}
      placeholder={placeholder}
      rows={4}
      value={draft}
    />
  );
}

export default SkydiveSettingsPage;
