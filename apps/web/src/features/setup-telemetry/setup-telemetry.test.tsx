import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ModalDialog } from "@/components/ui/modal-dialog";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  SetupTelemetryEntry,
  hasSetupTelemetryBridge,
} from "./setup-telemetry-entry";
import { SetupTelemetryModal } from "./setup-telemetry-modal";
import {
  SetupTelemetryRuntime,
  type DesktopSetupTelemetryApi,
} from "./setup-telemetry-runtime";

const desktopWindow = window as {
  lingerDesktop?: { setupTelemetry?: DesktopSetupTelemetryApi };
};

function installDesktopTelemetry(api?: DesktopSetupTelemetryApi) {
  desktopWindow.lingerDesktop = api ? { setupTelemetry: api } : undefined;
}

// jsdom does not implement showModal()/close() focus movement; mimic Chromium
// so native top-layer <dialog> semantics and focus restoration are exercised.
let restoreDialogPrototype: (() => void) | undefined;

beforeEach(() => {
  const originalShowModal = HTMLDialogElement.prototype.showModal;
  const originalClose = HTMLDialogElement.prototype.close;
  HTMLDialogElement.prototype.showModal = function showModal(
    this: HTMLDialogElement,
  ) {
    this.open = true;
    this.querySelector<HTMLElement>("button:not(:disabled), input")?.focus();
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.open = false;
  };
  restoreDialogPrototype = () => {
    HTMLDialogElement.prototype.showModal = originalShowModal;
    HTMLDialogElement.prototype.close = originalClose;
  };
});

afterEach(() => {
  restoreDialogPrototype?.();
  restoreDialogPrototype = undefined;
});

describe("SetupTelemetryEntry", () => {
  afterEach(() => {
    delete desktopWindow.lingerDesktop;
  });

  it("returns null in ordinary browsers without desktop telemetry IPC", () => {
    delete desktopWindow.lingerDesktop;
    expect(hasSetupTelemetryBridge()).toBe(false);
    const { container } = render(<SetupTelemetryEntry />);
    expect(container.firstChild).toBeNull();
  });
});

describe("SetupTelemetryModal", () => {
  beforeEach(() => {
    resetLanguageForTest();
  });

  afterEach(() => {
    resetLanguageForTest();
  });

  it("renders exact locked English copy inside a native top-layer ModalDialog", () => {
    const onDismiss = vi.fn();
    const onShare = vi.fn();
    render(<SetupTelemetryModal onDismiss={onDismiss} onShare={onShare} />);

    const dialog = screen.getByRole("dialog");
    expect(dialog.tagName).toBe("DIALOG");
    expect(dialog).toHaveAttribute("open");
    expect(dialog).toHaveClass("app-dialog", "linger-telemetry-dialog");
    expect(dialog).toHaveAccessibleName(
      "Help make Linger faster on your device",
    );
    expect(
      screen.getByText(
        "We want Linger to run smoothly on every machine. If you're okay with it, we'll anonymously send your OS, RAM, and app version—just this once, and we won't ask again.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Never sent:")).toBeInTheDocument();
    expect(
      screen.getByText(
        /chats, audio, transcripts, files, or any personal info\./,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "No thanks" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Share once" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
  });

  it("renders exact locked Simplified Chinese copy", async () => {
    await setLanguage("zh-CN");
    render(<SetupTelemetryModal onDismiss={vi.fn()} onShare={vi.fn()} />);

    expect(
      screen.getByRole("heading", { name: zhCN.setupTelemetry.title }),
    ).toBeInTheDocument();
    expect(screen.getByText(zhCN.setupTelemetry.body)).toBeInTheDocument();
    const privacyMatch = zhCN.setupTelemetry.privacyNote.match(
      /^<strong>(.+?)<\/strong>(.+)$/,
    );
    expect(privacyMatch).not.toBeNull();
    expect(screen.getByText(privacyMatch![1]!)).toBeInTheDocument();
    expect(screen.getByText(privacyMatch![2]!)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: zhCN.setupTelemetry.dismiss }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: zhCN.setupTelemetry.share }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: zhCN.common.close }),
    ).toBeInTheDocument();
  });

  it("dismisses on dialog cancel and backdrop click without hijacking stacked top-layer dialogs", () => {
    const opener = document.createElement("button");
    opener.textContent = "Opener";
    document.body.appendChild(opener);
    opener.focus();

    const onDismiss = vi.fn();
    const onUpperClose = vi.fn();
    const { unmount } = render(
      <>
        <SetupTelemetryModal onDismiss={onDismiss} onShare={vi.fn()} />
        <ModalDialog ariaLabel="Global search" onClose={onUpperClose}>
          <input aria-label="Search" />
        </ModalDialog>
      </>,
    );

    const telemetryDialog = screen.getByRole("dialog", {
      name: "Help make Linger faster on your device",
    });
    const upperDialog = screen.getByRole("dialog", { name: "Global search" });
    const searchInput = screen.getByLabelText("Search");

    // Global capture keydown Escape/Tab must not intercept or dismiss telemetry
    // while another top-layer dialog is active above it.
    searchInput.focus();
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.keyDown(window, { key: "Tab" });
    expect(onDismiss).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(searchInput);

    // Canceling the upper native dialog closes only the upper dialog.
    fireEvent(
      upperDialog,
      new Event("cancel", { bubbles: false, cancelable: true }),
    );
    expect(onUpperClose).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();

    // Clicking inside the dialog content never triggers backdrop dismiss.
    fireEvent.click(screen.getByTestId("setup-telemetry-dialog"));
    expect(onDismiss).not.toHaveBeenCalled();

    // Native cancel on the telemetry dialog and clicking the <dialog> backdrop dismiss it.
    fireEvent(
      telemetryDialog,
      new Event("cancel", { bubbles: false, cancelable: true }),
    );
    expect(onDismiss).toHaveBeenCalledTimes(1);

    fireEvent.click(telemetryDialog);
    expect(onDismiss).toHaveBeenCalledTimes(2);

    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});

