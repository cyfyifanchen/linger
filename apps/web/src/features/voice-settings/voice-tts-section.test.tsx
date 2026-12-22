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
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubEventSync } from "@/features/rooms/event-sync";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalTtsModel,
  TeamHubLocalTtsView,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { VoiceSettingsPage } from "./voice-settings-page";
import {
  formatTtsVoiceLabel,
  resolveSelectedTtsModel,
  sortLocalTtsVoices,
} from "./voice-tts-copy";
import { VoiceTtsModelRow } from "./voice-tts-model-row";

const tenantId = "tenant-northstar";
const computerId = "comp-studio";
const voiceSettingsPath = "/v0/tenants/{tenantId}/voice-settings";
const voicePolicyPath = "/v0/tenants/{tenantId}/voice-media-policy";
const localTtsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts";
const localTtsActionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/actions";
const localTtsSynthesizePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/synthesize";

function kokoroModel(
  overrides: Partial<TeamHubLocalTtsModel> = {},
): TeamHubLocalTtsModel {
  return {
    active: true,
    default_voice: "af_heart",
    disk_size_bytes: 135_251_465,
    engine: "onnxruntime",
    gpu_supported: false,
    id: "kokoro-v1.0-int8",
    language_count: 2,
    languages: ["zh", "en"],
    license: "Apache-2.0",
    license_url: "https://www.apache.org/licenses/LICENSE-2.0",
    name: "Kokoro v1.0 INT8",
    opt_in_only: false,
    ram_estimate_bytes: 1_342_177_280,
    sample_rate: 24_000,
    state: "idle",
    streaming: false,
    supports_clone: false,
    voice_count: 20,
    voices: [
      { gender: "female", id: "af_heart", language: "en", name: "Heart" },
      { gender: "female", id: "zf_xiaoxiao", language: "zh", name: "Xiaoxiao" },
      { gender: "male", id: "zm_yunxi", language: "zh", name: "Yunxi" },
    ],
    vram_estimate_bytes: 0,
    ...overrides,
  };
}

function mossTtsModel(
  overrides: Partial<TeamHubLocalTtsModel> = {},
): TeamHubLocalTtsModel {
  return {
    active: false,
    commercial_notice:
      "MOSS-TTS-Nano-100M requires reviewing its license terms before downloading.",
    default_voice: "Junhao",
    disk_size_bytes: 716_558_907,
    engine: "onnxruntime",
    gpu_supported: false,
    id: "moss-tts-nano-100m",
    language_count: 2,
    languages: ["zh", "en"],
    license: "MOSS-TTS-Nano-License",
    license_url: "https://huggingface.co/OpenMOSS-Team/MOSS-TTS-Nano-100M",
    name: "MOSS-TTS-Nano-100M (ONNX)",
    opt_in_only: true,
    ram_estimate_bytes: 1_610_612_736,
    sample_rate: 48_000,
    state: "absent",
    streaming: true,
    supports_clone: false,
    voice_count: 15,
    voices: [
      { gender: "male", id: "Junhao", language: "zh", name: "Junhao" },
      { gender: "male", id: "Zhiming", language: "zh", name: "Zhiming" },
      { gender: "female", id: "Ava", language: "en", name: "Ava" },
    ],
    vram_estimate_bytes: 0,
    ...overrides,
  };
}

function qwenTts06bModel(
  overrides: Partial<TeamHubLocalTtsModel> = {},
): TeamHubLocalTtsModel {
  return {
    active: false,
    default_voice: "vivian",
    disk_size_bytes: 1_213_328_261,
    engine: "speech.cpp",
    gpu_supported: true,
    id: "qwen3-tts-0.6b-customvoice",
    language_count: 10,
    languages: ["zh", "en", "ja", "ko"],
    license: "Apache-2.0",
    license_url: "https://www.apache.org/licenses/LICENSE-2.0",
    name: "Qwen3-TTS 0.6B",
    opt_in_only: false,
    ram_estimate_bytes: 1_500_000_000,
    sample_rate: 24_000,
    state: "absent",
    streaming: true,
    supports_clone: false,
    voice_count: 9,
    voices: [
      { gender: "female", id: "vivian", language: "zh", name: "Vivian" },
      { gender: "female", id: "serena", language: "zh", name: "Serena" },
      { gender: "male", id: "ryan", language: "en", name: "Ryan" },
    ],
    vram_estimate_bytes: 1_213_328_261,
    ...overrides,
  };
}

