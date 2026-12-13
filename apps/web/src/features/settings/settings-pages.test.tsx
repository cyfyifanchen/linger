import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defineGlobalProperty } from "@/test/global-properties";

import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";

import { AccountSettingsPage } from "./account-settings-page";
import { ServicesSettingsPage } from "./services-settings-page";
import { SettingsLayout } from "./settings-page";

// The dialog imports its sections lazily, so pay that cost before the first
// assertion instead of racing a dynamic import inside a findBy timeout.
beforeAll(async () => {
  await Promise.all([
    import("./account-settings-page"),
    import("@/features/local-computer/computers-page"),
  ]);
});

beforeEach(() => {
  const values = new Map<string, string>();
  defineGlobalProperty(window, "localStorage", {
    configurable: true,
    value: {
      clear: () => values.clear(),
      getItem: (key: string) => values.get(key) ?? null,
      key: (index: number) => [...values.keys()][index] ?? null,
      get length() {
        return values.size;
      },
      removeItem: (key: string) => values.delete(key),
      setItem: (key: string, value: string) => values.set(key, value),
    } satisfies Storage,
  });
});

describe("Settings surfaces", () => {
  it("edits the display name in place on double-click without changing the overview", async () => {
    const runtime = await testRuntime();
    const before = await runtime.client.getPersonalProfile("tenant-northstar");
    const initial = await accountProfile(runtime);
    const saved = { ...initial, name: "Jenny Card", name_user_managed: true };
    const patch = vi.fn(() => saved);
    runtime.server.on("PATCH", "/v0/tenants/{tenantId}/account-profile", patch);
    renderSettings(runtime);
    const nameButton = await screen.findByRole("button", {
      name: initial.name,
    });
    // A single click never opens the field.
    fireEvent.click(nameButton, { detail: 1 });
    expect(screen.queryByRole("textbox", { name: "Display name" })).toBeNull();

    // An empty name saves nothing.
    fireEvent.doubleClick(nameButton);
    const emptied = screen.getByRole("textbox", { name: "Display name" });
    fireEvent.change(emptied, { target: { value: "   " } });
    fireEvent.blur(emptied);
    expect(patch).not.toHaveBeenCalled();

    fireEvent.doubleClick(
      await screen.findByRole("button", { name: initial.name }),
    );
    const nameField = screen.getByRole("textbox", { name: "Display name" });
    fireEvent.change(nameField, { target: { value: "Jenny Card" } });
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/account-profile",
      () => saved,
    );
    fireEvent.keyDown(nameField, { key: "Enter" });
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        expect.objectContaining({
          body: { name: "Jenny Card" },
          params: { tenantId: "tenant-northstar" },
        }),
      ),
    );
    expect(
      await screen.findByRole("heading", { level: 2, name: "Jenny Card" }),
    ).toBeVisible();
    expect(await runtime.client.getPersonalProfile("tenant-northstar")).toEqual(
      before,
    );
  });

  it("switches Settings sections through their own addresses", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime, "/t/tenant-northstar/settings/voice");

    fireEvent.click(
      within(
        await screen.findByRole("navigation", { name: "Settings sections" }),
      ).getByRole("link", { name: "General" }),
    );

    expect(
      await screen.findByRole("button", { name: "Change password" }),
    ).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/settings/general",
    );
    expect(screen.getByRole("link", { name: "General" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("presents General with the profile card and preferences under the grouped v4 sidebar", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime);

    expect(
      await screen.findByRole("heading", { level: 1, name: "Settings" }),
    ).toBeVisible();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const settingsNav = screen.getByRole("complementary", {
      name: "Settings navigation",
    });
    expect(within(settingsNav).getByText("Devices")).toBeInTheDocument();
    expect(within(settingsNav).getByText("AI & Voice")).toBeInTheDocument();
    expect(
      within(settingsNav)
        .getAllByRole("link")
        .map((link) => link.getAttribute("href")),
    ).toEqual([
      "/t/tenant-northstar/settings/general",
      "/t/tenant-northstar/settings/computers",
      "/t/tenant-northstar/settings/phones",
      "/t/tenant-northstar/settings/channels",
      "/t/tenant-northstar/settings/models",
      "/t/tenant-northstar/settings/plugins",
      "/t/tenant-northstar/settings/voice",
      "/t/tenant-northstar/settings/services",
    ]);
    expect(
      within(settingsNav).queryByRole("link", { name: "Language" }),
    ).toBeNull();
    expect(
      within(settingsNav).queryByRole("button", { name: "Save diagnostics" }),
    ).toBeNull();
    expect(
      screen.getByRole("heading", { level: 1, name: "General" }),
    ).toBeVisible();
    const profile = await accountProfile(runtime);
    expect(
      await screen.findByRole("heading", { level: 2, name: profile.name }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: profile.name }),
    ).toHaveAccessibleDescription("Edit name");
    expect(screen.getByRole("button", { name: "Change cover" })).toBeVisible();
    expect(
      screen.getAllByRole("button", { name: "Upload profile photo" }),
    ).toHaveLength(1);
    expect(screen.getByText("jenny@northstar.example")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Copy sign-in account" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Change account" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Change password" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { level: 2, name: "Preferences" }),
    ).toBeVisible();
    expect(
      screen.getByRole("combobox", { name: "Interface language" }),
    ).toBeVisible();
    expect(screen.queryByText("Composio")).toBeNull();
    expect(screen.queryByLabelText("Bio")).toBeNull();
    expect(screen.queryByLabelText("Organization")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Insights" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Log out" }),
    ).not.toBeInTheDocument();
  });

  it("guards Enter during IME composition while editing the name inline", async () => {
    const runtime = await testRuntime();
    const initial = {
      ...(await accountProfile(runtime)),
      email: "admin@gmail.com",
      name: "owner",
      name_user_managed: false,
    };
    const saved = {
      ...initial,
      name: "Alex Chen",
      name_user_managed: true,
    };
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/account-profile",
      () => initial,
    );
    const patch = vi.fn(() => saved);
    runtime.server.on("PATCH", "/v0/tenants/{tenantId}/account-profile", patch);
    renderSettings(runtime);

    fireEvent.doubleClick(await screen.findByRole("button", { name: "owner" }));
    const nameField = screen.getByRole("textbox", { name: "Display name" });
    fireEvent.change(nameField, { target: { value: "Alex Chen" } });

    // Enter during IME composition must not save.
    fireEvent.keyDown(nameField, { isComposing: true, key: "Enter" });
    expect(patch).not.toHaveBeenCalled();

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/account-profile",
      () => saved,
    );
    fireEvent.keyDown(nameField, { key: "Enter" });
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        expect.objectContaining({
          body: { name: "Alex Chen" },
        }),
      ),
    );
    expect(
      await screen.findByRole("heading", { level: 2, name: "Alex Chen" }),
    ).toBeVisible();
  });

  it("submits a valid password change from Account settings", async () => {
    const runtime = await testRuntime();
    const change = vi.fn(() => undefined);
    runtime.server.on("POST", "/v0/account/password", change);
    renderSettings(runtime);

    fireEvent.click(
      await screen.findByRole("button", { name: "Change password" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Change password" });
    const submit = within(dialog).getByRole("button", {
      name: "Change password",
    });
    expect(submit).toBeDisabled();

    fireEvent.change(within(dialog).getByLabelText("Current password"), {
      target: { value: "linger-v0" },
    });
    fireEvent.change(within(dialog).getByLabelText("New password"), {
      target: { value: "linger-v1" },
    });
    fireEvent.change(within(dialog).getByLabelText("Confirm new password"), {
      target: { value: "different-password" },
    });
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "Passwords do not match.",
    );
    expect(submit).toBeDisabled();

    fireEvent.change(within(dialog).getByLabelText("Confirm new password"), {
      target: { value: "linger-v1" },
    });
    fireEvent.click(submit);

    expect(await screen.findByText("Password changed")).toBeVisible();
    expect(change).toHaveBeenCalledWith(
      expect.objectContaining({
        body: { current_password: "linger-v0", new_password: "linger-v1" },
      }),
    );
    expect(
      screen.queryByRole("dialog", { name: "Change password" }),
    ).not.toBeInTheDocument();
  });

  it("wraps mobile Settings section links cleanly so Models, Voice and Services are not clipped at 390px width", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime);

    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    expect(nav).toHaveClass("flex-wrap");
    expect(nav).not.toHaveClass("overflow-x-auto");

    const links = within(nav).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/t/tenant-northstar/settings/general",
      "/t/tenant-northstar/settings/computers",
      "/t/tenant-northstar/settings/phones",
      "/t/tenant-northstar/settings/channels",
      "/t/tenant-northstar/settings/models",
      "/t/tenant-northstar/settings/plugins",
      "/t/tenant-northstar/settings/voice",
      "/t/tenant-northstar/settings/services",
    ]);
    for (const link of links) {
      expect(link).toHaveClass("shrink-0");
    }
  });

  it("lists Models, Voice and Services under AI & Voice and opens Services at its own address", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime);

    const settingsNav = await screen.findByRole("complementary", {
      name: "Settings navigation",
    });
    const aiAndVoice =
      within(settingsNav).getByText("AI & Voice").parentElement!;
    expect(
      within(aiAndVoice)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Models", "Plugins", "Voice", "Third party"]);
    const services = within(aiAndVoice).getByRole("link", {
      name: "Third party",
    });
    expect(services).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/services",
    );

    fireEvent.click(services);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Third party" }),
    ).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/settings/services",
    );
    expect(services).toHaveAttribute("aria-current", "page");
  });

  it("shows the Services heading above the service API keys list", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime, "/t/tenant-northstar/settings/services");

    expect(
      await screen.findByRole("heading", { level: 1, name: "Third party" }),
    ).toBeVisible();
    const keys = await screen.findByRole("region", { name: "API keys" });
    expect(await within(keys).findByText("Composio")).toBeVisible();
    expect(
      within(keys).queryByRole("heading", { name: "API keys" }),
    ).not.toBeInTheDocument();
  });

  it("scrolls Settings sections in block flow instead of a flex column that shrinks child pages", async () => {
    const runtime = await testRuntime();
    renderSettings(runtime);

    await screen.findByRole("heading", { level: 1, name: "General" });
    const viewport = document.querySelector(".workspace-content-viewport");
    expect(viewport).toHaveClass(
      "min-h-0",
      "min-w-0",
      "flex-1",
      "overflow-y-auto",
    );
    expect(viewport).not.toHaveClass("flex");
    expect(viewport).not.toHaveClass("flex-col");
  });

  it("does not render a Save diagnostics button in Settings even in the desktop shell", async () => {
    const save = vi.fn(async () => {});
    Object.assign(window, {
      lingerDesktop: { diagnostics: { save } },
    });
    try {
      const runtime = await testRuntime();
      renderSettings(runtime);

      const settingsNav = await screen.findByRole("complementary", {
        name: "Settings navigation",
      });
      expect(
        within(settingsNav).getByRole("link", { name: "General" }),
      ).toBeVisible();
      expect(
        screen.queryByRole("button", { name: /save diagnostics/i }),
      ).toBeNull();
      expect(save).not.toHaveBeenCalled();
    } finally {
      delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    }
  });
});

