import { useCallback, useEffect, useState } from "react";

import { useDesktopLocalWorkspaceState } from "@/app/desktop-shell";
import { translate } from "@/i18n/language";

import { computersMessages } from "./computers.messages";

// The part of the desktop shell API (`window.lingerDesktop`, exposed by the
// Electron preload) that the Agent creation flow uses. In a browser it is
// absent and the CLI setup instructions are shown instead.
export interface DesktopComputerStatus {
  readonly bridge: string;
  readonly runtime: string;
  readonly computerId?: string;
  readonly activeOperations: number;
}

interface DesktopComputerApi {
  getStatus(): Promise<DesktopComputerStatus>;
  onStatus(callback: (status: DesktopComputerStatus) => void): () => void;
  enroll(): Promise<{ computerId: string }>;
}

export const desktopComputerApi = (): DesktopComputerApi | undefined =>
  typeof window === "undefined"
    ? undefined
    : (window as { lingerDesktop?: { computer?: DesktopComputerApi } })
        .lingerDesktop?.computer;

/**
 * Whether the active server ships a downloadable CLI Computer release.
 * The desktop app's own local server runs with its built-in Computer and
 * serves no `/install/` release, so CLI install entry points stay hidden while
 * the window shows it (and while that check is in flight so buttons never
 * flash). Browsers and desktop windows pointed at a remote server return true.
 */
export function useCliInstallAvailable(): boolean {
  return useDesktopLocalWorkspaceState() === "remote";
}

export interface DesktopComputer {
  readonly status: DesktopComputerStatus | undefined;
  /** The first status read has finished, whether or not it succeeded. */
  readonly settled: boolean;
  readonly connecting: boolean;
  readonly error: string | undefined;
  connect(): void;
}

// The computer this desktop app runs on, or undefined in a browser.
export function useDesktopComputer(): DesktopComputer | undefined {
  const [api] = useState(desktopComputerApi);
  const [status, setStatus] = useState<DesktopComputerStatus>();
  const [settled, setSettled] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!api) return;
    let active = true;
    // A status read that never answers must not hold the page back for long.
    const settleTimer = setTimeout(() => setSettled(true), 2_000);
    void api
      .getStatus()
      .then((next) => {
        if (active) setStatus(next);
      })
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(settleTimer);
        if (active) setSettled(true);
      });
    const off = api.onStatus((next) => setStatus(next));
    return () => {
      active = false;
      clearTimeout(settleTimer);
      off();
    };
  }, [api]);

  const connect = useCallback(() => {
    if (!api) return;
    setConnecting(true);
    setError(undefined);
    api
      .enroll()
      .then(({ computerId }) =>
        setStatus((current) =>
          current ? { ...current, computerId } : current,
        ),
      )
      .catch((reason: unknown) =>
        setError(
          reason instanceof Error
            ? reason.message
            : translate(computersMessages.couldNotConnect),
        ),
      )
      .finally(() => setConnecting(false));
  }, [api]);

  return api ? { status, settled, connecting, error, connect } : undefined;
}

export type DesktopPermissionId =
  | "screen_recording"
  | "accessibility"
  | "microphone";

// A permission step the desktop app takes on its own Mac without TeamHub.
// It runs Linger's own steps and opens any System Settings pane; CuaDriver's
// prompt and restart need the daemon.
export type DesktopPermissionStep =
  | {
      readonly action: "prompt";
      readonly subject: "linger";
      readonly permission: DesktopPermissionId;
    }
  | {
      readonly action: "open_settings";
      readonly subject: "linger" | "computer_use";
      readonly permission: DesktopPermissionId;
    }
  | { readonly action: "relaunch"; readonly subject: "linger" };

export interface DesktopPermissions {
  act(step: DesktopPermissionStep): Promise<void>;
}

// The desktop app's permission steps, or undefined in a browser or off macOS.
export function desktopPermissions(): DesktopPermissions | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as { lingerDesktop?: { permissions?: DesktopPermissions } })
        .lingerDesktop?.permissions;
}
