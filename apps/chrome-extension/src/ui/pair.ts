import type { PendingPairingSummary } from "../native-bridge.js";

interface InspectPairingReply {
  readonly ok: boolean;
  readonly found?: boolean;
  readonly pairing?: PendingPairingSummary;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly error?: string;
}

interface ApprovePairingReply {
  readonly ok: boolean;
  readonly approved?: boolean;
  readonly verifying?: boolean;
  readonly grantId?: string;
  readonly computerName?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly error?: string;
}

interface PairingStatusReply {
  readonly ok: boolean;
  readonly state?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

const VERIFY_POLL_INTERVAL_MS = 500;
const VERIFY_WAIT_TIMEOUT_MS = 50_000;

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Missing element #${id}`);
  }
  return element as T;
}

async function waitForVerification(
  requestId: string,
  grantId: string | undefined,
): Promise<{
  readonly state: string;
  readonly errorMessage?: string;
}> {
  const deadline = Date.now() + VERIFY_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) =>
      setTimeout(resolve, VERIFY_POLL_INTERVAL_MS),
    );
    let status: PairingStatusReply;
    try {
      status = (await chrome.runtime.sendMessage({
        type: "getPairingStatus",
        requestId,
        grantId,
      })) as PairingStatusReply;
    } catch {
      return {
        state: "disconnected",
        errorMessage:
          "Lost connection to Linger Computer while verifying. Open Manage connections to verify or revoke access.",
      };
    }
    if (!status.ok) {
      return {
        state: "disconnected",
        errorMessage:
          "Lost connection to Linger Computer while verifying. Open Manage connections to verify or revoke access.",
      };
    }
    if (status.state !== "verifying" && status.state !== "pending") {
      return {
        state: status.state ?? "unknown",
        errorMessage: status.errorMessage,
      };
    }
  }
  return {
    state: "timeout",
    errorMessage:
      "Verification timed out before Linger Computer replied. Open Manage connections to verify or revoke access.",
  };
}