describe("SetupTelemetryRuntime", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetLanguageForTest();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete desktopWindow.lingerDesktop;
    resetLanguageForTest();
  });

  it("stays hidden when main process reports ineligible (e.g. first install or already prompted)", async () => {
    const api: DesktopSetupTelemetryApi = {
      getState: vi.fn(async () => ({ eligible: false })),
      respond: vi.fn(async () => {}),
    };
    installDesktopTelemetry(api);

    render(<SetupTelemetryRuntime />);
    await act(async () => {
      await Promise.resolve();
      vi.advanceTimersByTime(5_000);
    });

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(api.respond).not.toHaveBeenCalled();
  });

  it("defers showing while another ModalDialog or update toast is visible and appears 800ms after overlays clear", async () => {
    const api: DesktopSetupTelemetryApi = {
      getState: vi.fn(async () => ({ eligible: true })),
      respond: vi.fn(async () => {}),
    };
    installDesktopTelemetry(api);

    function Harness({
      showOtherDialog,
      showToast,
    }: {
      showOtherDialog: boolean;
      showToast: boolean;
    }) {
      return (
        <>
          {showOtherDialog ? (
            <ModalDialog ariaLabel="Software Update" onClose={vi.fn()}>
              <p>Update details</p>
            </ModalDialog>
          ) : null}
          {showToast ? <div className="linger-upd-toast">Updated</div> : null}
          <SetupTelemetryRuntime />
        </>
      );
    }

    const { rerender } = render(
      <Harness showOtherDialog={true} showToast={true} />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(
      screen.queryByTestId("setup-telemetry-dialog"),
    ).not.toBeInTheDocument();

    // Closing the other modal while the 8s update capsule remains still defers.
    await act(async () => {
      rerender(<Harness showOtherDialog={false} showToast={true} />);
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(
      screen.queryByTestId("setup-telemetry-dialog"),
    ).not.toBeInTheDocument();

    // Clearing the remaining overlay starts the 800ms settle window.
    await act(async () => {
      rerender(<Harness showOtherDialog={false} showToast={false} />);
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(700);
    });
    expect(
      screen.queryByTestId("setup-telemetry-dialog"),
    ).not.toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(screen.getByTestId("setup-telemetry-dialog")).toBeInTheDocument();
    expect(
      screen.getByRole("dialog", {
        name: "Help make Linger faster on your device",
      }),
    ).toBeInTheDocument();
  });

  it("calls respond('share') once, shows 2.5s porcelain confirmation toast, and unmounts cleanly", async () => {
    const api: DesktopSetupTelemetryApi = {
      getState: vi.fn(async () => ({ eligible: true })),
      respond: vi.fn(async () => {}),
    };
    installDesktopTelemetry(api);

    render(<SetupTelemetryRuntime />);
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(900);
    });

    const shareButton = screen.getByRole("button", { name: "Share once" });
    await act(async () => {
      fireEvent.click(shareButton);
      // Duplicate click during 100ms fade-out must not double-send.
      fireEvent.click(shareButton);
    });

    expect(api.respond).toHaveBeenCalledTimes(1);
    expect(api.respond).toHaveBeenCalledWith("share");
    expect(screen.getByTestId("setup-telemetry-toast")).toHaveTextContent(
      "Thanks — anonymous setup shared",
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(2_500);
    });
    expect(
      screen.queryByTestId("setup-telemetry-toast"),
    ).not.toBeInTheDocument();
  });

  it("calls respond('dismiss') once with no toast on No thanks / Close / Escape", async () => {
    const api: DesktopSetupTelemetryApi = {
      getState: vi.fn(async () => ({ eligible: true })),
      respond: vi.fn(async () => {}),
    };
    installDesktopTelemetry(api);

    render(<SetupTelemetryRuntime />);
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(900);
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "No thanks" }));
    });
    await act(async () => {
      vi.advanceTimersByTime(150);
    });

    expect(api.respond).toHaveBeenCalledTimes(1);
    expect(api.respond).toHaveBeenCalledWith("dismiss");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("setup-telemetry-toast"),
    ).not.toBeInTheDocument();
  });
});
