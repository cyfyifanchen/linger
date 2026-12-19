import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type { TeamHubBrowserConnectionStatus } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";

import { computersMessages } from "../computers.messages";

export const LINGER_EXTENSION_URL =
  "https://chromewebstore.google.com/detail/linger/iimfdanpgnpccnaobfpiiofkegjeckjh";

type BrowserConnectionTone = "success" | "warning" | "neutral";

export function browserConnectionStateCopy(
  state: TeamHubBrowserConnectionStatus["state"],
  t: Translate,
): { label: string; short: string; tone: BrowserConnectionTone } {
  switch (state) {
    case "connected":
      return {
        short: t(computersMessages.connected),
        label: t(computersMessages.browserConnectedLabel),
        tone: "success",
      };
    case "token_invalid":
      return {
        short: t(computersMessages.tokenExpired),
        label: t(computersMessages.tokenExpiredLabel),
        tone: "warning",
      };
    case "browser_unavailable":
      return {
        short: t(computersMessages.chromeUnavailable),
        label: t(computersMessages.chromeUnavailableLabel),
        tone: "warning",
      };
    case "extension_unavailable":
      return {
        short: t(computersMessages.extensionUnavailable),
        label: t(computersMessages.extensionNotFound),
        tone: "warning",
      };
    case "not_connected":
      return {
        short: t(computersMessages.notConnected),
        label: t(computersMessages.notConnectedLabel),
        tone: "warning",
      };
    case "isolated":
      return {
        short: t(computersMessages.notConnected),
        label: t(computersMessages.isolatedLabel),
        tone: "neutral",
      };
    case "unsupported":
      return {
        short: t(computersMessages.notSupported),
        label: t(computersMessages.unsupportedLabel),
        tone: "neutral",
      };
    default:
      // A newer Computer may report a state this Web build does not know.
      return {
        short: t(computersMessages.browserStatus),
        label: t(computersMessages.browserStatusUnknown),
        tone: "neutral",
      };
  }
}

export function browserConnectionErrorMessage(
  error: unknown,
  t: Translate,
): string {
  if (!(error instanceof TeamHubError))
    return t(computersMessages.browserConnectUnavailable);
  switch (error.code) {
    case "LOCAL_COMPUTER_OFFLINE":
      return t(computersMessages.browserComputerOffline);
    case "LOCAL_COMPUTER_NOT_FOUND":
      return t(computersMessages.browserComputerNotFound);
    case "BROWSER_CONNECTION_UNSUPPORTED":
      return t(
        error.status === 409
          ? computersMessages.browserOutdated
          : computersMessages.unsupportedLabel,
      );
    case "BROWSER_CONNECTION_TIMEOUT":
      return t(computersMessages.browserTimeout);
    case "BROWSER_EXTENSION_UNAVAILABLE":
      return t(computersMessages.extensionNotFound);
    case "BROWSER_UNAVAILABLE":
      return t(computersMessages.chromeNotInstalled);
    case "BROWSER_BUSY":
      return t(computersMessages.browserBusy);
    case "BROWSER_CONNECTION_INVALID":
      return t(computersMessages.browserConnectionDamaged);
    case "BROWSER_TOKEN_REJECTED":
      return t(computersMessages.browserConnectionRejected);
    case "BROWSER_PAIRING_EXPIRED":
      return t(computersMessages.browserPairingExpired);
    case "BROWSER_PAIRING_UNSUPPORTED":
      return t(computersMessages.browserOutdated);
    case "BROWSER_DISCONNECTED":
      return t(computersMessages.browserDisconnected);
    case "BROWSER_PROFILE_MISMATCH":
      return t(computersMessages.browserProfileMismatch);
    case "BROWSER_CONNECTION_FAILED":
      return t(computersMessages.browserConnectFailed);
    default:
      return t(computersMessages.browserConnectUnavailable);
  }
}