describe("Account API keys", () => {
  it("keeps Composio on Settings › Services and leaves voice providers in Voice settings", async () => {
    const runtime = await testRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-media-policy",
      () => ({
        voice_available: true,
        voice_media_supported: true,
        live_supported: true,
        soniox_key: { source: "stored", can_save: true },
        xai_key: { source: "environment", can_save: false },
      }),
    );
    renderSettings(runtime, "/t/tenant-northstar/settings/services");

    expect(await screen.findByText("Composio")).toBeVisible();
    await act(async () => undefined);
    expect(screen.queryByText("Soniox")).toBeNull();
    expect(screen.queryByText("xAI")).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Soniox key|xAI key/u }),
    ).toBeNull();
    expect(screen.queryByRole("link", { name: "Voice settings" })).toBeNull();
  });
});

async function testRuntime() {
  const runtime = createTestTeamHubRuntime();

  return runtime;
}

function renderSettings(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  initialEntry = "/t/tenant-northstar/settings/general",
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) {
  const view = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider
          router={createMemoryRouter(
            [
              { element: <p>Signed out</p>, path: "/login" },
              {
                children: [
                  { element: <AccountSettingsPage />, path: "general" },
                  { element: <p>Models page</p>, path: "models" },
                  { element: <p>Voice page</p>, path: "voice" },
                  { element: <ServicesSettingsPage />, path: "services" },
                ],
                element: (
                  <>
                    <SettingsLayout />
                    <LocationProbe />
                  </>
                ),
                path: "/t/:tenantId/settings",
              },
            ],
            { initialEntries: [initialEntry] },
          )}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  return { queryClient, unmount: view.unmount };
}

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">{`${location.pathname}${location.search}`}</output>
  );
}

function accountProfile(runtime: TestTeamHubRuntime) {
  return teamHubData(
    runtime.client.api.GET("/v0/tenants/{tenantId}/account-profile", {
      params: { path: { tenantId: "tenant-northstar" } },
    }),
  );
}
