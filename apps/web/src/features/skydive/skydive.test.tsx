import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SettingsLayout } from "@/features/settings/settings-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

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
}) {
  let listener: ((status: SkydiveStatus) => void) | undefined;
  let currentStatus: SkydiveStatus = {
    available: true,
    enabled: true,
    state: "closed",
    mode: "drive",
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
          value: "drive",
          enabled: true,
          choices: [
            { value: "dry-run", label: "Dry-run" },
            { value: "background", label: "Background" },
            { value: "drive", label: "Drive" },
            { value: "guide", label: "Guide" },
          ],
        },
        {
          id: "launcherShortcut",
          label: "Launcher shortcut",
          kind: "shortcut",
          value: "Ctrl+Space",
          enabled: true,
        },
        {
          id: "pointerSpeedMode",
          label: "Pointer Speed Mode",
          kind: "choice",
          value: "balanced",
          enabled: true,
          choices: [
            { value: "balanced", label: "Balanced" },
            { value: "deliberate", label: "Deliberate" },
            { value: "fast", label: "Fast" },
          ],
        },
        {
          id: "provider",
          label: "Model provider",
          kind: "choice",
          value: "codex-cli",
          enabled: true,
          choices: [
            { value: "codex-cli", label: "Codex CLI" },
            { value: "openai", label: "OpenAI" },
            { value: "anthropic", label: "Anthropic" },
            { value: "openai-compatible", label: "BYOK" },
          ],
        },
        {
          id: "modelName",
          label: "Model name",
          kind: "text",
          value: "gpt-6.3-astra",
          enabled: true,
          choices: [
            {
              value: "gpt-6.3-astra",
              label: "gpt-6.3-astra",
              caption: "Codex default",
            },
            { value: "gpt-6.1-terra", label: "gpt-6.1-terra" },
            { value: "gpt-5.4", label: "gpt-5.4" },
          ],
        },
        {
          id: "systemPrompt",
          label: "Custom instructions",
          kind: "text",
          value: "Be concise",
          enabled: true,
        },
        {
          id: "voiceMode",
          label: "Live Voice Mode",
          kind: "choice",
          value: "off",
          enabled: true,
        },
      ],
    },
  ];

  const api = {
    getStatus: vi.fn(async () => currentStatus),
    open: vi.fn(async (_anchor?: SkydiveAnchor) => {
      currentStatus = { ...currentStatus, state: "visible" };
      listener?.(currentStatus);
    }),
    hide: vi.fn(async () => {
      currentStatus = { ...currentStatus, state: "closed" };
      listener?.(currentStatus);
    }),
    stop: vi.fn(async () => {
      currentStatus = { ...currentStatus, state: "closed" };
      listener?.(currentStatus);
    }),
    getPermissions: vi.fn(async () => currentPermissions),
    requestPermission: vi.fn(async (permission, action) => {
      if (action === "prompt") {
        currentPermissions = { ...currentPermissions, [permission]: "granted" };
      }
      if (action === "relaunch") {
        currentPermissions = {
          ...currentPermissions,
          relaunch_required: false,
        };
      }
      return currentPermissions;
    }),
    getSettings: vi.fn(async () => currentSections),
    updateSetting: vi.fn(async (id: string, value: string) => {
      if (id === "enabled") {
        currentStatus = { ...currentStatus, enabled: value === "true" };
      }
      currentSections = currentSections.map((section) => ({
        ...section,
        controls: section.controls.map((control) =>
          control.id === id ? { ...control, value } : control,
        ),
      }));
      return currentSections;
    }),
    setSecret: vi.fn(async () => undefined),
    runDryRunCheck: vi.fn(
      async (): Promise<SkydiveDryRunResult> => ({
        ok: true,
        commands: ["done"],
      }),
    ),
    onStatus: vi.fn((cb: (status: SkydiveStatus) => void) => {
      listener = cb;
      return () => {
        if (listener === cb) listener = undefined;
      };
    }),
  } satisfies SkydiveDesktopApi;

  desktopWindow.lingerDesktop = {
    ...(desktopWindow.lingerDesktop ?? {}),
    skydive: api,
  };

  return {
    api,
    emitStatus(next: Partial<SkydiveStatus>) {
      currentStatus = { ...currentStatus, ...next };
      listener?.(currentStatus);
    },
  };
}

afterEach(async () => {
  delete desktopWindow.lingerDesktop;
  await setLanguage("en");
});

