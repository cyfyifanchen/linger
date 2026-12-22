import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense } from "react";
import {
  createMemoryRouter,
  Link,
  RouterProvider,
  useLocation,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { isByokDraftDirty } from "./byok-panel";
import { ModelsPage } from "./local-models-page";
import type { LocalModelsView } from "./local-models-queries";
import {
  gb,
  labView,
  localModel,
  modelView,
} from "./local-models-test-support";
import {
  type ModelSourceStatus,
  modelSourceQueryKey,
} from "./model-source-queries";

const tenantId = "tenant-northstar";
const viewPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models";
const modelSourcePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source";
const modelSourceTestPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source/test";

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}</output>;
}

async function renderModelsInDataRouter({
  source,
  view,
}: {
  source?:
    | Record<string, unknown>
    | (() => Record<string, unknown> | undefined);
  view: LocalModelsView;
}) {
  const runtime = createTestTeamHubRuntime();
  const template = runtime.seed.localComputers[0]!;
  runtime.seed.localComputers = [
    {
      ...template,
      computer_id: view.computer.computer_id,
      display_name: view.computer.display_name,
      status: view.computer.status,
    },
  ];
  runtime.server
    .on("GET", modelSourcePath, ({ params }) => {
      const currentSource = typeof source === "function" ? source() : source;
      return Response.json({
        computer_id: params.computerId,
        online: true,
        viewer_is_owner: true,
        ...(currentSource ? { status: currentSource } : {}),
      });
    })
    .on("GET", viewPath, ({ params }) =>
      params.computerId === view.computer.computer_id
        ? view
        : teamHubErrorResponse(404, "LOCAL_COMPUTER_NOT_FOUND"),
    )
    .on("POST", viewPath, ({ params }) =>
      Response.json(
        { action: "refresh", computer_id: params.computerId },
        { status: 202 },
      ),
    );

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await queryClient.ensureQueryData(
    localComputersQueryOptions(runtime.client, tenantId),
  );

  const router = createMemoryRouter(
    [
      {
        element: (
          <>
            <Link to={`/t/${tenantId}/settings/account`}>Go to Account</Link>
            <Suspense fallback={<p>Loading</p>}>
              <ModelsPage />
            </Suspense>
            <LocationProbe />
          </>
        ),
        path: "/t/:tenantId/settings/models",
      },
      {
        element: (
          <>
            <p>Account destination</p>
            <LocationProbe />
          </>
        ),
        path: "/t/:tenantId/settings/account",
      },
      {
        element: (
          <>
            <p>Login destination</p>
            <LocationProbe />
          </>
        ),
        path: "/login",
      },
    ],
    { initialEntries: [`/t/${tenantId}/settings/models`] },
  );

  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  return { queryClient, router, runtime };
}