function qwenTts17bModel(
  overrides: Partial<TeamHubLocalTtsModel> = {},
): TeamHubLocalTtsModel {
  return {
    ...qwenTts06bModel(),
    disk_size_bytes: 2_287_070_085,
    id: "qwen3-tts-1.7b-customvoice",
    name: "Qwen3-TTS 1.7B",
    ram_estimate_bytes: 2_600_000_000,
    vram_estimate_bytes: 2_287_070_085,
    ...overrides,
  };
}

function ttsView(
  overrides: Partial<TeamHubLocalTtsView> = {},
): TeamHubLocalTtsView {
  return {
    available: true,
    computer: {
      computer_id: computerId,
      display_name: "Studio Mac",
      status: "online",
    },
    config: {
      keep_loaded_seconds: 600,
      language: "auto",
      model_id: "kokoro-v1.0-int8",
      response_format: "wav",
      speed: 1,
      use_gpu: false,
      voice: "af_heart",
    },
    models: [
      kokoroModel(),
      mossTtsModel(),
      qwenTts06bModel(),
      qwenTts17bModel(),
    ],
    observed_at: "2026-12-01T12:00:00Z",
    runtime: {
      active_model: "kokoro-v1.0-int8",
      active_sessions: 0,
      default_voice: "af_heart",
      effective_device: "cpu",
      engine: "onnxruntime",
      keep_loaded_seconds: 600,
      ram_used_bytes: 390_000_000,
      requested_device: "cpu",
      running: true,
      state: "loaded",
      vram_used_bytes: 0,
    },
    tool_version: "0.1.0.dev70",
    viewer_is_owner: true,
    ...overrides,
  };
}

function setupTtsFixture(options?: {
  settings?: Partial<TeamHubVoiceSettings>;
  view?: Partial<TeamHubLocalTtsView>;
}) {
  const runtime = createTestTeamHubRuntime();
  const template = runtime.seed.localComputers[0]!;
  const view = ttsView(options?.view);
  runtime.seed.localComputers = [
    {
      ...template,
      computer_id: view.computer.computer_id,
      display_name: view.computer.display_name,
      status: view.computer.status,
    },
  ];

  const fixture = {
    actions: [] as unknown[],
    runtime,
    settings: {
      keep_loaded_seconds: 900,
      language: "auto",
      local_computer_id: view.computer.computer_id,
      silence_timeout_seconds: 0,
      speech_provider: "local" as const,
      tts_auto_read_reply: false,
      tts_coexist_policy: "yield_to_llm" as const,
      tts_engine: "local" as const,
      tts_model_id: "kokoro-v1.0-int8",
      tts_show_read_button: true,
      tts_speed: 1,
      tts_voice: "af_heart",
      tts_volume: 100,
      use_gpu: true,
      ...options?.settings,
    } satisfies TeamHubVoiceSettings,
    settingsUpdates: [] as unknown[],
    synthesizeRequests: [] as unknown[],
    view,
  };

  runtime.server
    .on("GET", voicePolicyPath, () => ({
      active_speech_provider: "local",
      local_speech_available: true,
      local_speech_enabled: true,
      local_speech_ready: true,
      soniox_key: { can_save: true, source: "none" },
      voice_available: true,
      voice_media_supported: true,
    }))
    .on("GET", voiceSettingsPath, () => fixture.settings)
    .on("PUT", voiceSettingsPath, ({ body }) => {
      fixture.settingsUpdates.push(body);
      fixture.settings = {
        ...fixture.settings,
        ...(body as Partial<TeamHubVoiceSettings>),
      };
      return fixture.settings;
    })
    .on("GET", localTtsPath, () => fixture.view)
    .on("POST", localTtsActionPath, ({ body }) => {
      fixture.actions.push(body);
      const parsed = body as { action: string; model_id?: string };
      return Response.json(
        {
          action: parsed.action,
          computer_id: fixture.view.computer.computer_id,
          model_id: parsed.model_id,
        },
        { status: 202 },
      );
    })
    .on("POST", localTtsSynthesizePath, ({ body }) => {
      fixture.synthesizeRequests.push(body);
      return {
        audio_wav_base64: btoa("RIFF\x24\x00\x00\x00WAVEfmt "),
        content_type: "audio/wav",
        duration_seconds: 0.8,
        effective_device: "cpu" as const,
        model: "kokoro-v1.0-int8",
        requested_device: "cpu" as const,
        sample_rate: 24_000,
        voice: "af_heart",
      };
    });

  return fixture;
}