async function initPairingPage(): Promise<void> {
  const titleEl = byId<HTMLHeadingElement>("title");
  const subtitleEl = byId<HTMLParagraphElement>("subtitle");
  const codeBoxEl = byId<HTMLDivElement>("code-box");
  const noticeEl = byId<HTMLDivElement>("notice");
  const actionsEl = byId<HTMLDivElement>("actions");
  const allowBtn = byId<HTMLButtonElement>("allow-btn");
  const cancelBtn = byId<HTMLButtonElement>("cancel-btn");

  const params = new URLSearchParams(window.location.search);
  const requestId = params.get("request") ?? "";
  if (!requestId) {
    showError(
      titleEl,
      subtitleEl,
      noticeEl,
      "Invalid pairing link",
      "Open Linger and click Connect Chrome to start a new pairing request.",
    );
    return;
  }

  let inspect: InspectPairingReply;
  try {
    inspect = (await chrome.runtime.sendMessage({
      type: "inspectPairing",
      requestId,
    })) as InspectPairingReply;
  } catch (error) {
    showError(
      titleEl,
      subtitleEl,
      noticeEl,
      "Could not reach Linger Computer",
      error instanceof Error ? error.message : String(error),
    );
    return;
  }

  if (!inspect.ok) {
    showError(
      titleEl,
      subtitleEl,
      noticeEl,
      "Linger Computer is not running",
      "Start Linger on this computer, then click Connect Chrome again.",
    );
    return;
  }

  if (!inspect.found || !inspect.pairing) {
    showError(
      titleEl,
      subtitleEl,
      noticeEl,
      "Pairing request expired",
      inspect.errorMessage ??
        "This pairing request has expired or was cancelled. Return to Linger and start again.",
    );
    return;
  }

  const pairing = inspect.pairing;
  titleEl.textContent = `Connect Chrome to ${pairing.computer_name}?`;
  subtitleEl.textContent =
    "Verify that this code matches the code shown in Linger before allowing access.";
  codeBoxEl.textContent = pairing.code;
  codeBoxEl.classList.remove("hidden");
  actionsEl.classList.remove("hidden");

  cancelBtn.addEventListener("click", () => {
    void (async () => {
      cancelBtn.disabled = true;
      allowBtn.disabled = true;
      await chrome.runtime
        .sendMessage({ type: "cancelPairing", requestId })
        .catch(() => {});
      window.close();
    })();
  });

  allowBtn.addEventListener("click", () => {
    void (async () => {
      allowBtn.disabled = true;
      cancelBtn.disabled = true;
      allowBtn.textContent = "Verifying…";
      try {
        const reply = (await chrome.runtime.sendMessage({
          type: "approvePairing",
          requestId,
        })) as ApprovePairingReply;
        if (!reply.ok || !reply.approved) {
          actionsEl.classList.add("hidden");
          codeBoxEl.classList.add("hidden");
          showError(
            titleEl,
            subtitleEl,
            noticeEl,
            "Pairing could not be completed",
            reply.errorMessage ??
              reply.error ??
              "This pairing request expired. Return to Linger to try again.",
          );
          return;
        }
        actionsEl.classList.add("hidden");
        titleEl.textContent = "Verifying Chrome connection…";
        subtitleEl.textContent = `Testing connection with ${reply.computerName ?? pairing.computer_name}…`;
        noticeEl.className = "banner info";
        noticeEl.textContent =
          "Please keep this browser window open for a moment.";

        const verification = await waitForVerification(
          requestId,
          reply.grantId,
        );
        if (
          verification.state === "disconnected" ||
          verification.state === "timeout"
        ) {
          codeBoxEl.classList.add("hidden");
          showUnconfirmed(
            titleEl,
            subtitleEl,
            noticeEl,
            actionsEl,
            "Could not confirm connection",
            verification.errorMessage ??
              "Linger Computer may still have saved this authorization. Open Manage connections to verify or revoke access.",
          );
          return;
        }
        if (verification.state !== "completed") {
          codeBoxEl.classList.add("hidden");
          showError(
            titleEl,
            subtitleEl,
            noticeEl,
            "Verification failed",
            verification.errorMessage ??
              "Could not verify the Chrome connection. Return to Linger and try again.",
          );
          return;
        }

        titleEl.textContent = "Chrome connected";
        subtitleEl.textContent = `Authorized for ${reply.computerName ?? pairing.computer_name}. You can return to Linger and close this tab.`;
        noticeEl.className = "banner ok";
        noticeEl.textContent =
          "Linger Agents will work in isolated background tabs inside the purple Linger tab group. You can manage or revoke access from the Linger extension icon at any time.";
      } catch (error) {
        allowBtn.disabled = false;
        cancelBtn.disabled = false;
        allowBtn.textContent = "Allow";
        noticeEl.className = "banner danger";
        noticeEl.textContent =
          error instanceof Error ? error.message : String(error);
      }
    })();
  });
}

function showUnconfirmed(
  titleEl: HTMLElement,
  subtitleEl: HTMLElement,
  noticeEl: HTMLElement,
  actionsEl: HTMLElement,
  title: string,
  message: string,
): void {
  titleEl.textContent = title;
  subtitleEl.textContent = "Authorization may still be saved in this browser.";
  noticeEl.className = "banner warn";
  noticeEl.textContent = message;
  noticeEl.classList.remove("hidden");
  actionsEl.replaceChildren();
  const manageBtn = document.createElement("button");
  manageBtn.type = "button";
  manageBtn.className = "primary grow";
  manageBtn.textContent = "Open Manage connections";
  manageBtn.addEventListener("click", () => {
    window.location.href = chrome.runtime.getURL("manage.html");
  });
  actionsEl.append(manageBtn);
  actionsEl.classList.remove("hidden");
}

function showError(
  titleEl: HTMLElement,
  subtitleEl: HTMLElement,
  noticeEl: HTMLElement,
  title: string,
  message: string,
): void {
  titleEl.textContent = title;
  subtitleEl.textContent = "No authorization was saved.";
  noticeEl.className = "banner danger";
  noticeEl.textContent = message;
  noticeEl.classList.remove("hidden");
}

void initPairingPage();