describe("Models BYOK draft retention & FeaturedModelSpotlight controls", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it("retains BYOK form draft across tab switches, toggles secret visibility, and warns before leaving", async () => {
    await renderModelsInDataRouter({
      source: {
        byok: { configured: false, key_saved: false },
        mode: "local",
        runtime: "pi",
        runtime_model: "qwen-local",
      },
      view: labView(),
    });

    const tabs = await screen.findByRole("tablist", { name: "Model source" });
    fireEvent.click(within(tabs).getByRole("tab", { name: "BYOK" }));

    const apiUrl = await screen.findByLabelText("API URL");
    const apiKey = screen.getByLabelText("API key");
    const model = screen.getByRole("combobox", { name: "Model" });

    fireEvent.change(apiUrl, {
      target: { value: "https://api.acme.test/v1/chat/completions" },
    });
    fireEvent.change(apiKey, { target: { value: "sk-draft-secret" } });
    fireEvent.change(model, { target: { value: "acme/reasoning-1" } });

    // Eye toggle reveals and re-masks the BYOK API key.
    expect(apiKey).toHaveAttribute("type", "password");
    fireEvent.click(screen.getByRole("button", { name: "Show API key" }));
    expect(apiKey).toHaveAttribute("type", "text");
    fireEvent.click(screen.getByRole("button", { name: "Mask API key" }));
    expect(apiKey).toHaveAttribute("type", "password");

    // Switching to Local model and back preserves every entered BYOK field.
    fireEvent.click(within(tabs).getByRole("tab", { name: /Local model/ }));
    expect(await screen.findByRole("region", { name: "Models" })).toBeVisible();

    fireEvent.click(within(tabs).getByRole("tab", { name: "BYOK" }));
    expect(await screen.findByLabelText("API URL")).toHaveValue(
      "https://api.acme.test/v1/chat/completions",
    );
    expect(screen.getByLabelText("API key")).toHaveValue("sk-draft-secret");
    expect(screen.getByRole("combobox", { name: "Model" })).toHaveValue(
      "acme/reasoning-1",
    );

    // Attempting to navigate away warns with a confirmation modal.
    fireEvent.click(screen.getByRole("link", { name: "Go to Account" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Discard unsaved changes?",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.getByTestId("location")).toHaveTextContent(
      `/t/${tenantId}/settings/models`,
    );

    fireEvent.click(screen.getByRole("link", { name: "Go to Account" }));
    fireEvent.click(
      within(
        await screen.findByRole("dialog", { name: "Discard unsaved changes?" }),
      ).getByRole("button", { name: "Discard" }),
    );
    expect(await screen.findByText("Account destination")).toBeVisible();
  });

  it("clears dirty state after cancelling saved BYOK edits so navigation is not blocked", async () => {
    await renderModelsInDataRouter({
      source: {
        byok: {
          base_url: "https://api.acme.test",
          configured: true,
          endpoint: "chat/completions",
          key_saved: true,
          model_id: "acme/saved-1",
          path: "/v1",
        },
        mode: "byok",
        runtime: "codex",
        runtime_model: "acme/saved-1",
      },
      view: labView(),
    });

    const model = await screen.findByRole("combobox", { name: "Model" });
    fireEvent.change(model, { target: { value: "acme/edited-2" } });

    const tabs = await screen.findByRole("tablist", { name: "Model source" });
    fireEvent.click(within(tabs).getByRole("tab", { name: /Local model/ }));
    expect(await screen.findByRole("region", { name: "Models" })).toBeVisible();

    // Returning to BYOK keeps the edited model ID.
    fireEvent.click(within(tabs).getByRole("tab", { name: /BYOK/ }));
    expect(await screen.findByRole("combobox", { name: "Model" })).toHaveValue(
      "acme/edited-2",
    );

    // Cancelling restores the saved config and clears the dirty blocker.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Model" })).toHaveValue(
        "acme/saved-1",
      ),
    );
    fireEvent.click(screen.getByRole("link", { name: "Go to Account" }));
    expect(await screen.findByText("Account destination")).toBeVisible();
  });

  it("allows /login redirects through the unsaved BYOK blocker", async () => {
    const { router } = await renderModelsInDataRouter({
      source: {
        byok: { configured: false, key_saved: false },
        mode: "local",
        runtime: "pi",
        runtime_model: "qwen-local",
      },
      view: labView(),
    });

    const tabs = await screen.findByRole("tablist", { name: "Model source" });
    fireEvent.click(within(tabs).getByRole("tab", { name: "BYOK" }));

    fireEvent.change(await screen.findByLabelText("API URL"), {
      target: { value: "https://api.acme.test/v1/chat/completions" },
    });
    fireEvent.change(screen.getByLabelText("API key"), {
      target: { value: "sk-unsaved" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Model" }), {
      target: { value: "acme/unsaved-model" },
    });

    await act(async () => {
      await router.navigate("/login?reason=session-expired", { replace: true });
    });

    expect(
      screen.queryByRole("dialog", { name: "Discard unsaved changes?" }),
    ).toBeNull();
    expect(await screen.findByText("Login destination")).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent("/login");
  });

  it("reflects a revoked image opt-in after blurring an untouched URL", async () => {
    let source: ModelSourceStatus = {
      byok: {
        base_url: "https://api.example.com",
        path: "/v1",
        endpoint: "/responses",
        protocol: "openai-responses",
        model_id: "demo",
        configured: true,
        key_saved: true,
        supports_vision: true,
      },
      mode: "byok",
      runtime: "pi",
      runtime_model: "localmodels-byok/demo",
    };
    const view = labView();
    const { queryClient } = await renderModelsInDataRouter({
      source: () => source,
      view,
    });
    const control = { name: "This model supports images" };
    expect(await screen.findByRole("switch", control)).toBeChecked();
    const url = screen.getByLabelText("API URL");
    fireEvent.focus(url);
    fireEvent.blur(url);
    source = { ...source, byok: { ...source.byok, supports_vision: false } };
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: modelSourceQueryKey(tenantId, view.computer.computer_id),
      });
    });
    await waitFor(() =>
      expect(screen.getByRole("switch", control)).not.toBeChecked(),
    );
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("requires a fresh image opt-in if the protocol changes at the same URL", async () => {
    let source: ModelSourceStatus = {
      byok: {
        base_url: "https://api.example.com",
        path: "/v1",
        endpoint: "/custom",
        protocol: "openai-responses",
        model_id: "demo",
        configured: true,
        key_saved: true,
        supports_vision: false,
      },
      mode: "byok",
      runtime: "pi",
      runtime_model: "localmodels-byok/demo",
    };
    const view = labView();
    const { queryClient } = await renderModelsInDataRouter({
      source: () => source,
      view,
    });
    const control = { name: "This model supports images" };
    fireEvent.click(await screen.findByRole("switch", control));
    expect(screen.getByRole("switch", control)).toBeChecked();
    source = { ...source, byok: { ...source.byok, protocol: "openai-chat" } };
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: modelSourceQueryKey(tenantId, view.computer.computer_id),
      });
    });
    await waitFor(() =>
      expect(screen.getByRole("switch", control)).not.toBeChecked(),
    );
    expect(screen.getByLabelText("API URL")).toHaveValue(
      "https://api.example.com/v1/custom",
    );
  });

  it("drops cancelled BYOK drafts so refetched config is not flagged dirty or tested with stale fields", async () => {
    const initialSource: ModelSourceStatus = {
      byok: {
        base_url: "https://api.acme.test",
        configured: true,
        endpoint: "chat/completions",
        key_saved: true,
        model_id: "acme/saved-1",
        path: "/v1",
      },
      mode: "byok",
      runtime: "codex",
      runtime_model: "acme/saved-1",
    };
    let currentSource: ModelSourceStatus = initialSource;

    expect(
      isByokDraftDirty(
        {
          apiKey: "",
          editing: false,
          modelId: "acme/stale-0",
          supportsVision: false,
          urlValue: "https://stale.acme.test/v1/chat/completions",
        },
        initialSource,
      ),
    ).toBe(false);

    const view = labView();
    const { queryClient, runtime } = await renderModelsInDataRouter({
      source: () => currentSource,
      view,
    });

    const testedModels: string[] = [];
    runtime.server.on("POST", modelSourceTestPath, ({ body }) => {
      const byok = (body as { byok?: { model_id?: string } } | undefined)?.byok;
      if (byok?.model_id) testedModels.push(byok.model_id);
      return Response.json({
        context_window: 128000,
        model_id: byok?.model_id ?? "unknown",
        protocol: "openai_compatible",
        url: "https://api.acme.test/v1/chat/completions",
      });
    });

    fireEvent.change(await screen.findByRole("combobox", { name: "Model" }), {
      target: { value: "acme/edited-2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Model" })).toHaveValue(
        "acme/saved-1",
      ),
    );

    // Simulate a background refetch returning a newer BYOK config with the same mode and saveRevision.
    currentSource = {
      ...initialSource,
      byok: {
        ...initialSource.byok,
        model_id: "acme/refetched-3",
      },
      runtime_model: "acme/refetched-3",
    };
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: modelSourceQueryKey(tenantId, view.computer.computer_id),
      });
    });

    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Model" })).toHaveValue(
        "acme/refetched-3",
      ),
    );

    // Clicking Test uses the refetched config rather than the old cancelled snapshot.
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    await waitFor(() => expect(testedModels).toEqual(["acme/refetched-3"]));

    // Leaving the page is not blocked by any stale cancelled draft.
    fireEvent.click(screen.getByRole("link", { name: "Go to Account" }));
    expect(
      screen.queryByRole("dialog", { name: "Discard unsaved changes?" }),
    ).toBeNull();
    expect(await screen.findByText("Account destination")).toBeVisible();
  });

  it("hides FeaturedModelSpotlight when catalog is empty or a host blocker is active, and persists dismiss", async () => {
    // 1. Empty catalog hides FeaturedModelSpotlight.
    await renderModelsInDataRouter({
      view: labView({ models: [] }),
    });
    expect(await screen.findByText("No local models available")).toBeVisible();
    expect(
      screen.queryByRole("region", { name: "Featured model: Inkling 2 Mini" }),
    ).toBeNull();

    // 2. Host blocker (GPU unsupported) hides FeaturedModelSpotlight.
    cleanup();
    await renderModelsInDataRouter({
      view: labView({
        models: [
          modelView(
            localModel({
              availability: {
                downloadable: false,
                reason: { code: "GPU_UNSUPPORTED", gpu_vendor: "amd" },
              },
              fit: "none",
              id: "qwen-unsupported",
              memory_bytes: gb(8),
              name: "Qwen 8B",
              pool: undefined,
            }),
          ),
        ],
      }),
    });
    expect(
      await screen.findByRole("complementary", {
        name: "Local model requirements",
      }),
    ).toBeVisible();
    expect(
      screen.queryByRole("region", { name: "Featured model: Inkling 2 Mini" }),
    ).toBeNull();

    // 3. Dismiss button hides FeaturedModelSpotlight and persists in localStorage.
    cleanup();
    await renderModelsInDataRouter({
      view: labView(),
    });
    const spotlight = await screen.findByRole("region", {
      name: "Featured model: Inkling 2 Mini",
    });
    fireEvent.click(
      within(spotlight).getByRole("button", {
        name: "Dismiss featured model spotlight",
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("region", {
          name: "Featured model: Inkling 2 Mini",
        }),
      ).toBeNull(),
    );

    // Remounting keeps the spotlight dismissed.
    cleanup();
    await renderModelsInDataRouter({
      view: labView(),
    });
    await screen.findByRole("region", { name: "Models" });
    expect(
      screen.queryByRole("region", { name: "Featured model: Inkling 2 Mini" }),
    ).toBeNull();
  });
});
