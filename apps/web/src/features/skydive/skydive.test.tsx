import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SettingsLayout } from "@/features/settings/settings-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import {
  hasSkydiveBridge,
  type SkydiveAnchor,
  type SkydiveDesktopApi,
  type SkydiveDryRunResult,
  type SkydivePermissionsStatus,
  type SkydiveSettingsSection,
  type SkydiveStatus,
} from "./skydive-bridge";
import { SkydiveLauncherEntry } from "./skydive-launcher-entry";
import { SkydiveSettingsPage } from "./skydive-settings-page";

const desktopWindow = window as { lingerDesktop?: Record<string, unknown> };

function installMockSkydive(overrides?: {
  status?: Partial<SkydiveStatus>;
  permissions?: Partial<SkydivePermissionsStatus>;
  sections?: SkydiveSettingsSection[];
  omitSetSecret?: boolean;
}) {
  let listener: ((status: SkydiveStatus) => void) | undefined;
  let currentStatus: SkydiveStatus = {
    available: true,
    enabled: true,
    state: "closed",
    mode: "dry-run",
    settingsReady: true,
    companionConnected: true,
    ...overrides?.status,
  };
  let currentPermissions: SkydivePermissionsStatus = {
    screen_recording: "not_determined",
    accessibility: "denied",
    microphone: "granted",
    relaunch_required: true,
    ...overrides?.permissions,
  };
  let currentSections: SkydiveSettingsSection[] = overrides?.sections ?? [
    {
      title: "Execution",
      controls: [
        {
          id: "mode",
          label: "Operating mode",
          kind: "choice",
          value: "dry-run",
          enabled: true,
          choices: [
            { value: "dry-run", label: "Dry-run" },
            { value: "background", label: "Background" },
            { value: "drive", label: "Drive" },
            { value: "guide", label: "Guide" },
          ],
        },
        {
          id: "provider",
          label: "Model provider",
          kind: "choice",
          value: "openai",
          enabled: true,
          choices: [
            { value: "fake", label: "Fake" },
            { value: "local", label: "Local" },
            { value: "openai", label: "OpenAI" },
            { value: "anthropic", label: "Anthropic" },
            { value: "gemini", label: "Gemini" },
            { value: "openai-compatible", label: "BYOK" },
          ],
        },
        {
          id: "opensWithVoice",
          label: "Open with voice",
          kind: "toggle",
          value: "true",
          enabled: true,
          hint: "Start listening when launcher opens.",
        },
        {
          id: "displayFrameRate",
          label: "Frame rate",
          kind: "slider",
          value: "4",
          enabled: true,
          minimum: 1,
          maximum: 15,
          step: 1,
        },
        {
          id: "launcherShortcut",
          label: "Launcher shortcut",
          kind: "shortcut",
          value: "Ctrl+Space",
          enabled: true,
        },
        {
          id: "systemPrompt",
          label: "Custom instructions",
          kind: "text",
          value: "Be concise",
          enabled: true,
        },
        {
          id: "runDryRunCheck",
          label: "Run dry-run check",
          kind: "action",
          value: "ready",
          enabled: true,
        },
        {
          id: "companionBuild",
          label: "Companion build",
          kind: "info",
          value: "1.0.0-local",
          enabled: true,
        },
      ],
    },
  ];

  const getStatus = vi.fn(async () => currentStatus);
  const unsubscribe = vi.fn();
  const onStatus = vi.fn((cb: (status: SkydiveStatus) => void) => {
    listener = cb;
    return () => {
      unsubscribe();
      if (listener === cb) listener = undefined;
    };
  });
  const open = vi.fn(async (anchor?: SkydiveAnchor) => {
    void anchor;
    currentStatus = { ...currentStatus, state: "visible" };
    listener?.(currentStatus);
  });
  const hide = vi.fn(async () => {
    currentStatus = { ...currentStatus, state: "closed" };
    listener?.(currentStatus);
  });
  const stop = vi.fn(async () => {
    currentStatus = { ...currentStatus, state: "visible" };
    listener?.(currentStatus);
  });
  const getSettings = vi.fn(async () => currentSections);
  const updateSetting = vi.fn(async (id: string, value: string) => {
    currentSections = currentSections.map((section) => ({
      ...section,
      controls: section.controls.map((control) =>
        control.id === id ? { ...control, value } : control,
      ),
    }));
    return currentSections;
  });
  const setSecret = vi.fn(async () => undefined);
  const getPermissions = vi.fn(async () => currentPermissions);
  const requestPermission = vi.fn(
    async (
      permission: "screen_recording" | "accessibility" | "microphone",
      action: "prompt" | "open_settings" | "relaunch",
    ) => {
      if (action === "prompt") {
        currentPermissions = {
          ...currentPermissions,
          [permission]: "granted",
        };
      } else if (action === "relaunch") {
        currentPermissions = {
          ...currentPermissions,
          relaunch_required: false,
        };
      }
      return currentPermissions;
    },
  );
  const runDryRunCheck = vi.fn(
    async (prompt?: string): Promise<SkydiveDryRunResult> => {
      void prompt;
      return {
        ok: true,
        commands: ['say "Ready"', "circle 420 280 24"],
      };
    },
  );

  const api: SkydiveDesktopApi = {
    getStatus,
    onStatus,
    open,
    hide,
    stop,
    getSettings,
    updateSetting,
    ...(overrides?.omitSetSecret ? {} : { setSecret }),
    getPermissions,
    requestPermission,
    runDryRunCheck,
  };

  desktopWindow.lingerDesktop = {
    version: "0.1.0",
    platform: "darwin",
    skydive: api,
  };

  return {
    api,
    getStatus,
    onStatus,
    unsubscribe,
    open,
    hide,
    stop,
    getSettings,
    updateSetting,
    setSecret,
    getPermissions,
    requestPermission,
    runDryRunCheck,
    pushStatus: (next: Partial<SkydiveStatus>) => {
      currentStatus = { ...currentStatus, ...next };
      act(() => listener?.(currentStatus));
    },
  };
}

