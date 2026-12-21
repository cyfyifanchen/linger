// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import { setLanguage } from "@/i18n/language";
import {
  composerMicrophoneLease,
  tryAcquireVoicePublisherLease,
} from "@/features/rooms/voice-control/voice-publisher-lease";
import {
  TeamHubTestServer,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";
import {
  openVoiceLive,
  voiceLiveReplyTrack,
  voiceLiveTopic,
} from "./voice-live-transport";

type Listener = (...args: unknown[]) => void;

const media = vi.hoisted(() => ({
  room: undefined as
    | undefined
    | {
        listeners: Map<string, Listener>;
        remoteParticipants: Map<string, unknown>;
      },
  mute: vi.fn(async () => undefined),
  unmute: vi.fn(async () => undefined),
  stop: vi.fn(),
  publishData: vi.fn(async () => undefined),
  micStats: vi.fn(async (): Promise<unknown> => undefined),
  disconnect: vi.fn(async () => undefined),
  createLocalAudioTrack: vi.fn(async (_options?: unknown) => ({
    mute: media.mute,
    unmute: media.unmute,
    stop: media.stop,
    mediaStreamTrack: new EventTarget(),
    getRTCStatsReport: media.micStats,
  })),
  present: [] as Array<{
    identity: string;
    trackPublications: Map<string, unknown>;
    isAgent?: boolean;
    attributes?: Record<string, string>;
  }>,
}));
vi.mock("livekit-client", () => ({
  RoomEvent: {
    ActiveSpeakersChanged: "active-speakers",
    TrackPublished: "published",
    TrackSubscribed: "subscribed",
    DataReceived: "data",
    Disconnected: "disconnected",
    MediaDevicesError: "media-error",
    ParticipantDisconnected: "left",
    ParticipantAttributesChanged: "attributes",
  },
  Track: { Source: { Microphone: "microphone" } },
  createLocalAudioTrack: (options?: unknown) =>
    media.createLocalAudioTrack(options),
  Room: class {
    listeners = new Map<string, Listener>();
    remoteParticipants = new Map(
      media.present.map((participant) => [participant.identity, participant]),
    );
    localParticipant = {
      publishTrack: async () => ({ trackSid: "mic" }),
      unpublishTrack: async () => undefined,
      publishData: media.publishData,
    };
    constructor() {
      media.room = this;
    }
    on(name: string, listener: Listener) {
      this.listeners.set(name, listener);
    }
    async connect() {}
    disconnect = media.disconnect;
  },
}));

const publication = (trackName: string) => ({
  trackName,
  setSubscribed: vi.fn(),
});
const participant = (identity: string, ...publications: unknown[]) => ({
  identity,
  trackPublications: new Map(
    publications.map((item, index) => [`track-${index}`, item]),
  ),
});
const emit = (name: string, ...args: unknown[]) =>
  media.room!.listeners.get(name)!(...args);
const packet = (event: unknown) =>
  new TextEncoder().encode(JSON.stringify(event));

function fixture() {
  const routes = {
    createVoiceSession: vi.fn<TestRouteHandler>(() => ({
      id: "live-session",
      purpose: "chat_live",
    })),
    createVoiceSessionCredential: vi.fn<TestRouteHandler>(() => ({
      endpoint: "ws://fixture",
      credential: "fixture-only",
      generation: 1,
    })),
    getVoiceSession: vi.fn<TestRouteHandler>(() => ({
      id: "live-session",
      purpose: "chat_live",
      input_ready_generation: 1,
    })),
    closeVoiceSession: vi.fn<TestRouteHandler>(() => undefined),
  };
  const server = new TeamHubTestServer()
    .on("POST", "/v0/rooms/{roomId}/voice-sessions", routes.createVoiceSession)
    .on(
      "POST",
      "/v0/voice-sessions/{voiceSessionId}/connection-credentials",
      routes.createVoiceSessionCredential,
    )
    .on("GET", "/v0/voice-sessions/{voiceSessionId}", routes.getVoiceSession)
    .on(
      "DELETE",
      "/v0/voice-sessions/{voiceSessionId}",
      routes.closeVoiceSession,
    );
  const client = createHttpTeamHubClient({
    fetchRequest: server.fetch,
    onAuthenticationRequired: () => undefined,
  });
  const release = vi.fn(async () => undefined);
  const abort = new AbortController();
  const options = {
    client,
    roomId: "agent-room",
    acquireMicrophone: vi.fn(async () => release),
    receive: vi.fn(),
    runtime: vi.fn(),
    fail: vi.fn(),
    level: vi.fn(),
    microphone: vi.fn(),
    soundOff: false,
    signal: abort.signal,
  };
  return { abort, options, release, routes, server };
}

beforeEach(() => {
  vi.clearAllMocks();
  media.present = [];
  vi.stubGlobal("AudioContext", undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("live Voice Mode transport", () => {
  it("returns a late desktop grant without opening LiveKit after cancellation", async () => {
    let finish!: (id: string) => void;
    const skydive = {
      tryAcquireMicrophone: vi.fn(
        () =>
          new Promise<string>((resolve) => {
            finish = resolve;
          }),
      ),
      releaseMicrophone: vi.fn(async () => undefined),
    };
    vi.stubGlobal("lingerDesktop", { platform: "darwin", skydive });
    const f = fixture();
    const opening = openVoiceLive({
      ...f.options,
      acquireMicrophone: async () => {
        const lease = await tryAcquireVoicePublisherLease("tenant");
        return composerMicrophoneLease(lease!);
      },
    });
    await vi.waitFor(() =>
      expect(skydive.tryAcquireMicrophone).toHaveBeenCalledOnce(),
    );
    f.abort.abort();
    await expect(opening).rejects.toBeDefined();
    finish("late");
    await vi.waitFor(() =>
      expect(skydive.releaseMicrophone).toHaveBeenCalledExactlyOnceWith("late"),
    );
    expect(media.createLocalAudioTrack).not.toHaveBeenCalled();
    expect(f.routes.createVoiceSession).not.toHaveBeenCalled();
  });

  it("starts listening on the runtime readiness attribute without waiting for TeamHub", async () => {
    media.present = [
      {
        ...participant("agent-runtime"),
        isAgent: true,
        attributes: { "linger.voice_ready_generation": "1" },
      },
    ];
    const f = fixture();
    f.routes.getVoiceSession.mockReturnValue(new Promise(() => {}));
    await openVoiceLive(f.options);
    // A readiness read would reach the server within one task.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      f.server.requestsTo("GET", "/v0/voice-sessions/{voiceSessionId}"),
    ).toEqual([]);
  });

  it("keeps the Standard Live notice language current until the call closes", async () => {
    const f = fixture();
    const connection = await openVoiceLive({
      ...f.options,
      liveEngine: "cascaded",
    });
    await setLanguage("zh-CN");
    await connection.close();
    await setLanguage("en");
    const calls = media.publishData.mock.calls as unknown as [Uint8Array][];
    expect(
      calls.map(([data]) => JSON.parse(new TextDecoder().decode(data))),
    ).toEqual([
      { type: "language", language: "en" },
      { type: "language", language: "zh-CN" },
    ]);
  });

  it("reports the live model as waking up until the runtime's provider opens", async () => {
    const runtime = {
      ...participant("agent-runtime"),
      isAgent: true,
      attributes: {
        "linger.voice_ready_generation": "1",
        "linger.voice_provider_ready": "0",
      } as Record<string, string>,
    };
    media.present = [runtime];
    const f = fixture();
    const providerReady = vi.fn();
    await openVoiceLive({ ...f.options, providerReady });
    expect(providerReady.mock.calls).toEqual([[false]]);

    runtime.attributes = {
      ...runtime.attributes,
      "linger.voice_provider_ready": "1",
    };
    emit("attributes");
    emit("attributes");
    // A provider reconnect wakes it up again.
    runtime.attributes = {
      ...runtime.attributes,
      "linger.voice_provider_ready": "0",
    };
    emit("attributes");
    expect(providerReady.mock.calls).toEqual([[false], [true], [false]]);
  });

  it("reports nothing about the provider until it sees the runtime", async () => {
    // TeamHub says the call listens before the runtime's attributes arrive.
    const f = fixture();
    const providerReady = vi.fn();
    await openVoiceLive({ ...f.options, providerReady });
    expect(providerReady).not.toHaveBeenCalled();
    media.room!.remoteParticipants.set("agent-runtime", {
      ...participant("agent-runtime"),
      isAgent: true,
      attributes: {
        "linger.voice_ready_generation": "1",
        "linger.voice_provider_ready": "0",
      },
    });
    emit("attributes");
    // Waking up from the start, never a Listening that flips back.
    expect(providerReady.mock.calls).toEqual([[false]]);
  });

  it("takes a runtime that never reports its provider as connected", async () => {
    media.present = [
      {
        ...participant("agent-runtime"),
        isAgent: true,
        attributes: { "linger.voice_ready_generation": "1" },
      },
    ];
    const f = fixture();
    const providerReady = vi.fn();
    await openVoiceLive({ ...f.options, providerReady });
    expect(providerReady.mock.calls).toEqual([[true]]);
  });

  it("opens a chat_live session and subscribes only to the runtime's live reply", async () => {
    const early = publication(voiceLiveReplyTrack);
    const otherTrack = publication("linger-other");
    const ownReply = publication(voiceLiveReplyTrack);
    media.present = [
      participant("agent-runtime", early, otherTrack),
      participant("publisher-live-session", ownReply),
    ];
    const f = fixture();
    await openVoiceLive(f.options);
    expect(f.routes.createVoiceSession).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { roomId: "agent-room" },
        body: { purpose: "chat_live" },
      }),
    );
    expect(early.setSubscribed).toHaveBeenCalledWith(true);
    expect(otherTrack.setSubscribed).not.toHaveBeenCalled();
    expect(ownReply.setSubscribed).not.toHaveBeenCalled();

    const late = publication(voiceLiveReplyTrack);
    emit("published", late, participant("agent-runtime"));
    expect(late.setSubscribed).toHaveBeenCalledWith(true);
  });

  it("plays the reply in a page audio element; sound off never mutes the microphone", async () => {
    const f = fixture();
    const audible = vi.fn();
    const connection = await openVoiceLive({ ...f.options, audible });
    const attach = vi.fn();
    emit(
      "subscribed",
      { attach, mediaStreamTrack: new EventTarget() },
      publication(voiceLiveReplyTrack),
      participant("agent-runtime"),
    );
    const audio = document.body.querySelector("audio")!;
    expect(attach).toHaveBeenCalledWith(audio);
    expect(audio.muted).toBe(false);

    // Audibility tracks LiveKit active speakers without opening a remote AudioContext.
    emit("active-speakers", [participant("publisher-live-session")]);
    expect(audible).not.toHaveBeenCalled();
    emit("active-speakers", [participant("agent-runtime")]);
    emit("active-speakers", [participant("agent-runtime")]);
    expect(audible).toHaveBeenCalledOnce();
    emit("active-speakers", []);
    emit("active-speakers", [participant("agent-runtime")]);
    expect(audible).toHaveBeenCalledTimes(2);

    connection.setSoundOff(true);
    expect(audio.muted).toBe(true);
    expect(media.mute).not.toHaveBeenCalled();

    connection.setSoundOff(false);
    await connection.setMuted!(true);
    expect(media.mute).toHaveBeenCalledOnce();
    expect(audio.muted).toBe(false);

    await connection.close();
    // Exit stops playback at once and closes the live session.
    expect(document.body.querySelector("audio")).toBeNull();
    expect(media.stop).toHaveBeenCalled();
    expect(f.routes.closeVoiceSession).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalledOnce();
  });

  it("preserves the GPT-Live turn ID on partial captions", async () => {
    const f = fixture();
    const connection = await openVoiceLive({
      ...f.options,
      liveEngine: "openai",
    });
    emit(
      "data",
      packet({ type: "user_partial", turn_id: "lt_1", text: "Draft" }),
      participant("agent-runtime"),
      undefined,
      voiceLiveTopic,
    );
    expect(f.options.receive).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "partial", id: "lt_1", text: "Draft" }),
    );
    await connection.close();
  });

  it("turns runtime data packets into transcripts and runtime events", async () => {
    const f = fixture();
    const connection = await openVoiceLive(f.options);
    const runtime = participant("agent-runtime");
    emit(
      "data",
      packet({ type: "user_partial", text: "Weather" }),
      runtime,
      undefined,
      voiceLiveTopic,
    );
    emit(
      "data",
      packet({
        type: "user_turn",
        turn_id: "lt_1",
        text: "Weather today",
        continuation_of: "lt_0",
      }),
      runtime,
      undefined,
      voiceLiveTopic,
    );
    emit(
      "data",
      packet({ type: "reply_delta", turn_id: "lt_1", text: "Sunny" }),
      runtime,
      undefined,
      voiceLiveTopic,
    );
    // Never from the browser's own identity or another topic.
    emit(
      "data",
      packet({ type: "user_turn", turn_id: "lt_x", text: "Forged" }),
      participant("publisher-live-session"),
      undefined,
      voiceLiveTopic,
    );
    emit(
      "data",
      packet({ type: "user_turn", turn_id: "lt_y", text: "Other" }),
      runtime,
      undefined,
      "other",
    );
    const [[partial], [turn]] = f.options.receive.mock.calls as [
      [{ endOffsetMs: number }],
      [{ endOffsetMs: number }],
    ];
    expect(partial).toEqual(
      expect.objectContaining({ kind: "partial", text: "Weather" }),
    );
    expect(turn).toEqual(
      expect.objectContaining({
        kind: "turn",
        id: "lt_1",
        text: "Weather today",
        continuationOf: "lt_0",
      }),
    );
    // A later partial never hides behind the finished turn.
    expect(turn.endOffsetMs).toBeGreaterThan(partial.endOffsetMs);
    expect(f.options.receive).toHaveBeenCalledTimes(2);
    // Partials also reach the arbiter, which shows them.
    expect(f.options.runtime.mock.calls).toEqual([
      [{ type: "user_partial", text: "Weather" }],
      [{ type: "reply_delta", turn_id: "lt_1", text: "Sunny" }],
    ]);

    // Empty finalized barge-in turns also reach the arbiter so partial state clears.
    emit(
      "data",
      packet({ type: "user_turn", turn_id: "lt_2", text: "   " }),
      runtime,
      undefined,
      voiceLiveTopic,
    );
    expect(f.options.runtime.mock.calls.at(-1)).toEqual([
      { type: "user_turn", turn_id: "lt_2", text: "   " },
    ]);

    connection.send({ type: "tool_result", call_id: "c1", text: "{}" });
    const [[data, options]] = media.publishData.mock.calls as unknown as [
      [Uint8Array, unknown],
    ];
    expect(JSON.parse(new TextDecoder().decode(data))).toEqual({
      type: "tool_result",
      call_id: "c1",
      text: "{}",
    });
    expect(options).toEqual({ reliable: true, topic: voiceLiveTopic });

    emit(
      "data",
      packet({ type: "session_failure", code: "provider_idle" }),
      runtime,
      undefined,
      voiceLiveTopic,
    );
    expect(f.options.fail).toHaveBeenCalledOnce();
  });

  it("keeps waiting while TeamHub has not yet seen a slow publisher join", async () => {
    const f = fixture();
    f.routes.getVoiceSession
      .mockReturnValueOnce({
        id: "live-session",
        purpose: "chat_live",
        input_ready_generation: 0,
        last_failure_code: "publisher_absent",
      })
      .mockReturnValue({
        id: "live-session",
        purpose: "chat_live",
        input_ready_generation: 1,
      });
    await openVoiceLive(f.options);
    expect(
      f.server.requestsTo("GET", "/v0/voice-sessions/{voiceSessionId}"),
    ).toHaveLength(2);
    expect(f.routes.closeVoiceSession).not.toHaveBeenCalled();
  });

  it("fails, cleaning up, when the server is not live-ready in time", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.routes.getVoiceSession.mockReturnValue({
      id: "live-session",
      purpose: "chat_live",
      input_ready_generation: 0,
    });
    const opening = openVoiceLive(f.options).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(15_500);
    expect(await opening).toEqual(
      expect.objectContaining({
        message: expect.stringContaining("did not become ready"),
      }),
    );
    expect(f.routes.closeVoiceSession).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it("reports reply audio stats as deltas and skips a failed reading", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const connection = await openVoiceLive(f.options);
    const replyStats = vi.fn();
    emit(
      "subscribed",
      {
        attach: vi.fn(),
        mediaStreamTrack: new EventTarget(),
        getRTCStatsReport: replyStats,
      },
      publication(voiceLiveReplyTrack),
      participant("agent-runtime"),
    );
    const inbound = (stats: Record<string, number>) =>
      new Map([["in", { type: "inbound-rtp", kind: "audio", ...stats }]]);
    const outbound = (packetsSent: number) =>
      new Map([["out", { type: "outbound-rtp", kind: "audio", packetsSent }]]);
    const reports = () =>
      media.publishData.mock.calls.map(
        (call) =>
          JSON.parse(
            new TextDecoder().decode((call as unknown[])[0] as Uint8Array),
          ) as unknown,
      );

    replyStats.mockResolvedValueOnce(
      inbound({
        concealedSamples: 100,
        jitterBufferDelay: 2,
        jitterBufferEmittedCount: 100,
        packetsLost: 1,
      }),
    );
    media.micStats.mockResolvedValueOnce(outbound(500));
    await vi.advanceTimersByTimeAsync(10_000);
    replyStats.mockRejectedValueOnce(new Error("stats unavailable"));
    await vi.advanceTimersByTimeAsync(10_000);
    replyStats.mockResolvedValueOnce(
      inbound({
        concealedSamples: 160,
        jitterBufferDelay: 3,
        jitterBufferEmittedCount: 200,
        packetsLost: 1,
      }),
    );
    media.micStats.mockResolvedValueOnce(outbound(1_000));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reports()).toEqual([
      {
        type: "audio_stats",
        audio: {
          interval_ms: 10_000,
          concealed_samples: 100,
          jitter_buffer_delay_ms: 20,
          packets_lost: 1,
          packets_sent: 500,
        },
      },
      {
        type: "audio_stats",
        audio: {
          interval_ms: 20_000,
          concealed_samples: 60,
          jitter_buffer_delay_ms: 10,
          packets_lost: 0,
          packets_sent: 500,
        },
      },
    ]);

    // A resubscribed reply track counts from zero; the microphone keeps going.
    const resubscribedStats = vi.fn();
    emit(
      "subscribed",
      {
        attach: vi.fn(),
        mediaStreamTrack: new EventTarget(),
        getRTCStatsReport: resubscribedStats,
      },
      publication(voiceLiveReplyTrack),
      participant("agent-runtime"),
    );
    resubscribedStats.mockResolvedValueOnce(inbound({ concealedSamples: 200 }));
    media.micStats.mockResolvedValueOnce(outbound(1_400));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reports().at(-1)).toEqual({
      type: "audio_stats",
      audio: { interval_ms: 10_000, concealed_samples: 200, packets_sent: 400 },
    });

    await connection.close();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(media.publishData).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it("opens a local microphone instead of waking a Continuity iPhone when deviceId is unset", async () => {
    const previousMediaDevices = navigator.mediaDevices;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: vi.fn(async () => [
          {
            deviceId: "default",
            groupId: "iphone-group",
            kind: "audioinput",
            label: "Default - Alex's iPhone Microphone",
          },
          {
            deviceId: "iphone",
            groupId: "iphone-group",
            kind: "audioinput",
            label: "Alex's iPhone Microphone",
          },
          {
            deviceId: "built-in",
            groupId: "mac-group",
            kind: "audioinput",
            label: "MacBook Pro Microphone",
          },
        ]),
      },
    });
    try {
      const { options } = fixture();
      const connection = await openVoiceLive(options);
      expect(media.createLocalAudioTrack).toHaveBeenCalledWith(
        expect.objectContaining({
          deviceId: { exact: "built-in" },
        }),
      );
      await connection.close();
    } finally {
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: previousMediaDevices,
      });
    }
  });

  it("falls back to a local microphone when a remembered deviceId disappears", async () => {
    const previousMediaDevices = navigator.mediaDevices;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: vi.fn(async () => [
          {
            deviceId: "iphone",
            groupId: "iphone-group",
            kind: "audioinput",
            label: "Alex's iPhone Microphone",
          },
          {
            deviceId: "built-in",
            groupId: "mac-group",
            kind: "audioinput",
            label: "MacBook Pro Microphone",
          },
        ]),
      },
    });
    media.createLocalAudioTrack.mockRejectedValueOnce(
      new DOMException("Missing", "NotFoundError"),
    );
    try {
      const { options } = fixture();
      const connection = await openVoiceLive({
        ...options,
        deviceId: "vanished-mic",
      });
      expect(media.createLocalAudioTrack).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ deviceId: { exact: "vanished-mic" } }),
      );
      expect(media.createLocalAudioTrack).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ deviceId: { exact: "built-in" } }),
      );
      await connection.close();
    } finally {
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: previousMediaDevices,
      });
    }
  });
});
