export type SkydiveMode = "dry-run" | "background" | "drive" | "guide";
export type SkydiveLauncherState =
  | "closed"
  | "returning"
  | "visible"
  | "working";
export type SkydivePermissionId =
  | "screen_recording"
  | "accessibility"
  | "microphone";
export type SkydivePermissionAction = "prompt" | "open_settings" | "relaunch";
export type SkydivePermissionState = "granted" | "denied" | "not_determined";

export interface SkydivePermissionsStatus {
  readonly screen_recording: SkydivePermissionState;
  readonly accessibility: "granted" | "denied";
  readonly microphone: SkydivePermissionState;
  readonly relaunch_required: boolean;
}

export interface SkydiveStatus {
  readonly available: boolean;
  readonly enabled: boolean;
  readonly state: SkydiveLauncherState;
  readonly mode: SkydiveMode;
  readonly settingsReady: boolean;
  readonly companionConnected: boolean;
  readonly error?: string;
}

export interface SkydiveControlOption {
  readonly value: string;
  readonly label: string;
  readonly caption?: string;
  readonly group?: string;
  readonly provider?: string;
  readonly needsApiKey?: boolean;
}

export interface SkydiveSettingControl {
  readonly id: string;
  readonly label: string;
  readonly kind:
    | "toggle"
    | "choice"
    | "slider"
    | "text"
    | "shortcut"
    | "action"
    | "info";
  readonly value: string;
  readonly enabled: boolean;
  readonly hint?: string;
  readonly choices?: readonly SkydiveControlOption[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly step?: number;
}

export interface SkydiveSettingsSection {
  readonly title: string;
  readonly controls: readonly SkydiveSettingControl[];
}

export interface SkydiveAnchor {
  readonly x: number;
  readonly y: number;
  readonly diameter?: number;
}

export interface SkydiveDryRunResult {
  readonly ok: boolean;
  readonly commands: readonly string[];
  readonly error?: string;
}

export interface SkydiveDesktopApi {
  tryAcquireMicrophone?(): Promise<string | undefined>;
  releaseMicrophone?(id: string): Promise<void>;
  getStatus(): Promise<SkydiveStatus>;
  onStatus(cb: (status: SkydiveStatus) => void): () => void;
  open(anchor?: SkydiveAnchor): Promise<void>;
  hide(): Promise<void>;
  stop(): Promise<void>;
  getSettings(): Promise<readonly SkydiveSettingsSection[]>;
  updateSetting(
    id: string,
    value: string,
  ): Promise<readonly SkydiveSettingsSection[]>;
  setSecret?(provider: string, apiKey: string): Promise<void>;
  getPermissions(): Promise<SkydivePermissionsStatus>;
  requestPermission(
    permission: SkydivePermissionId,
    action: SkydivePermissionAction,
  ): Promise<SkydivePermissionsStatus>;
  runDryRunCheck(prompt?: string): Promise<SkydiveDryRunResult>;
}

/** True only inside Linger Desktop builds that expose the Skydive IPC bridge. */
export function hasSkydiveBridge(): boolean {
  if (typeof window === "undefined") return false;
  const skydive = (window as { lingerDesktop?: { skydive?: unknown } })
    .lingerDesktop?.skydive;
  return typeof skydive === "object" && skydive !== null;
}

/** Returns the Skydive desktop bridge when available, or undefined in browsers. */
export function getSkydiveBridge(): SkydiveDesktopApi | undefined {
  if (!hasSkydiveBridge()) return undefined;
  return (window as { lingerDesktop?: { skydive?: SkydiveDesktopApi } })
    .lingerDesktop?.skydive;
}