afterEach(async () => {
  delete desktopWindow.lingerDesktop;
  await setLanguage("en");
  vi.restoreAllMocks();
});

describe("SkydiveLauncherEntry", () => {
  it("renders nothing in browsers when window.lingerDesktop.skydive is absent", () => {
    expect(hasSkydiveBridge()).toBe(false);
    const { container } = render(
      <MemoryRouter>
        <SkydiveLauncherEntry tenantId="tenant-a" />
      </MemoryRouter>,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("cycles Open Skydive -> Hide Skydive -> Stop Skydive with anchor bounds and links to settings", async () => {
    const mock = installMockSkydive();
    expect(hasSkydiveBridge()).toBe(true);

    render(
      <MemoryRouter>
        <SkydiveLauncherEntry tenantId="tenant-a" />
      </MemoryRouter>,
    );

    const button = await screen.findByRole("button", { name: "Open Skydive" });
    expect(button).toHaveAttribute("data-skydive-launcher", "");
    expect(button).toHaveAttribute("data-state", "closed");

    vi.spyOn(button, "getBoundingClientRect").mockReturnValue({
      x: 16,
      y: 620,
      left: 16,
      top: 620,
      width: 28,
      height: 28,
      right: 44,
      bottom: 648,
      toJSON: () => ({}),
    });

    fireEvent.click(button);
    await waitFor(() =>
      expect(mock.open).toHaveBeenCalledWith({
        x: 30,
        y: 634,
        diameter: 28,
      }),
    );

    expect(
      await screen.findByRole("button", { name: "Hide Skydive" }),
    ).toHaveAttribute("data-state", "visible");

    fireEvent.click(screen.getByRole("button", { name: "Hide Skydive" }));
    await waitFor(() => expect(mock.hide).toHaveBeenCalledOnce());

    expect(
      await screen.findByRole("button", { name: "Open Skydive" }),
    ).toHaveAttribute("data-state", "closed");

    mock.pushStatus({ state: "working" });
    const stopButton = screen.getByRole("button", { name: "Stop Skydive" });
    expect(stopButton).toHaveAttribute("data-state", "working");

    fireEvent.click(stopButton);
    await waitFor(() => expect(mock.stop).toHaveBeenCalledOnce());

    const settingsLink = screen.getByRole("link", {
      name: "Skydive settings",
    });
    expect(settingsLink).toHaveAttribute(
      "href",
      "/t/tenant-a/settings/skydive",
    );
  });

  it("omits diameter when launcher bounds are 0x0 and surfaces launcher action errors", async () => {
    const mock = installMockSkydive();
    mock.open.mockRejectedValueOnce(new Error("Companion failed to launch"));

    const { unmount } = render(
      <MemoryRouter>
        <SkydiveLauncherEntry tenantId="tenant-a" />
      </MemoryRouter>,
    );

    const button = await screen.findByRole("button", { name: "Open Skydive" });
    fireEvent.click(button);

    await waitFor(() => expect(mock.open).toHaveBeenCalledWith({ x: 0, y: 0 }));
    const sentAnchor = mock.open.mock.calls[0]?.[0];
    expect(sentAnchor).toBeDefined();
    expect("diameter" in sentAnchor!).toBe(false);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Companion failed to launch",
    );
    expect(button).toHaveAttribute("data-error", "true");

    // Retrying clears the error once open succeeds.
    fireEvent.click(button);
    await waitFor(() => expect(mock.open).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Hide Skydive" }),
    ).not.toHaveAttribute("data-error");

    unmount();
    expect(mock.unsubscribe).toHaveBeenCalledOnce();
  });
});

describe("SettingsLayout Skydive navigation", () => {
  it("shows Skydive settings nav link when Skydive bridge exists", async () => {
    installMockSkydive();
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        {
          path: "/t/:tenantId/settings",
          element: <SettingsLayout />,
          children: [
            { path: "general", element: <p>General</p> },
            { path: "skydive", element: <SkydiveSettingsPage /> },
          ],
        },
      ],
      { initialEntries: ["/t/tenant-northstar/settings/general"] },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    const skydiveLink = within(nav).getByRole("link", { name: "Skydive" });
    expect(skydiveLink).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/skydive",
    );

    fireEvent.click(skydiveLink);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Skydive" }),
    ).toBeVisible();
  });
});