describe("Skydive launcher and minimalist settings UI", () => {
  it("hides launcher cleanly when desktop bridge is absent", () => {
    expect(hasSkydiveBridge()).toBe(false);
    const { container } = render(
      <MemoryRouter>
        <SkydiveLauncherEntry />
      </MemoryRouter>,
    );
    expect(container.firstChild).toBeNull();
  });

  it("renders the Linger Skydive logo in the sidebar launcher and cycles open -> hide -> stop", async () => {
    const mock = installMockSkydive();
    render(
      <MemoryRouter>
        <SkydiveLauncherEntry />
      </MemoryRouter>,
    );

    const openButton = await screen.findByRole("button", {
      name: "Open Skydive",
    });
    const logoImg = openButton.querySelector("img");
    expect(logoImg?.getAttribute("src")).toBe("/skydive-logo.png");
    expect(screen.queryAllByRole("link")).toHaveLength(0);

    fireEvent.click(openButton);
    await waitFor(() => expect(mock.api.open).toHaveBeenCalledTimes(1));

    const hideButton = await screen.findByRole("button", {
      name: "Hide Skydive",
    });
    fireEvent.click(hideButton);
    await waitFor(() => expect(mock.api.hide).toHaveBeenCalledTimes(1));

    act(() => mock.emitStatus({ state: "working" }));
    const stopButton = await screen.findByRole("button", {
      name: "Stop Skydive",
    });
    fireEvent.click(stopButton);
    await waitFor(() => expect(mock.api.stop).toHaveBeenCalledTimes(1));
  });

  it("renders the Linger Skydive logo in Settings sidebar navigation", async () => {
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
          children: [{ path: "skydive", element: <SkydiveSettingsPage /> }],
        },
      ],
      { initialEntries: ["/t/t-1/settings/skydive"] },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const navLink = await screen.findByRole("link", { name: "Skydive" });
    expect(navLink.querySelector("img")?.getAttribute("src")).toBe(
      "/skydive-logo.png",
    );
  });

  it("renders Codex-aligned minimalist settings without confusing mode selectors and saves edits", async () => {
    const mock = installMockSkydive({
      permissions: {
        screen_recording: "granted",
        accessibility: "granted",
        microphone: "granted",
        relaunch_required: false,
      },
    });

    render(<SkydiveSettingsPage />);

    expect(
      await screen.findByText(
        "Control your computer at the speed of thought, just by speaking or typing.",
      ),
    ).toBeTruthy();

    // Permissions card stays hidden once all macOS permissions are granted.
    expect(screen.queryByText("Permissions")).toBeNull();

    // Confusing legacy mode/voice controls are not shown on the settings page.
    expect(screen.queryByText("Operating mode")).toBeNull();
    expect(screen.queryByText("Dry-run")).toBeNull();
    expect(screen.queryByText("Voice mode")).toBeNull();
    expect(screen.queryByText("Open with voice")).toBeNull();
    expect(screen.queryByText("Advanced")).toBeNull();

    // Hotkey select updates launcherShortcut
    fireEvent.click(screen.getByRole("combobox", { name: "Hotkey" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "Option+Space" }),
    );
    await waitFor(() =>
      expect(mock.api.updateSetting).toHaveBeenCalledWith(
        "launcherShortcut",
        "Option+Space",
      ),
    );

    // Runtime select updates provider
    fireEvent.click(screen.getByRole("combobox", { name: "Runtime" }));
    fireEvent.click(await screen.findByRole("option", { name: "Anthropic" }));
    await waitFor(() =>
      expect(mock.api.updateSetting).toHaveBeenCalledWith(
        "provider",
        "anthropic",
      ),
    );

    // Model select lists dynamic choices and updates modelName immediately
    fireEvent.click(screen.getByRole("combobox", { name: "Model" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "gpt-6.1-terra" }),
    );
    await waitFor(() =>
      expect(mock.api.updateSetting).toHaveBeenCalledWith(
        "modelName",
        "gpt-6.1-terra",
      ),
    );

    // Custom model option reveals inline input and saves on Save click
    fireEvent.click(screen.getByRole("combobox", { name: "Model" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "Custom model…" }),
    );
    const customInput = await screen.findByLabelText("Custom model…");
    fireEvent.change(customInput, {
      target: { value: "claude-sonnet-5-5-custom" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(mock.api.updateSetting).toHaveBeenCalledWith(
        "modelName",
        "claude-sonnet-5-5-custom",
      ),
    );

    // Mouse speed select updates pointerSpeedMode
    fireEvent.click(screen.getByRole("combobox", { name: "Mouse speed" }));
    fireEvent.click(await screen.findByRole("option", { name: "Fast" }));
    await waitFor(() =>
      expect(mock.api.updateSetting).toHaveBeenCalledWith(
        "pointerSpeedMode",
        "fast",
      ),
    );

    // Custom instructions commits on blur
    const textarea = screen.getByLabelText("Custom instructions");
    fireEvent.change(textarea, {
      target: { value: "Always save exports to ~/Documents/Skydive" },
    });
    fireEvent.blur(textarea);
    await waitFor(() =>
      expect(mock.api.updateSetting).toHaveBeenCalledWith(
        "systemPrompt",
        "Always save exports to ~/Documents/Skydive",
      ),
    );

    // Clear task memory invokes stop() and shows confirmation
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(mock.api.stop).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Task memory cleared.")).toBeTruthy();
  });

  it("shows macOS permissions card when any permission is missing and handles Grant/Open Settings", async () => {
    const mock = installMockSkydive({
      permissions: {
        screen_recording: "not_determined",
        accessibility: "denied",
        microphone: "granted",
        relaunch_required: true,
      },
    });

    render(<SkydiveSettingsPage />);

    expect(await screen.findByText("Permissions")).toBeTruthy();
    expect(screen.getByText("Screen Recording")).toBeTruthy();
    expect(screen.getByText("Accessibility")).toBeTruthy();

    const grantButtons = screen.getAllByRole("button", { name: "Grant" });
    fireEvent.click(grantButtons[0]!);
    await waitFor(() =>
      expect(mock.api.requestPermission).toHaveBeenCalledWith(
        "screen_recording",
        "prompt",
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Relaunch" }));
    await waitFor(() =>
      expect(mock.api.requestPermission).toHaveBeenCalledWith(
        "screen_recording",
        "relaunch",
      ),
    );
  });

  it("shows desktop-only notice outside Linger Desktop", () => {
    render(<SkydiveSettingsPage />);
    expect(
      screen.getByText("Skydive is only available in the Linger Desktop app."),
    ).toBeTruthy();
  });
});
