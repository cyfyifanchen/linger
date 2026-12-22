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

  it("treats toggling only BYOK image support on an active direct-Pi Computer as a capability edit rather than a Computer-wide switch", async () => {
    const { runtime } = await renderModelsInDataRouter({
      source: {
        byok: {
          base_url: "https://api.acme.test",
          config_revision: "rev-byok-alpha",
          configured: true,
          endpoint: "/chat/completions",
          key_saved: true,
          model_id: "acme/atlas-text",
          path: "/v1",
          protocol: "openai-chat",
          supports_vision: false,
        },
        direct_pi: true,
        mode: "byok",
        runtime: "pi",
        runtime_model: "localmodels-byok/acme/atlas-text",
      },
      view: labView(),
    });
    const requests: unknown[] = [];
    runtime.server.on("POST", modelSourcePath, ({ body }) => {
      requests.push(body);
      return Response.json({
        computer_id: "computer-lab",
        online: true,
        status: {
          byok: {
            base_url: "https://api.acme.test",
            config_revision: "rev-byok-alpha",
            configured: true,
            endpoint: "/chat/completions",
            key_saved: true,
            model_id: "acme/atlas-text",
            path: "/v1",
            protocol: "openai-chat",
            supports_vision: true,
          },
          direct_pi: true,
          mode: "byok",
          runtime: "pi",
          runtime_model: "localmodels-byok/acme/atlas-text",
        },
        terminated_run_count: 0,
        updated_agent_count: 0,
        viewer_is_owner: true,
      });
    });

    const toggle = await screen.findByRole("switch", {
      name: "This model supports images",
    });
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Image input setting saved.")).toBeVisible();
    expect(screen.queryByText(/Pi Agents now use/i)).toBeNull();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      capability_only: true,
      expected_config_revision: "rev-byok-alpha",
      mode: "byok",
      runtime: "pi",
      byok: {
        model_id: "acme/atlas-text",
        supports_vision: true,
      },
    });
  });

  it("refreshes the live source when a stale BYOK capability-only save is rejected with MODEL_SOURCE_STALE", async () => {
    let liveSource: ModelSourceStatus = {
      byok: {
        base_url: "https://api.acme.test",
        configured: true,
        endpoint: "/chat/completions",
        key_saved: true,
        model_id: "acme/atlas-text",
        path: "/v1",
        protocol: "openai-chat",
        supports_vision: false,
      },
      direct_pi: true,
      mode: "byok",
      runtime: "pi",
      runtime_model: "localmodels-byok/acme/atlas-text",
    };
    const { runtime } = await renderModelsInDataRouter({
      source: () => liveSource,
      view: labView(),
    });
    const requests: unknown[] = [];
    runtime.server.on("POST", modelSourcePath, ({ body }) => {
      requests.push(body);
      liveSource = {
        ...liveSource,
        mode: "local",
        runtime: "pi",
        runtime_model: "localmodels-lib-iris/iris",
      };
      return Response.json(
        {
          error: {
            code: "MODEL_SOURCE_STALE",
            message:
              "The Computer's model source changed; refresh and try again",
            request_id: "req-stale",
          },
        },
        { status: 409 },
      );
    });

    const toggle = await screen.findByRole("switch", {
      name: "This model supports images",
    });
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText(
        "The model source changed in another session. Review the updated settings and try again.",
      ),
    ).toBeVisible();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ capability_only: true, mode: "byok" });
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: /Local model/i })).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    );
  });

  it("resets a dirty BYOK vision opt-in when same-endpoint key rotation changes config_revision on refetch or stale rejection", async () => {
    let liveSource: ModelSourceStatus = {
      byok: {
        base_url: "https://api.acme.test",
        config_revision: "rev-key-alpha",
        configured: true,
        endpoint: "/chat/completions",
        key_saved: true,
        model_id: "acme/atlas-text",
        path: "/v1",
        protocol: "openai-chat",
        supports_vision: false,
      },
      direct_pi: true,
      mode: "byok",
      runtime: "pi",
      runtime_model: "localmodels-byok/acme/atlas-text",
    };
    const view = labView();
    const { queryClient, runtime } = await renderModelsInDataRouter({
      source: () => liveSource,
      view,
    });

    // 1. Focus refetch after same-endpoint key rotation (rev-key-alpha -> rev-key-bravo):
    //    pending vision opt-in from key A must reset instead of being submitted with key B's revision.
    const toggle = await screen.findByRole("switch", {
      name: "This model supports images",
    });
    fireEvent.click(toggle);
    expect(toggle).toBeChecked();

    liveSource = {
      ...liveSource,
      byok: {
        ...liveSource.byok,
        config_revision: "rev-key-bravo",
        supports_vision: false,
      },
    };
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: modelSourceQueryKey(tenantId, view.computer.computer_id),
      });
    });
    await waitFor(() =>
      expect(
        screen.getByRole("switch", { name: "This model supports images" }),
      ).not.toBeChecked(),
    );

    // 2. Stale 409 rejection after another rotation (rev-key-bravo -> rev-key-charlie):
    //    submits rev-key-bravo, receives 409 MODEL_SOURCE_STALE, refreshes to rev-key-charlie, and resets draft.
    const requests: unknown[] = [];
    runtime.server.on("POST", modelSourcePath, ({ body }) => {
      requests.push(body);
      liveSource = {
        ...liveSource,
        byok: {
          ...liveSource.byok,
          config_revision: "rev-key-charlie",
          supports_vision: false,
        },
      };
      return Response.json(
        {
          error: {
            code: "MODEL_SOURCE_STALE",
            message:
              "The Computer's model source changed; refresh and try again",
            request_id: "req-rot-stale",
          },
        },
        { status: 409 },
      );
    });
    fireEvent.click(
      screen.getByRole("switch", { name: "This model supports images" }),
    );
    expect(
      screen.getByRole("switch", { name: "This model supports images" }),
    ).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toMatchObject({
      capability_only: true,
      expected_config_revision: "rev-key-bravo",
    });
    await waitFor(() =>
      expect(
        screen.getByRole("switch", { name: "This model supports images" }),
      ).not.toBeChecked(),
    );
  });

  it("sends explicit capability_only=false and expected_config_revision when switching back to saved BYOK with vision opt-in", async () => {
    let liveSource: ModelSourceStatus = {
      byok: {
        base_url: "https://api.acme.test",
        config_revision: "rev-key-alpha",
        configured: true,
        endpoint: "/chat/completions",
        key_saved: true,
        model_id: "acme/atlas-text",
        path: "/v1",
        protocol: "openai-chat",
        supports_vision: true,
      },
      direct_pi: true,
      mode: "local",
      runtime: "pi",
      runtime_model: "localmodels-lib-iris/iris",
    };
    const { runtime } = await renderModelsInDataRouter({
      source: () => liveSource,
      view: labView(),
    });
    const requests: unknown[] = [];
    runtime.server.on("POST", modelSourcePath, ({ body }) => {
      requests.push(body);
      liveSource = {
        ...liveSource,
        byok: {
          ...liveSource.byok,
          config_revision: "rev-key-bravo",
          supports_vision: false,
        },
      };
      return Response.json(
        {
          error: {
            code: "MODEL_SOURCE_STALE",
            message:
              "The Computer's model source changed; refresh and try again",
            request_id: "req-switchback-stale",
          },
        },
        { status: 409 },
      );
    });

    fireEvent.click(await screen.findByRole("tab", { name: /BYOK/i }));
    const toggle = await screen.findByRole("switch", {
      name: "This model supports images",
    });
    expect(toggle).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Switch" }));
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toMatchObject({
      capability_only: false,
      expected_config_revision: "rev-key-alpha",
      mode: "byok",
      runtime: "pi",
      byok: {
        reuse_saved_key: true,
        supports_vision: true,
      },
    });
    await waitFor(() =>
      expect(
        screen.getByRole("switch", { name: "This model supports images" }),
      ).not.toBeChecked(),
    );
  });

  it("sends explicit reuse_saved_key=false and expected_config_revision when switching back to a saved keyless private endpoint with vision opt-in", async () => {
    let liveSource: ModelSourceStatus = {
      byok: {
        base_url: "http://127.0.0.1:11434",
        config_revision: "rev-keyless-1",
        configured: true,
        endpoint: "/chat/completions",
        key_saved: false,
        model_id: "local-vlm",
        path: "/v1",
        protocol: "openai-chat",
        supports_vision: false,
      },
      direct_pi: true,
      mode: "local",
      runtime: "pi",
      runtime_model: "localmodels-lib-iris/iris",
    };
    const { runtime } = await renderModelsInDataRouter({
      source: () => liveSource,
      view: labView(),
    });
    const requests: unknown[] = [];
    runtime.server.on("POST", modelSourcePath, ({ body }) => {
      requests.push(body);
      liveSource = {
        ...liveSource,
        byok: {
          ...liveSource.byok,
          config_revision: "rev-keyed-2",
          key_saved: true,
          supports_vision: false,
        },
      };
      return Response.json(
        {
          error: {
            code: "MODEL_SOURCE_STALE",
            message:
              "The Computer's model source changed; refresh and try again",
            request_id: "req-keyless-stale",
          },
        },
        { status: 409 },
      );
    });

    fireEvent.click(await screen.findByRole("tab", { name: /BYOK/i }));
    const toggle = await screen.findByRole("switch", {
      name: "This model supports images",
    });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(toggle).toBeChecked();
    fireEvent.click(
      screen.getByRole("button", { name: "Save & Switch to BYOK" }),
    );
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toMatchObject({
      capability_only: false,
      expected_config_revision: "rev-keyless-1",
      mode: "byok",
      runtime: "pi",
      byok: {
        model_id: "local-vlm",
        reuse_saved_key: false,
        supports_vision: true,
      },
    });
    await waitFor(() =>
      expect(
        screen.getByRole("switch", { name: "This model supports images" }),
      ).not.toBeChecked(),
    );
  });

  it("uses applied_config_revision from post-Apply AGENT_HAS_ACTIVE_RUNS on confirm retry while retaining original revision on pre-Apply refusal", async () => {
    const liveSource: ModelSourceStatus = {
      byok: {
        base_url: "https://api.acme.test",
        config_revision: "rev-model-a",
        configured: true,
        endpoint: "/chat/completions",
        key_saved: true,
        model_id: "acme/model-a",
        path: "/v1",
        protocol: "openai-chat",
        supports_vision: false,
      },
      direct_pi: true,
      mode: "byok",
      runtime: "pi",
      runtime_model: "localmodels-byok/acme/model-a",
    };
    const { runtime } = await renderModelsInDataRouter({
      source: () => liveSource,
      view: labView(),
    });
    const requests: unknown[] = [];
    let busyKind: "post-apply" | "pre-apply" = "post-apply";
    runtime.server.on("POST", modelSourcePath, ({ body }) => {
      requests.push(body);
      const req = body as { force_terminate?: boolean };
      if (!req.force_terminate) {
        return Response.json(
          {
            error: {
              ...(busyKind === "post-apply"
                ? { applied_config_revision: "rev-model-b" }
                : {}),
              code: "AGENT_HAS_ACTIVE_RUNS",
              details: [
                {
                  code: "AGENT_HAS_ACTIVE_RUNS",
                  field: "agent",
                  reason: "BusyWorker",
                },
              ],
              message: "busy",
              request_id: `req-${busyKind}`,
            },
          },
          { status: 409 },
        );
      }
      return Response.json({
        computer_id: "computer-1",
        online: true,
        status: {
          ...liveSource,
          byok: {
            ...liveSource.byok,
            config_revision: "rev-model-b",
            model_id: "acme/model-b",
            supports_vision: true,
          },
          runtime_model: "localmodels-byok/acme/model-b",
        },
        terminated_run_count: 1,
        updated_agent_count: 1,
        viewer_is_owner: true,
      });
    });

    fireEvent.click(await screen.findByRole("tab", { name: /BYOK/i }));
    fireEvent.change(await screen.findByLabelText("Model"), {
      target: { value: "acme/model-b" },
    });
    fireEvent.click(
      screen.getByRole("switch", { name: "This model supports images" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("BusyWorker");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Terminate tasks & Switch" }),
    );
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[0]).toMatchObject({
      capability_only: false,
      expected_config_revision: "rev-model-a",
      byok: {
        model_id: "acme/model-b",
        reuse_saved_key: true,
        supports_vision: true,
      },
    });
    expect(requests[1]).toMatchObject({
      capability_only: false,
      expected_config_revision: "rev-model-b",
      force_terminate: true,
      byok: {
        model_id: "acme/model-b",
        reuse_saved_key: true,
        supports_vision: true,
      },
    });

    // 2. Pre-Apply 409 (no applied_config_revision) must retain original revision on retry.
    busyKind = "pre-apply";
    fireEvent.change(await screen.findByLabelText("Model"), {
      target: { value: "acme/model-c" },
    });
    fireEvent.click(
      screen.getByRole("switch", { name: "This model supports images" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog2).getByRole("button", { name: "Terminate tasks & Switch" }),
    );
    await waitFor(() => expect(requests).toHaveLength(4));
    expect(requests[2]).toMatchObject({
      expected_config_revision: "rev-model-b",
      byok: {
        model_id: "acme/model-c",
        reuse_saved_key: true,
        supports_vision: true,
      },
    });
    expect(requests[3]).toMatchObject({
      expected_config_revision: "rev-model-b",
      force_terminate: true,
      byok: {
        model_id: "acme/model-c",
        reuse_saved_key: true,
        supports_vision: true,
      },
    });
  });

  it("binds expected_config_revision on default text-only switch-back from a saved keyless private endpoint and sends reuse_saved_key=false on Test and List Models", async () => {
    let liveSource: ModelSourceStatus = {
      byok: {
        base_url: "http://127.0.0.1:11434",
        config_revision: "rev-keyless-1",
        configured: true,
        endpoint: "/chat/completions",
        key_saved: false,
        model_id: "local-text",
        path: "/v1",
        protocol: "openai-chat",
        supports_vision: false,
      },
      direct_pi: true,
      mode: "local",
      runtime: "pi",
      runtime_model: "localmodels-lib-iris/iris",
    };
    const { runtime } = await renderModelsInDataRouter({
      source: () => liveSource,
      view: labView(),
    });
    const switchRequests: unknown[] = [];
    const testRequests: unknown[] = [];
    const listRequests: unknown[] = [];
    const testPath = `${modelSourcePath}/test`;
    const listPath = `${modelSourcePath}/models`;
    runtime.server.on("POST", testPath, ({ body }) => {
      testRequests.push(body);
      return Response.json({ latency_ms: 5, ok: true });
    });
    runtime.server.on("POST", listPath, ({ body }) => {
      listRequests.push(body);
      return Response.json({
        models: [{ id: "local-text", name: "local-text" }],
      });
    });
    runtime.server.on("POST", modelSourcePath, ({ body }) => {
      switchRequests.push(body);
      liveSource = {
        ...liveSource,
        byok: {
          ...liveSource.byok,
          config_revision: "rev-keyed-2",
          key_saved: true,
          supports_vision: false,
        },
      };
      return Response.json(
        {
          error: {
            code: "MODEL_SOURCE_STALE",
            message:
              "The Computer's model source changed; refresh and try again",
            request_id: "req-keyless-text-only-stale",
          },
        },
        { status: 409 },
      );
    });

    fireEvent.click(await screen.findByRole("tab", { name: /BYOK/i }));
    await screen.findByRole("switch", { name: "This model supports images" });

    // 1. List Models on a keyless draft must send explicit reuse_saved_key: false.
    fireEvent.click(screen.getByRole("button", { name: "List models" }));
    await waitFor(() => expect(listRequests).toHaveLength(1));
    expect(listRequests[0]).toMatchObject({
      base_url: "http://127.0.0.1:11434",
      reuse_saved_key: false,
    });

    // 2. Test Connection on a keyless draft must send explicit reuse_saved_key: false.
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    await waitFor(() => expect(testRequests).toHaveLength(1));
    expect(testRequests[0]).toMatchObject({
      byok: {
        base_url: "http://127.0.0.1:11434",
        model_id: "local-text",
        reuse_saved_key: false,
      },
    });

    // 3. Default text-only Switch (supports_vision: false) from saved keyless
    //    private endpoint must send BOTH reuse_saved_key: false AND expected_config_revision.
    fireEvent.click(screen.getByRole("button", { name: "Switch" }));
    await waitFor(() => expect(switchRequests).toHaveLength(1));
    expect(switchRequests[0]).toMatchObject({
      capability_only: false,
      expected_config_revision: "rev-keyless-1",
      mode: "byok",
      runtime: "pi",
      byok: {
        model_id: "local-text",
        reuse_saved_key: false,
        supports_vision: false,
      },
    });
  });

  it("binds expected_config_revision='unconfigured' on first-time keyless private endpoint setup so a stale tab cannot overwrite another tab's saved key", async () => {
    const liveSource: ModelSourceStatus = {
      byok: {
        config_revision: "unconfigured",
        configured: false,
        key_saved: false,
        supports_vision: false,
      },
      direct_pi: true,
      mode: "local",
      runtime: "pi",
      runtime_model: "localmodels-lib-iris/iris",
    };
    const { runtime } = await renderModelsInDataRouter({
      source: () => liveSource,
      view: labView(),
    });
    const switchRequests: unknown[] = [];
    runtime.server.on("POST", modelSourcePath, ({ body }) => {
      switchRequests.push(body);
      return Response.json(
        {
          error: {
            code: "MODEL_SOURCE_STALE",
            message:
              "The Computer's model source changed; refresh and try again",
            request_id: "req-unconfigured-stale",
          },
        },
        { status: 409 },
      );
    });

    fireEvent.click(await screen.findByRole("tab", { name: /BYOK/i }));
    const urlInput = await screen.findByLabelText(/API URL/i);
    const modelInput = screen.getByPlaceholderText("provider/model-name");
    fireEvent.change(urlInput, {
      target: { value: "http://127.0.0.1:11434/v1/chat/completions" },
    });
    fireEvent.change(modelInput, {
      target: { value: "local-first" },
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Save & Switch to BYOK" }),
    );
    await waitFor(() => expect(switchRequests).toHaveLength(1));
    expect(switchRequests[0]).toMatchObject({
      capability_only: false,
      expected_config_revision: "unconfigured",
      mode: "byok",
      runtime: "pi",
      byok: {
        model_id: "local-first",
        reuse_saved_key: false,
        supports_vision: false,
      },
    });
  });

  it("binds expected_config_revision on cross-origin keyless save from a saved endpoint and preserves concurrent keyed setup on the new origin", async () => {
    let liveSource: ModelSourceStatus = {
      byok: {
        base_url: "http://127.0.0.1:11434",
        config_revision: "rev-origin-a",
        configured: true,
        endpoint: "/chat/completions",
        key_saved: true,
        model_id: "origin-a-model",
        path: "/v1",
        protocol: "openai-chat",
        supports_vision: false,
      },
      direct_pi: true,
      mode: "byok",
      runtime: "pi",
      runtime_model: "localmodels-byok/origin-a-model",
    };
    const { runtime } = await renderModelsInDataRouter({
      source: () => liveSource,
      view: labView(),
    });
    const switchRequests: unknown[] = [];
    let attempt = 0;
    runtime.server.on("POST", modelSourcePath, ({ body }) => {
      attempt += 1;
      switchRequests.push(body);
      if (attempt === 1) {
        // Tab 2 concurrently saved a keyed config for origin B before Tab 1 submitted.
        liveSource = {
          ...liveSource,
          byok: {
            base_url: "http://127.0.0.1:18088",
            config_revision: "rev-origin-b-keyed",
            configured: true,
            endpoint: "/chat/completions",
            key_saved: true,
            model_id: "origin-b-model",
            path: "/v1",
            protocol: "openai-chat",
            supports_vision: false,
          },
          runtime_model: "localmodels-byok/origin-b-model",
        };
        return Response.json(
          {
            error: {
              code: "MODEL_SOURCE_STALE",
              message:
                "The Computer's model source changed; refresh and try again",
              request_id: "req-cross-origin-stale",
            },
          },
          { status: 409 },
        );
      }
      // Control: matching revision on single-tab cross-origin keyless switch succeeds.
      liveSource = {
        ...liveSource,
        byok: {
          base_url: "http://127.0.0.1:18099",
          config_revision: "rev-origin-c-keyless",
          configured: true,
          endpoint: "/chat/completions",
          key_saved: false,
          model_id: "origin-c-model",
          path: "/v1",
          protocol: "openai-chat",
          supports_vision: false,
        },
        runtime_model: "localmodels-byok/origin-c-model",
      };
      return Response.json({
        computer_id: "computer_lab",
        online: true,
        status: liveSource,
        terminated_run_count: 0,
        updated_agent_count: 1,
        viewer_is_owner: true,
      });
    });

    fireEvent.click(await screen.findByRole("tab", { name: /BYOK/i }));
    const urlInput = await screen.findByLabelText(/API URL/i);
    const modelInput = screen.getByPlaceholderText("provider/model-name");

    // 1. Stale Tab 1 changes origin A -> private origin B keyless; must send
    //    expected_config_revision="rev-origin-a" + reuse_saved_key=false.
    fireEvent.change(urlInput, {
      target: { value: "http://127.0.0.1:18088/v1/chat/completions" },
    });
    fireEvent.change(modelInput, {
      target: { value: "origin-b-model" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(switchRequests).toHaveLength(1));
    expect(switchRequests[0]).toMatchObject({
      capability_only: false,
      expected_config_revision: "rev-origin-a",
      mode: "byok",
      runtime: "pi",
      byok: {
        base_url: "http://127.0.0.1:18088",
        model_id: "origin-b-model",
        reuse_saved_key: false,
        supports_vision: false,
      },
    });

    // Wait strictly for origin B's post-409 refreshed saved configuration to
    // settle in the form (saved-key placeholder only appears after origin B's
    // key_saved=true status replaces origin A's draft and clears dirty Save).
    await waitFor(() => {
      expect(screen.getByLabelText(/API key/i)).toHaveAttribute(
        "placeholder",
        "Saved",
      );
      expect(
        screen.queryByRole("button", { name: "Save" }),
      ).not.toBeInTheDocument();
    });

    // 2. Control: single-tab cross-origin keyless save to origin C carries the
    //    fresh revision ("rev-origin-b-keyed") and succeeds.
    fireEvent.change(screen.getByLabelText(/API URL/i), {
      target: { value: "http://127.0.0.1:18099/v1/chat/completions" },
    });
    fireEvent.change(screen.getByPlaceholderText("provider/model-name"), {
      target: { value: "origin-c-model" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(switchRequests).toHaveLength(2));
    expect(switchRequests[1]).toMatchObject({
      capability_only: false,
      expected_config_revision: "rev-origin-b-keyed",
      mode: "byok",
      runtime: "pi",
      byok: {
        base_url: "http://127.0.0.1:18099",
        model_id: "origin-c-model",
        reuse_saved_key: false,
        supports_vision: false,
      },
    });
  });
});