describe("SkydiveSettingsPage", () => {
  it("renders a desktop-only notice when opened in a browser", () => {
    render(<SkydiveSettingsPage />);
    expect(
      screen.getByText("Skydive is only available in the Linger Desktop app."),
    ).toBeVisible();
  });

  it("renders compact header, contextual permissions, 3-row essentials, collapsed Advanced disclosure, and focus refresh", async () => {
    const mock = installMockSkydive();
    const { unmount } = render(<SkydiveSettingsPage />);

    expect(
      await screen.findByRole("heading", { level: 1, name: "Skydive" }),
    ).toBeVisible();

    // Compact header shows inline connection dot and enable toggle (no redundant Status card)
    expect(screen.getByText("Connected")).toBeVisible();
    expect(screen.queryByRole("region", { name: "Status" })).toBeNull();
    const enableSwitch = screen.getByRole("switch", { name: "Enable Skydive" });
    expect(enableSwitch).toBeChecked();
    fireEvent.click(enableSwitch);
    await waitFor(() =>
      expect(mock.updateSetting).toHaveBeenCalledWith("enabled", "false"),
    );

    // Permissions section (incomplete state: Grant on not_determined and denied screen/ax, Open Settings on denied)
    const permSection = screen.getByRole("region", {
      name: "Permissions",
    });
    expect(within(permSection).getByText("Screen Recording")).toBeVisible();
    expect(within(permSection).getByText("Accessibility")).toBeVisible();
    expect(within(permSection).getByText("Microphone")).toBeVisible();
    expect(
      within(permSection).getAllByRole("button", { name: "Open Settings" }),
    ).toHaveLength(1);

    const screenRow = permSection.querySelector(
      '[data-skydive-permission="screen_recording"]',
    ) as HTMLElement;
    const axRow = permSection.querySelector(
      '[data-skydive-permission="accessibility"]',
    ) as HTMLElement;

    fireEvent.click(within(screenRow).getByRole("button", { name: "Grant" }));
    await waitFor(() =>
      expect(mock.requestPermission).toHaveBeenCalledWith(
        "screen_recording",
        "prompt",
      ),
    );

    fireEvent.click(
      within(axRow).getByRole("button", { name: "Open Settings" }),
    );
    await waitFor(() =>
      expect(mock.requestPermission).toHaveBeenCalledWith(
        "accessibility",
        "open_settings",
      ),
    );

    fireEvent.click(within(axRow).getByRole("button", { name: "Grant" }));
    await waitFor(() =>
      expect(mock.requestPermission).toHaveBeenCalledWith(
        "accessibility",
        "prompt",
      ),
    );

    fireEvent.click(
      within(permSection).getByRole("button", { name: "Relaunch" }),
    );
    await waitFor(() =>
      expect(mock.requestPermission).toHaveBeenCalledWith(
        "screen_recording",
        "relaunch",
      ),
    );

    // Essentials card: Codex-style 3 rows (Shortcut, Open with voice, Model); Mode is hidden in Advanced
    expect(screen.queryByRole("tab", { name: "Background" })).toBeNull();

    const shortcutInput = screen.getByRole("textbox", {
      name: "Launcher shortcut",
    });
    fireEvent.change(shortcutInput, { target: { value: "Ctrl+Shift+S" } });
    fireEvent.blur(shortcutInput);
    await waitFor(() =>
      expect(mock.updateSetting).toHaveBeenCalledWith(
        "launcherShortcut",
        "Ctrl+Shift+S",
      ),
    );

    fireEvent.click(screen.getByRole("switch", { name: "Open with voice" }));
    await waitFor(() =>
      expect(mock.updateSetting).toHaveBeenCalledWith(
        "opensWithVoice",
        "false",
      ),
    );

    fireEvent.click(screen.getByRole("combobox", { name: "Model provider" }));
    fireEvent.click(await screen.findByRole("option", { name: "Anthropic" }));
    await waitFor(() =>
      expect(mock.updateSetting).toHaveBeenCalledWith("provider", "anthropic"),
    );

    // Advanced controls (including Operating Mode, Frame rate, API key, Dry-Run check) are collapsed by default
    const advancedToggle = screen.getByRole("button", { name: "Advanced" });
    expect(advancedToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("slider", { name: "Frame rate" })).toBeNull();
    expect(screen.queryByLabelText("API key")).toBeNull();

    // Expanding Advanced reveals Operating Mode, technical controls, API key, and Dry-Run check
    fireEvent.click(advancedToggle);
    expect(advancedToggle).toHaveAttribute("aria-expanded", "true");

    expect(
      screen.getByText(
        "Previews actions and safety checks without sending input.",
      ),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "Background" }));
    await waitFor(() =>
      expect(mock.updateSetting).toHaveBeenCalledWith("mode", "background"),
    );
    expect(
      screen.getByText(
        "Acts inside the target app without moving your cursor.",
      ),
    ).toBeVisible();

    fireEvent.change(screen.getByRole("slider", { name: "Frame rate" }), {
      target: { value: "8" },
    });
    await waitFor(() =>
      expect(mock.updateSetting).toHaveBeenCalledWith("displayFrameRate", "8"),
    );

    const textInput = screen.getByRole("textbox", {
      name: "Custom instructions",
    });
    fireEvent.change(textInput, { target: { value: "Verify first" } });
    fireEvent.keyDown(textInput, { key: "Enter" });
    await waitFor(() =>
      expect(mock.updateSetting).toHaveBeenCalledWith(
        "systemPrompt",
        "Verify first",
      ),
    );

    // Action button shows control.label ("Run dry-run check"), not control.value ("ready")
    const actionBtn = screen.getByRole("button", { name: "Run dry-run check" });
    fireEvent.click(actionBtn);
    await waitFor(() =>
      expect(mock.updateSetting).toHaveBeenCalledWith(
        "runDryRunCheck",
        "ready",
      ),
    );

    expect(screen.getByText("1.0.0-local")).toBeVisible();

    // Encrypted API key save (never displays stored key back)
    const keyInput = screen.getByLabelText("API key");
    expect(keyInput).toHaveValue("");
    fireEvent.change(keyInput, { target: { value: "sk-test-secret-123" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Key" }));
    await waitFor(() =>
      expect(mock.setSecret).toHaveBeenCalledWith(
        "openai",
        "sk-test-secret-123",
      ),
    );
    await waitFor(() => expect(keyInput).toHaveValue(""));
    expect(
      screen.getByText("API key for openai encrypted and saved."),
    ).toBeVisible();

    // Dry-run check
    fireEvent.change(screen.getByPlaceholderText("Optional dry-run prompt"), {
      target: { value: "Highlight dock" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Run Dry-Run Check" }));
    await waitFor(() =>
      expect(mock.runDryRunCheck).toHaveBeenCalledWith("Highlight dock"),
    );
    expect(
      await screen.findByText("Dry-run check passed (2 commands)."),
    ).toBeVisible();
    expect(screen.getByText('say "Ready"')).toBeVisible();
    expect(screen.getByText("circle 420 280 24")).toBeVisible();

    // Window focus auto-refreshes permissions (e.g. after returning from macOS System Settings)
    const beforeFocusCalls = mock.getPermissions.mock.calls.length;
    fireEvent(window, new Event("focus"));
    await waitFor(() =>
      expect(mock.getPermissions.mock.calls.length).toBeGreaterThan(
        beforeFocusCalls,
      ),
    );

    // Switching language must not re-fetch settings or resubscribe onStatus
    expect(mock.onStatus).toHaveBeenCalledTimes(1);
    expect(mock.getSettings).toHaveBeenCalledTimes(1);
    await setLanguage("zh-CN");
    expect(mock.onStatus).toHaveBeenCalledTimes(1);
    expect(mock.getSettings).toHaveBeenCalledTimes(1);
    expect(mock.unsubscribe).not.toHaveBeenCalled();

    unmount();
    expect(mock.unsubscribe).toHaveBeenCalledOnce();
  });

  it("collapses permissions into a single compact row when all 3 are granted", async () => {
    const mock = installMockSkydive({
      permissions: {
        screen_recording: "granted",
        accessibility: "granted",
        microphone: "granted",
        relaunch_required: false,
      },
    });
    render(<SkydiveSettingsPage />);

    const permRegion = await screen.findByRole("region", {
      name: "Permissions",
    });
    expect(within(permRegion).getByText(/All granted/)).toBeVisible();
    expect(within(permRegion).queryByText("Screen Recording")).toBeNull();
    expect(
      within(permRegion).queryByRole("button", { name: "Grant" }),
    ).toBeNull();

    fireEvent.click(
      within(permRegion).getByRole("button", { name: "Refresh" }),
    );
    await waitFor(() => expect(mock.getPermissions).toHaveBeenCalledTimes(2));
  });

  it("handles initial load failure + retry, action errors, secret save errors, and dry-run failures", async () => {
    const mock = installMockSkydive();
    mock.getSettings.mockRejectedValueOnce(new Error("IPC offline"));

    render(<SkydiveSettingsPage />);

    expect(
      await screen.findByText(
        "Failed to load Skydive settings. Check that the desktop companion is available and try again.",
      ),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Skydive" }),
    ).toBeVisible();

    // Expand Advanced to test setting error, secret error, and dry-run failures
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));

    // Setting update rejection surfaces actionFailed
    mock.updateSetting.mockRejectedValueOnce(new Error("Write failed"));
    fireEvent.click(screen.getByRole("switch", { name: "Open with voice" }));
    expect(
      await screen.findByText("Failed to apply Skydive change. Try again."),
    ).toBeVisible();

    // Secret save rejection surfaces apiKeySaveFailed and keeps entered key
    mock.setSecret.mockRejectedValueOnce(new Error("Keychain locked"));
    const keyInput = screen.getByLabelText("API key");
    fireEvent.change(keyInput, { target: { value: "sk-keep-on-fail" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Key" }));
    expect(
      await screen.findByText("Failed to save API key. Try again."),
    ).toBeVisible();
    expect(keyInput).toHaveValue("sk-keep-on-fail");

    // Dry-run structured failure and thrown rejection
    mock.runDryRunCheck.mockResolvedValueOnce({
      ok: false,
      commands: [],
      error: "Vision unsupported by selected model",
    });
    fireEvent.click(screen.getByRole("button", { name: "Run Dry-Run Check" }));
    expect(
      await screen.findByText("Vision unsupported by selected model"),
    ).toBeVisible();

    mock.runDryRunCheck.mockRejectedValueOnce(new Error("Timeout"));
    fireEvent.click(screen.getByRole("button", { name: "Run Dry-Run Check" }));
    expect(await screen.findByText("Dry-run check failed.")).toBeVisible();
  });

  it("shows Relaunch and Grant when Screen Recording is denied even if relaunch_required is false", async () => {
    const mock = installMockSkydive({
      permissions: {
        screen_recording: "denied",
        accessibility: "denied",
        microphone: "denied",
        relaunch_required: false,
      },
    });
    render(<SkydiveSettingsPage />);

    const permSection = await screen.findByRole("region", {
      name: "Permissions",
    });
    // Screen Recording and Accessibility get Grant + Open Settings; denied Microphone gets Open Settings only.
    const screenRow = permSection.querySelector(
      '[data-skydive-permission="screen_recording"]',
    ) as HTMLElement;
    const micRow = permSection.querySelector(
      '[data-skydive-permission="microphone"]',
    ) as HTMLElement;
    expect(
      within(screenRow).getByRole("button", { name: "Grant" }),
    ).toBeVisible();
    expect(
      within(screenRow).getByRole("button", { name: "Open Settings" }),
    ).toBeVisible();
    expect(within(micRow).queryByRole("button", { name: "Grant" })).toBeNull();
    expect(
      within(micRow).getByRole("button", { name: "Open Settings" }),
    ).toBeVisible();

    fireEvent.click(
      within(permSection).getByRole("button", { name: "Relaunch" }),
    );
    await waitFor(() =>
      expect(mock.requestPermission).toHaveBeenCalledWith(
        "screen_recording",
        "relaunch",
      ),
    );
  });

  it("keeps Voice Mode in Advanced, surfaces hybrid Local Live + cloud planner data-flow notice upfront, and saves encrypted xAI key (P1-01)", async () => {
    const mock = installMockSkydive({
      sections: [
        {
          title: "Voice & Audio",
          controls: [
            {
              id: "voiceMode",
              label: "Voice mode",
              kind: "choice",
              value: "local-live",
              enabled: true,
              choices: [
                { value: "off", label: "Off" },
                { value: "local-live", label: "Local Live" },
                { value: "xai-live", label: "Cloud Live (xAI)" },
                { value: "push-to-talk", label: "Push-to-talk" },
              ],
            },
            {
              id: "xaiVoice",
              label: "xAI voice",
              kind: "choice",
              value: "Ara",
              enabled: true,
              choices: [
                { value: "Ara", label: "Ara" },
                { value: "Rex", label: "Rex" },
              ],
            },
          ],
        },
        {
          title: "Model",
          controls: [
            {
              id: "provider",
              label: "Model provider",
              kind: "choice",
              value: "openai",
              enabled: true,
              choices: [
                { value: "openai", label: "OpenAI" },
                { value: "openai-compatible", label: "Local / BYOK" },
              ],
            },
          ],
        },
      ],
    });

    render(<SkydiveSettingsPage />);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Skydive" }),
    ).toBeVisible();

    // Voice mode stays tucked in Advanced so the main card remains 3 Codex-minimal rows,
    // while the hybrid Local Live + Cloud Planner warning is still visible upfront.
    expect(screen.queryByRole("tab", { name: "Cloud Live (xAI)" })).toBeNull();
    expect(
      screen.getByText(
        /Local Live keeps microphone audio and speech synthesis on this computer/,
      ),
    ).toBeVisible();

    // Expand Advanced to switch Voice mode to Cloud Live (xAI) and save xAI key
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    fireEvent.click(screen.getByRole("tab", { name: "Cloud Live (xAI)" }));
    await waitFor(() =>
      expect(mock.updateSetting).toHaveBeenCalledWith("voiceMode", "xai-live"),
    );
    expect(
      screen.queryByText(
        /Local Live keeps microphone audio and speech synthesis on this computer/,
      ),
    ).toBeNull();

    // Saving xAI (Grok Live Voice) secret in Advanced
    fireEvent.click(screen.getByRole("combobox", { name: "Provider" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "xAI (Grok Live Voice)" }),
    );
    const keyInput = screen.getByLabelText("API key");
    fireEvent.change(keyInput, { target: { value: "xai-live-key-123" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Key" }));
    await waitFor(() =>
      expect(mock.setSecret).toHaveBeenCalledWith("xai", "xai-live-key-123"),
    );
    expect(
      await screen.findByText("API key for xai encrypted and saved."),
    ).toBeVisible();
  });

  it("surfaces hybrid data-flow notice when auto-discovered BYOK planner is remote with empty baseUrl (R2-P1-04)", async () => {
    installMockSkydive({
      sections: [
        {
          title: "Voice & Audio",
          controls: [
            {
              id: "voiceMode",
              label: "Voice mode",
              kind: "choice",
              value: "local-live",
              enabled: true,
              hint: "[Remote Planner Active] Local Live keeps all speech recognition and synthesis strictly on-device.",
              choices: [
                { value: "off", label: "Off" },
                { value: "local-live", label: "Local Live" },
              ],
            },
          ],
        },
        {
          title: "Model",
          controls: [
            {
              id: "provider",
              label: "Model provider",
              kind: "choice",
              value: "openai-compatible",
              enabled: true,
              choices: [{ value: "openai-compatible", label: "Local / BYOK" }],
            },
            {
              id: "baseUrl",
              label: "Endpoint Base URL",
              kind: "text",
              value: "",
              enabled: true,
            },
          ],
        },
      ],
    });

    render(<SkydiveSettingsPage />);
    expect(
      await screen.findByText(
        /Local Live keeps microphone audio and speech synthesis on this computer/,
      ),
    ).toBeVisible();
  });

  it("shows Linger Voice xAI key reuse note on Open with voice when xai-live reuses the shared key", async () => {
    installMockSkydive({
      sections: [
        {
          title: "Voice & Audio",
          controls: [
            {
              id: "opensWithVoice",
              label: "Open with voice",
              kind: "toggle",
              value: "true",
              enabled: true,
            },
            {
              id: "voiceMode",
              label: "Live Voice Mode",
              kind: "choice",
              value: "xai-live",
              enabled: true,
              hint: "[Reusing Linger Voice Key] Using the xAI API key already configured in Linger Settings -> Voice for low-latency Grok Live voice.",
              choices: [
                { value: "off", label: "Off" },
                { value: "xai-live", label: "xAI Grok Live" },
              ],
            },
          ],
        },
      ],
    });

    render(<SkydiveSettingsPage />);
    expect(
      await screen.findByText(
        "Start listening with Grok Live (reusing your xAI key from Linger Voice settings).",
      ),
    ).toBeVisible();
  });

  it("shows read-only reused Linger BYOK model label under Model when provider reuses Linger BYOK", async () => {
    installMockSkydive({
      sections: [
        {
          title: "Model & Brain",
          controls: [
            {
              id: "provider",
              label: "Model Provider",
              kind: "choice",
              value: "openai-compatible",
              enabled: true,
              hint: "[Reusing Linger BYOK] gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
              choices: [
                {
                  value: "openai-compatible",
                  label: "OpenAI-Compatible / Local",
                },
              ],
            },
            {
              id: "modelName",
              label: "Model Name",
              kind: "text",
              value: "fake-v1",
              enabled: true,
            },
          ],
        },
      ],
    });

    render(<SkydiveSettingsPage />);
    expect(
      await screen.findByText("gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl"),
    ).toBeVisible();
  });
});