function renderPage(fixture: ReturnType<typeof setupTtsFixture>) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={fixture.runtime}>
        <TeamHubEventSync />
        <MemoryRouter initialEntries={[`/t/${tenantId}/settings/voice`]}>
          <Routes>
            <Route
              element={<VoiceSettingsPage />}
              path="/t/:tenantId/settings/voice"
            />
            <Route
              element={<div>Computers page</div>}
              path="/t/:tenantId/settings/computers"
            />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function ttsRow(container: HTMLElement, modelId: string): HTMLElement {
  const row = container.querySelector(`[data-tts-model="${modelId}"]`);
  if (!(row instanceof HTMLElement)) throw new Error(`no row ${modelId}`);
  return row;
}

async function findTtsRow(
  container: HTMLElement,
  modelId: string,
): Promise<HTMLElement> {
  return waitFor(() => ttsRow(container, modelId));
}

describe("VoiceTtsSection inside VoiceSettingsPage", () => {
  it("lists local TTS models with MOSS first and omits System speech", async () => {
    const fixture = setupTtsFixture({
      view: {
        models: [
          kokoroModel({ state: "idle" }),
          mossTtsModel({ state: "loaded" }),
          qwenTts06bModel({ state: "downloading" }),
          qwenTts17bModel({ state: "absent" }),
        ],
      },
    });
    renderPage(fixture);
    const section = await screen.findByRole("region", {
      name: "Text to speech",
    });
    await findTtsRow(section, "kokoro-v1.0-int8");
    expect(
      Array.from(section.querySelectorAll("[data-tts-model]")).map((row) =>
        row.getAttribute("data-tts-model"),
      ),
    ).toEqual([
      "moss-tts-nano-100m",
      "kokoro-v1.0-int8",
      "qwen3-tts-0.6b-customvoice",
      "qwen3-tts-1.7b-customvoice",
    ]);
    expect(
      within(section).queryByRole("radio", { name: "System speech" }),
    ).toBeNull();
    const kokoroRow = section.querySelector(
      '[data-tts-model="kokoro-v1.0-int8"]',
    ) as HTMLElement;
    expect(within(kokoroRow).getByText("In use")).toBeInTheDocument();
    const mossRow = ttsRow(section, "moss-tts-nano-100m");
    expect(
      within(mossRow).queryByRole("button", { name: /details$/u }),
    ).toBeNull();
    expect(
      within(mossRow).getByRole("button", { name: "Delete Standard" }),
    ).toBeInTheDocument();
    expect(within(mossRow).queryByText(/ONNX/u)).toBeNull();
  });

  it("does not select another installed TTS model when the saved model ID is absent from the Computer catalog", async () => {
    const installedMoss = mossTtsModel({ active: true, state: "idle" });
    expect(
      resolveSelectedTtsModel([installedMoss], "kokoro-v1.0-int8"),
    ).toBeUndefined();
    expect(resolveSelectedTtsModel([installedMoss], null)?.id).toBe(
      "moss-tts-nano-100m",
    );

    const fixture = setupTtsFixture({
      settings: {
        tts_engine: "local",
        tts_model_id: "kokoro-v1.0-int8",
        tts_voice: null,
      },
      view: {
        models: [installedMoss],
        runtime: undefined,
      },
    });
    renderPage(fixture);

    const section = await screen.findByRole("region", {
      name: "Text to speech",
    });
    expect(
      within(section).getByRole("combobox", { name: "Voice" }),
    ).toBeDisabled();
    expect(
      within(section).getByRole("button", { name: "Preview" }),
    ).toBeDisabled();

    const modal = section;
    const mossArticle = await findTtsRow(modal, "moss-tts-nano-100m");
    expect(within(mossArticle).queryByText("In use")).toBeNull();

    fireEvent.click(within(mossArticle).getByRole("radio"));
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        tts_engine: "local",
        tts_model_id: "moss-tts-nano-100m",
        tts_voice: "Ava",
      }),
    );
  });

  it("renders the local TTS model list without System speech, and plays inline preview", async () => {
    const createObjectURL = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:tts-preview");
    const revokeObjectURL = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});
    const audioInstances: Array<{
      onended: (() => void) | null;
      pause: ReturnType<typeof vi.fn>;
      play: ReturnType<typeof vi.fn>;
      playbackRate: number;
      src: string;
      volume: number;
    }> = [];
    vi.stubGlobal(
      "Audio",
      class FakeAudio {
        onended: (() => void) | null = null;
        onerror: (() => void) | null = null;
        pause = vi.fn();
        play = vi.fn(() => {
          queueMicrotask(() => this.onended?.());
          return Promise.resolve();
        });
        playbackRate = 1;
        src: string;
        volume = 1;
        constructor(src = "") {
          this.src = src;
          audioInstances.push(this);
        }
      },
    );

    const fixture = setupTtsFixture();
    renderPage(fixture);

    const section = await screen.findByRole("region", {
      name: "Text to speech",
    });

    await findTtsRow(section, "kokoro-v1.0-int8");
    expect(
      within(section).queryByRole("switch", { name: "Read-aloud button" }),
    ).toBeNull();
    expect(
      within(section).queryByRole("switch", { name: "Auto-read replies" }),
    ).toBeNull();
    expect(
      within(section).queryByRole("combobox", { name: "TTS engine" }),
    ).toBeNull();
    expect(
      within(section).queryByRole("combobox", {
        name: "Keep chat model loaded",
      }),
    ).toBeNull();
    expect(
      within(section).queryByRole("slider", { name: "Volume" }),
    ).toBeNull();

    expect(within(section).queryByRole("slider", { name: "Speed" })).toBeNull();

    // Visiting Voice Settings silently pre-warms the selected idle local model
    await waitFor(() =>
      expect(fixture.actions).toContainEqual(
        expect.objectContaining({
          action: "load",
          model_id: "kokoro-v1.0-int8",
        }),
      ),
    );

    // Inline Preview beside Voice plays the bundled static MP3 at once
    fireEvent.click(within(section).getByRole("button", { name: "Preview" }));
    await waitFor(() => expect(audioInstances).toHaveLength(1));
    expect(audioInstances[0]?.src).toBe(
      "/voice-previews/kokoro-v1.0-int8/af_heart.mp3",
    );
    expect(audioInstances[0]?.playbackRate).toBeCloseTo(1);
    expect(audioInstances[0]?.volume).toBeCloseTo(1);
    expect(fixture.synthesizeRequests).toHaveLength(0);
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(revokeObjectURL).not.toHaveBeenCalled();

    // Every local model is offered by its capability, never its name, with no System speech row.
    const radios = within(section)
      .getAllByRole("radio")
      .map((radio) => radio.getAttribute("aria-label"));
    expect(radios).toEqual([
      "Standard",
      "Tiny",
      "Multilingual",
      "Multilingual · Best quality",
    ]);
    for (const radio of within(section).getAllByRole("radio")) {
      expect(radio).not.toHaveTextContent(/Kokoro|MOSS|Qwen/u);
    }
    const kokoroArticle = ttsRow(section, "kokoro-v1.0-int8");
    expect(
      within(kokoroArticle).getByRole("radio", { name: "Tiny" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      within(kokoroArticle).getByText("English and Chinese · 129 MB"),
    ).toBeInTheDocument();

    // Downloaded models expose Delete directly at the row's end with no details drawer.
    expect(
      within(kokoroArticle).queryByRole("button", { name: /details$/u }),
    ).toBeNull();
    expect(
      within(kokoroArticle).getByRole("button", {
        name: "Delete Tiny",
      }),
    ).toBeInTheDocument();
    expect(within(kokoroArticle).queryByRole("link")).toBeNull();
    vi.unstubAllGlobals();
  });

  it("handles direct MOSS download, live progress + cancel, direct GPU download, remove confirmation, and zero-cloning preset defaults inline", async () => {
    const fixture = setupTtsFixture({
      settings: {
        tts_model_id: "moss-tts-nano-100m",
        tts_voice: "Junhao",
      },
    });
    renderPage(fixture);

    const section = await screen.findByRole("region", {
      name: "Text to speech",
    });
    expect(within(section).queryByText(/GB 45438-2025/u)).toBeNull();

    const modal = section;
    const mossArticle = await findTtsRow(modal, "moss-tts-nano-100m");
    expect(
      within(mossArticle).getByText("English and Chinese · 683 MB"),
    ).toBeInTheDocument();

    // Download MOSS starts directly without a pre-download license modal
    fireEvent.click(
      within(modal).getByRole("button", {
        name: "Download Standard",
      }),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "download",
        include_gpu_engine: false,
        model_id: "moss-tts-nano-100m",
      }),
    );

    // After 202 Accepted (before the Computer reports state: "downloading"),
    // the row must hold its Downloading state without flashing back to Download.
    expect(
      within(mossArticle).getByRole("progressbar", {
        name: "Standard download progress",
      }),
    ).toBeInTheDocument();
    expect(
      within(mossArticle).queryByRole("button", {
        name: "Download Standard",
      }),
    ).toBeNull();

    // Live local-tts SSE invalidation shows progressbar and Cancel
    fixture.view = ttsView({
      models: [
        kokoroModel(),
        mossTtsModel({
          download: {
            bytes_per_second: 10_485_760,
            done_bytes: 358_279_454,
            step: "download",
            total_bytes: 716_558_907,
          },
          state: "downloading",
        }),
        qwenTts06bModel(),
        qwenTts17bModel(),
      ],
      observed_at: "2026-12-01T12:00:05Z",
    });
    act(() => {
      fixture.runtime.events.emitSignal({
        hint: {
          id: computerId,
          resource: "local-tts",
          tenant_id: tenantId,
        },
        type: "resource.invalidated",
      });
    });

    const progress = await within(modal).findByRole("progressbar", {
      name: "Standard download progress",
    });
    await waitFor(() =>
      expect(progress).toHaveAttribute("aria-valuenow", "50"),
    );
    const mossRadio = within(mossArticle).getByRole("radio");
    expect(mossRadio).toHaveTextContent(/Downloading · 50%/);
    expect(mossRadio).not.toHaveTextContent(/MB\/s|Hugging Face|left/);

    fireEvent.click(
      within(modal).getByRole("button", {
        name: "Cancel Standard",
      }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "cancel",
        model_id: "moss-tts-nano-100m",
      }),
    );

    // Direct download for Qwen3-TTS 0.6B (Apache-2.0, opt_in_only: false)
    fireEvent.click(
      within(modal).getByRole("button", {
        name: "Download Multilingual",
      }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "download",
        include_gpu_engine: true,
        model_id: "qwen3-tts-0.6b-customvoice",
      }),
    );

    // Delete Kokoro (downloaded) directly from the row with confirmation dialog
    const removeButton = await within(modal).findByRole("button", {
      name: "Delete Tiny",
    });
    expect(removeButton).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(removeButton);

    const deleteDialog = await screen.findByRole("dialog", {
      name: "Delete text-to-speech model?",
    });
    expect(
      within(deleteDialog).getByText("Delete text-to-speech model?"),
    ).toBeInTheDocument();
    fireEvent.click(
      within(deleteDialog).getByRole("button", { name: "Delete" }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "remove",
        model_id: "kokoro-v1.0-int8",
      }),
    );
  });

  it("shows GB 45438-2025 notice only when a voice declares is_clone", async () => {
    const fixture = setupTtsFixture({
      settings: {
        tts_model_id: "qwen3-tts-0.6b-customvoice",
        tts_voice: "clone_custom_1",
      },
      view: {
        models: [
          kokoroModel(),
          qwenTts06bModel({
            voices: [
              {
                gender: "female",
                id: "vivian",
                language: "zh",
                name: "Vivian",
              },
              {
                gender: "custom",
                id: "clone_custom_1",
                is_clone: true,
                language: "zh",
                name: "Custom Reference",
              },
            ],
          }),
        ],
      },
    });
    renderPage(fixture);

    const section = await screen.findByRole("region", {
      name: "Text to speech",
    });
    expect(
      await within(section).findByText(/GB 45438-2025/u),
    ).toBeInTheDocument();
  });

  it.each(["TOOL_NOT_INSTALLED", undefined, "FUTURE_REASON"] as const)(
    "links the setup message to Models on this Computer for %s",
    async (code) => {
      renderPage(
        setupTtsFixture({
          view: {
            available: false,
            models: [],
            reason: code
              ? { code: code as "TOOL_NOT_INSTALLED", detail: "Missing" }
              : undefined,
            runtime: undefined,
          },
        }),
      );
      expect(
        await screen.findByRole("link", { name: "Settings → Models" }),
      ).toHaveAttribute(
        "href",
        `/t/${tenantId}/settings/models?computer=${computerId}&tab=local`,
      );
    },
  );

  it("degrades gracefully for older localmodels kits without offering System speech", async () => {
    const fixture = setupTtsFixture({
      view: {
        available: false,
        models: [],
        reason: {
          code: "TTS_UNSUPPORTED",
          detail: "localmodels 0.1.0.dev65 does not include tts yet",
        },
        runtime: undefined,
      },
    });
    renderPage(fixture);

    const section = await screen.findByRole("region", {
      name: "Text to speech",
    });
    expect(
      await within(section).findByText("Local TTS requires a newer kit"),
    ).toBeInTheDocument();
    expect(
      within(section).getByRole("link", { name: "Settings → Computers" }),
    ).toHaveAttribute("href", `/t/${tenantId}/settings/computers`);
    expect(
      within(section).queryByRole("radio", { name: "System speech" }),
    ).toBeNull();
    expect(
      within(section).getByRole("button", { name: "Preview" }),
    ).toBeDisabled();
  });

  it("exposes Refresh when local TTS is unavailable, surfaces idle runtime errors, and switches cleanly between local models", async () => {
    const refreshCalls: number[] = [];
    const fixture = setupTtsFixture({
      settings: {
        tts_model_id: "kokoro-v1.0-int8",
        tts_voice: "af_heart",
      },
      view: {
        available: false,
        models: [],
        reason: {
          code: "NOT_REPORTED",
          detail: "waiting for first status report",
        },
        runtime: undefined,
      },
    });
    fixture.runtime.server.on("POST", localTtsPath, () => {
      refreshCalls.push(1);
      return Response.json(
        { computer_id: computerId, refreshed: true },
        { status: 202 },
      );
    });
    renderPage(fixture);

    const section = await screen.findByRole("region", {
      name: "Text to speech",
    });
    const modal = section;
    const noticeRefreshButton = await within(modal).findByRole("button", {
      name: "Refresh",
    });
    fireEvent.click(noticeRefreshButton);
    await waitFor(() => expect(refreshCalls).toHaveLength(1));

    // Transition to available with an idle model carrying a load/runtime error
    // plus a second downloaded model with no default voice.
    fixture.view = ttsView({
      models: [
        kokoroModel({
          error: {
            code: "LOAD_FAILED",
            message: "ONNX runtime DLL failed to initialize",
          },
          state: "idle",
        }),
        mossTtsModel({
          default_voice: undefined,
          state: "idle",
          voices: [],
        }),
      ],
      observed_at: "2026-12-01T12:00:10Z",
      runtime: {
        active_model: "kokoro-v1.0-int8",
        active_sessions: 0,
        default_voice: "af_heart",
        effective_device: "cpu",
        engine: "onnxruntime",
        keep_loaded_seconds: 600,
        ram_used_bytes: 0,
        requested_device: "cpu",
        running: false,
        state: "error",
        vram_used_bytes: 0,
      },
    });
    act(() => {
      fixture.runtime.events.emitSignal({
        hint: { id: computerId, resource: "local-tts", tenant_id: tenantId },
        type: "resource.invalidated",
      });
    });

    // The error surfaces even though model.state === "idle".
    expect(
      await within(modal).findByText("Failed to load"),
    ).toBeInTheDocument();
    expect(within(modal).getByRole("alert")).toHaveTextContent(
      "ONNX runtime DLL failed to initialize",
    );

    // Clicking Use on a downloaded model with no default voice switches to local and clears tts_voice: null.
    fireEvent.click(within(modal).getByRole("radio", { name: "Standard" }));
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        tts_engine: "local",
        tts_model_id: "moss-tts-nano-100m",
        tts_voice: null,
      }),
    );
  });

  it("renders TTS fallback notice once, stops active preview on voice switch, and lets legacy system-engine rows switch back to local via voice selection", async () => {
    const pauseSpy = vi.fn();
    vi.stubGlobal(
      "Audio",
      class HangingPreviewAudio {
        onended: (() => void) | null = null;
        onerror: (() => void) | null = null;
        pause = pauseSpy;
        play = vi.fn(() => Promise.resolve());
        playbackRate = 1;
        volume = 1;
      },
    );

    const fixture = setupTtsFixture({
      settings: {
        tts_engine: "local",
        tts_model_id: "kokoro-v1.0-int8",
        tts_voice: "af_heart",
      },
      view: {
        runtime: {
          ...ttsView().runtime!,
          active_model: "kokoro-v1.0-int8",
          fallback_reason: "yielded_to_stt",
        },
      },
    });
    renderPage(fixture);

    const section = await screen.findByRole("region", {
      name: "Text to speech",
    });
    await findTtsRow(section, "kokoro-v1.0-int8");

    // Fallback notice must render exactly once (not duplicated inside VoiceTtsModelRow).
    expect(
      within(section).getAllByText(
        "Text-to-speech yielded GPU memory to active speech recognition and is running on CPU.",
      ),
    ).toHaveLength(1);

    // Start preview, then switch voice -> active preview must stop immediately.
    fireEvent.click(within(section).getByRole("button", { name: "Preview" }));
    expect(
      await within(section).findByRole("button", { name: "Stop" }),
    ).toBeInTheDocument();

    fireEvent.click(within(section).getByRole("combobox", { name: "Voice" }));
    fireEvent.click(await screen.findByRole("option", { name: "Yunxi" }));
    expect(pauseSpy).toHaveBeenCalled();
    expect(
      await within(section).findByRole("button", { name: "Preview" }),
    ).toBeInTheDocument();
    vi.unstubAllGlobals();

    // A saved legacy tts_engine: "system" row never triggers idle local pre-warming
    // and switching a local voice activates tts_engine: "local" cleanly.
    cleanup();
    const systemFixture = setupTtsFixture({
      settings: {
        tts_engine: "system",
        tts_model_id: "kokoro-v1.0-int8",
        tts_voice: null,
      },
      view: {
        models: [kokoroModel({ state: "idle" })],
      },
    });
    renderPage(systemFixture);
    const systemSection = await screen.findByRole("region", {
      name: "Text to speech",
    });
    await findTtsRow(systemSection, "kokoro-v1.0-int8");
    expect(systemFixture.actions).not.toContainEqual(
      expect.objectContaining({ action: "load" }),
    );
    fireEvent.click(
      within(systemSection).getByRole("combobox", { name: "Voice" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "Yunxi" }));
    await waitFor(() =>
      expect(systemFixture.settingsUpdates).toContainEqual({
        tts_engine: "local",
        tts_model_id: "kokoro-v1.0-int8",
        tts_voice: "zm_yunxi",
      }),
    );
  });

  it("synthesizes live WAV preview for voices without a bundled static sample", async () => {
    const createObjectURL = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:tts-live-preview");
    const revokeObjectURL = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});
    const audioInstances: Array<{
      onended: (() => void) | null;
      src: string;
    }> = [];
    vi.stubGlobal(
      "Audio",
      class FakeAudio {
        onended: (() => void) | null = null;
        onerror: (() => void) | null = null;
        pause = vi.fn();
        play = vi.fn(() => {
          queueMicrotask(() => this.onended?.());
          return Promise.resolve();
        });
        playbackRate = 1;
        src: string;
        volume = 1;
        constructor(src = "") {
          this.src = src;
          audioInstances.push(this);
        }
      },
    );

    const fixture = setupTtsFixture({
      settings: {
        tts_model_id: "kokoro-v1.0-int8",
        tts_voice: "custom_clone_voice",
      },
      view: ttsView({
        models: [
          kokoroModel({
            state: "loaded",
            voices: [
              {
                id: "custom_clone_voice",
                language: "en-US",
                name: "Custom Clone",
              },
            ],
          }),
        ],
      }),
    });
    renderPage(fixture);

    const section = await screen.findByRole("region", {
      name: "Text to speech",
    });
    const previewButton = within(section).getByRole("button", {
      name: "Preview",
    });
    await waitFor(() => expect(previewButton).not.toBeDisabled());
    fireEvent.click(previewButton);
    await waitFor(() =>
      expect(fixture.synthesizeRequests).toContainEqual(
        expect.objectContaining({
          model_id: "kokoro-v1.0-int8",
          voice: "custom_clone_voice",
        }),
      ),
    );
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledTimes(1));
    expect(audioInstances[0]?.src).toBe("blob:tts-live-preview");
    // Already-loaded model should not receive a redundant silent load action.
    expect(fixture.actions).not.toContainEqual(
      expect.objectContaining({ action: "load" }),
    );
    vi.unstubAllGlobals();
  });

  it("keeps TTS download progress monotonic across multi-file verify drops and isolates concurrent model actions", async () => {
    const MB = 1024 * 1024;
    const total = 683 * MB;
    const fixture = setupTtsFixture({
      view: ttsView({
        models: [
          kokoroModel({ state: "absent" }),
          mossTtsModel({
            download: {
              bytes_per_second: 9 * MB,
              done_bytes: 39 * MB,
              source: "modelscope",
              step: "download",
              total_bytes: total,
            },
            state: "downloading",
          }),
          qwenTts06bModel(),
          qwenTts17bModel(),
        ],
        observed_at: "2026-12-08T12:00:00Z",
      }),
    });
    renderPage(fixture);

    const section = await screen.findByRole("region", {
      name: "Text to speech",
    });

    const mossArticle = await waitFor(() => {
      const el = section.querySelector<HTMLElement>(
        '[data-tts-model="moss-tts-nano-100m"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    const kokoroArticle = section.querySelector<HTMLElement>(
      '[data-tts-model="kokoro-v1.0-int8"]',
    )!;

    expect(within(mossArticle).getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "6",
    );

    // Mid-download verify drops to 8 MiB with huggingface source: bar must hold 6% in verify step.
    fixture.view = ttsView({
      models: [
        kokoroModel({ state: "absent" }),
        mossTtsModel({
          download: {
            bytes_per_second: 0,
            done_bytes: 8 * MB,
            source: "huggingface",
            step: "verify",
            total_bytes: total,
          },
          state: "downloading",
        }),
        qwenTts06bModel(),
        qwenTts17bModel(),
      ],
      observed_at: "2026-12-08T12:00:02Z",
    });
    act(() => {
      fixture.runtime.events.emitSignal({
        hint: {
          id: computerId,
          resource: "local-tts",
          tenant_id: tenantId,
        },
        type: "resource.invalidated",
      });
    });

    await waitFor(() =>
      expect(
        mossArticle.querySelector('[data-download-step="verify"]'),
      ).not.toBeNull(),
    );
    expect(within(mossArticle).getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "6",
    );

    // Starting Kokoro download while cancelling MOSS keeps each row's own pending state isolated.
    fireEvent.click(
      within(kokoroArticle).getByRole("button", { name: /^Download/ }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "download",
        include_gpu_engine: false,
        model_id: "kokoro-v1.0-int8",
      }),
    );
    expect(within(kokoroArticle).getByRole("progressbar")).toBeInTheDocument();

    fireEvent.click(
      within(mossArticle).getByRole("button", { name: /^Cancel/ }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "cancel",
        model_id: "moss-tts-nano-100m",
      }),
    );
    // MOSS cancelling must not clear Kokoro's accepted Downloading state.
    expect(within(kokoroArticle).getByRole("progressbar")).toBeInTheDocument();
  });

  it("resets TTS high-water progress when computerId changes without unmounting", () => {
    const MB = 1024 * 1024;
    const total = 683 * MB;
    const modelAt = (doneMb: number) =>
      mossTtsModel({
        download: {
          bytes_per_second: 10 * MB,
          done_bytes: doneMb * MB,
          source: "modelscope",
          step: "download",
          total_bytes: total,
        },
        state: "downloading",
      });
    const baseProps = {
      canAct: true,
      canRefresh: true,
      computerOffline: false,
      isError: false,
      isLoading: false,
      localEngineActive: true,
      localSpeech: true,
      onCancel: vi.fn(),
      onDownload: vi.fn(),
      onRefresh: vi.fn(),
      onRemoveRequest: vi.fn(),
      onRetryQuery: vi.fn(),
      onSelectModel: vi.fn(),
      refreshing: false,
      savingSettings: false,
      tenantId,
    };

    const { rerender } = render(
      <MemoryRouter>
        <VoiceTtsModelRow
          {...baseProps}
          computerId="comp-a"
          models={[modelAt(546)]}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "80",
    );

    // Switching to another Computer with the same model ID at 12% must not clamp to 80%.
    rerender(
      <MemoryRouter>
        <VoiceTtsModelRow
          {...baseProps}
          computerId="comp-b"
          models={[modelAt(82)]}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "12",
    );
  });

  it("displays MOSS Japanese voice Mei as Yuki and places Japanese voices between English and Chinese", () => {
    const raw = [
      { id: "Ava", language: "en", name: "Ava" },
      { id: "Peter", language: "en", name: "Peter" },
      { id: "Xiaoyu", language: "zh", name: "Xiaoyu" },
      { id: "Yuewen", language: "zh", name: "Yuewen" },
      { id: "Mei", language: "ja", name: "Mei" },
    ];
    const sorted = sortLocalTtsVoices(raw);
    expect(sorted.map((voice) => voice.id)).toEqual([
      "Ava",
      "Peter",
      "Mei",
      "Xiaoyu",
      "Yuewen",
    ]);
    expect(sorted.map((voice) => formatTtsVoiceLabel(voice))).toEqual([
      "Ava",
      "Peter",
      "Yuki",
      "Xiaoyu",
      "Yuewen",
    ]);
  });
});
