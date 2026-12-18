import { once } from "node:events";
import { WebSocketServer } from "ws";
import { describe, expect, it, vi } from "vitest";

import type { ASREvent } from "./asr.js";
import {
  SonioxASRProvider,
  SonioxASRStream,
  sonioxRealtimeSessionConfig,
} from "./soniox.js";
import { voiceTrackFailureCode } from "./livekit-worker.js";
import { VoiceFailure } from "./voice-failure.js";

async function listen(server: WebSocketServer) {
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("missing listener");
  return address.port;
}

describe("Soniox streaming", () => {
  it.each([false, true])(
    "delivers 2000 finals with bounded replay indexes (injected outage: %s)",
    async (outage) => {
      const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
      const port = await listen(server);
      let connections = 0;
      let count = 0;
      server.on("connection", (socket) => {
        connections++;
        const base = count * 100;
        socket.on("message", (raw, binary) => {
          if (!binary) {
            if ((raw as Buffer).toString() === "")
              socket.send(JSON.stringify({ finished: true }));
            return;
          }
          if (outage && connections === 1 && count === 1000) {
            socket.terminate();
            return;
          }
          const start = count++ * 100 - base;
          const message = {
            final_audio_proc_ms: start + 100,
            total_audio_proc_ms: start + 100,
            tokens: [
              {
                text: `sentence ${count}`,
                is_final: true,
                start_ms: start,
                end_ms: start + 100,
              },
              { text: "<end>", is_final: true },
            ],
          };
          socket.send(JSON.stringify(message));
          // Exercise repeated delivery before and after the old 512-entry limit.
          socket.send(JSON.stringify(message));
        });
      });
      const stream = await new SonioxASRProvider({
        apiKey: "test",
        model: "stt-rt-v6",
        webSocketUrl: `ws://127.0.0.1:${port}`,
      }).open(new AbortController().signal);
      const finals: ASREvent[] = [];
      let acknowledge!: () => void;
      const events = (async () => {
        for await (const event of stream.events()) {
          if (event.kind === "final") {
            finals.push(event);
            acknowledge();
          }
        }
      })();
      try {
        for (let i = 0; i < 2000; i++) {
          const accepted = new Promise<void>((resolve) => {
            acknowledge = resolve;
          });
          await stream.sendPCM(new Int16Array(1600));
          await accepted;
        }
        await stream.finish();
        await events;
        expect(connections).toBe(outage ? 2 : 1);
        expect(finals).toHaveLength(2000);
        expect(finals.map((event) => event.text)).toEqual(
          Array.from({ length: 2000 }, (_, i) => `sentence ${i + 1}`),
        );
        expect(finals.at(-1)?.endOffsetMs).toBe(200_000);
      } finally {
        await stream.close();
        await events.catch(() => undefined);
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
    20_000,
  );

  it("keeps the API key out of the start request and omits language hints by default", () => {
    const config = sonioxRealtimeSessionConfig({
      model: "stt-rt-v6",
    });
    expect(config).not.toHaveProperty("api_key");
    expect(config).toMatchObject({
      model: "stt-rt-v6",
      audio_format: "pcm_s16le",
      sample_rate: 16000,
      num_channels: 1,
      enable_endpoint_detection: true,
    });
    expect(config).not.toHaveProperty("language_hints");
    expect(config).not.toHaveProperty("enable_language_identification");
    expect(config).not.toHaveProperty("enable_speaker_diarization");
    expect(config).not.toHaveProperty("endpoint_latency_adjustment_level");
    expect(config).not.toHaveProperty("endpoint_sensitivity");
    expect(config).not.toHaveProperty("max_endpoint_delay_ms");
    expect(
      sonioxRealtimeSessionConfig({
        model: "stt-rt-v6",
        dictation: true,
      }),
    ).toMatchObject({
      enable_endpoint_detection: true,
      endpoint_latency_adjustment_level: 0,
      endpoint_sensitivity: 0,
      max_endpoint_delay_ms: 1_800,
    });
    expect(
      sonioxRealtimeSessionConfig({
        model: "stt-rt-v6",
        diarization: true,
      }),
    ).toEqual(
      expect.objectContaining({
        enable_speaker_diarization: true,
      }),
    );
    expect(
      sonioxRealtimeSessionConfig({
        model: "stt-rt-v6",
        diarization: true,
      }),
    ).not.toHaveProperty("enable_endpoint_detection");
    expect(
      sonioxRealtimeSessionConfig({
        model: "stt-rt-v6",
        languageHints: ["zh", "en"],
      }).language_hints,
    ).toEqual(["zh", "en"]);
  });

  it("sends session config then PCM and finalizes on endpoint", async () => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    const port = await listen(server);
    const configs: object[] = [];
    const audio: Buffer[] = [];
    let ended = false;
    let authorization: string | undefined;
    server.on("connection", (socket, request) => {
      authorization = request.headers.authorization;
      socket.on("message", (raw, isBinary) => {
        if (isBinary) {
          audio.push(Buffer.from(raw as Buffer));
          return;
        }
        const text = (raw as Buffer).toString();
        if (text === "") {
          ended = true;
          socket.send(
            JSON.stringify({
              final_audio_proc_ms: 720,
              total_audio_proc_ms: 720,
              tokens: [
                {
                  text: "Hello",
                  language: "en",
                  is_final: true,
                  start_ms: 80,
                  end_ms: 320,
                  speaker: "1",
                },
                {
                  text: " \u4f60\u597d",
                  language: "zh",
                  is_final: true,
                  start_ms: 320,
                  end_ms: 720,
                  speaker: "1",
                },
                { text: "<end>", is_final: true },
              ],
              finished: true,
            }),
          );
          socket.close();
          return;
        }
        configs.push(JSON.parse(text));
      });
    });
    const provider = new SonioxASRProvider({
      apiKey: "soniox-secret",
      model: "stt-rt-v6",
      languageHints: ["zh"],
      identifyLanguage: true,
      webSocketUrl: `ws://127.0.0.1:${port}`,
      dictation: true,
    });
    const stream = await provider.open(new AbortController().signal);
    const seen: ASREvent[] = [];
    const events = (async () => {
      for await (const event of stream.events()) seen.push(event);
    })();
    const frame = new Int16Array(160).fill(7);
    try {
      await stream.sendPCM(frame);
      await Promise.all([stream.finish(), stream.finish()]);
      await events;
      expect(configs).toEqual([
        sonioxRealtimeSessionConfig({
          model: "stt-rt-v6",
          languageHints: ["zh"],
          identifyLanguage: true,
          dictation: true,
        }),
      ]);
      expect(configs[0]).toHaveProperty("enable_language_identification", true);
      // The key goes with the connection, never in the start request.
      expect(authorization).toBe("Bearer soniox-secret");
      expect(JSON.stringify(configs)).not.toContain("soniox-secret");
      expect(ended).toBe(true);
      expect(Buffer.concat(audio)).toEqual(Buffer.from(frame.buffer));
      const final = seen.find((event) => event.kind === "final");
      expect(final).toMatchObject({
        startOffsetMs: 80,
        endOffsetMs: 720,
        text: "Hello \u4f60\u597d",
        language: "zh",
        speakerId: "spk_1",
      });
      expect(final?.languageMs).toEqual(
        new Map([
          ["en", 240],
          ["zh", 400],
        ]),
      );
      expect(final?.words).toEqual([
        { startOffsetMs: 80, endOffsetMs: 320, textStart: 0, textEnd: 5 },
        { startOffsetMs: 320, endOffsetMs: 720, textStart: 6, textEnd: 8 },
      ]);
      expect(
        seen.find((event) => event.kind === "utterance_end"),
      ).toMatchObject({
        kind: "utterance_end",
        startOffsetMs: 720,
        endOffsetMs: 720,
      });
    } finally {
      await stream.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function diarizedRun(messages: object[]) {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    const port = await listen(server);
    let next = 0;
    server.on("connection", (socket) => {
      socket.on("message", (_raw, isBinary) => {
        if (!isBinary || next >= messages.length) return;
        socket.send(JSON.stringify(messages[next++]));
      });
    });
    const stream = await new SonioxASRProvider({
      apiKey: "test",
      model: "stt-rt-v6",
      webSocketUrl: `ws://127.0.0.1:${port}`,
      diarization: true,
    }).open(new AbortController().signal);
    const events: ASREvent[] = [];
    const reading = (async () => {
      for await (const event of stream.events()) events.push(event);
    })().catch(() => undefined);
    try {
      for (let i = 0; i < messages.length; i++) {
        await stream.sendPCM(new Int16Array(160));
        await vi.waitFor(() => expect(next).toBe(i + 1));
      }
      await vi.waitFor(() =>
        expect(
          events.filter((event) => event.kind === "progress"),
        ).toHaveLength(messages.length),
      );
      return events;
    } finally {
      await stream.close();
      await reading;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it("releases a diarized speaker run once the speaker pauses", async () => {
    const token = (text: string, start: number, end: number) => ({
      text,
      is_final: true,
      start_ms: start,
      end_ms: end,
      speaker: "1",
    });
    const events = await diarizedRun([
      {
        final_audio_proc_ms: 1_000,
        total_audio_proc_ms: 1_000,
        tokens: [token("Let us look", 0, 1_000)],
      },
      {
        final_audio_proc_ms: 2_000,
        total_audio_proc_ms: 2_000,
        tokens: [token(" at item one", 1_000, 2_000)],
      },
      // No new words, but Soniox finalized 1.5 s past the last one.
      { final_audio_proc_ms: 3_600, total_audio_proc_ms: 3_600, tokens: [] },
    ]);
    const finals = events.filter((event) => event.kind === "final");
    expect(finals).toEqual([
      expect.objectContaining({
        text: "Let us look at item one",
        speakerId: "spk_1",
        startOffsetMs: 0,
        endOffsetMs: 2_000,
      }),
    ]);
    // Held words no longer pin the replay buffer behind the run.
    const progress = events.filter((event) => event.kind === "progress");
    expect(progress.at(-1)?.committedThroughMs).toBe(3_600);
    expect(progress[1]?.committedThroughMs).toBeUndefined();
  });

  it("releases a long diarized speaker run before the replay buffer fills", async () => {
    const messages = Array.from({ length: 21 }, (_, second) => ({
      final_audio_proc_ms: (second + 1) * 1_000,
      total_audio_proc_ms: (second + 1) * 1_000,
      tokens: [
        {
          text: ` word${second}`,
          is_final: true,
          start_ms: second * 1_000,
          end_ms: (second + 1) * 1_000,
          speaker: "2",
        },
      ],
    }));
    const events = await diarizedRun(messages);
    const finals = events.filter((event) => event.kind === "final");
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({
      speakerId: "spk_2",
      startOffsetMs: 0,
      endOffsetMs: 20_000,
    });
  });

  it("renders non-final tokens as partials until endpoint", async () => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    const port = await listen(server);
    server.on("connection", (socket) => {
      socket.on("message", (raw, isBinary) => {
        if (!isBinary) return;
        socket.send(
          JSON.stringify({
            total_audio_proc_ms: 640,
            final_audio_proc_ms: 0,
            tokens: [
              { text: "Hel", is_final: false, start_ms: 0, end_ms: 320 },
              { text: "lo", is_final: false, start_ms: 320, end_ms: 640 },
            ],
          }),
        );
      });
    });
    const provider = new SonioxASRProvider({
      apiKey: "test",
      model: "stt-rt-v6",
      webSocketUrl: `ws://127.0.0.1:${port}`,
    });
    const stream = await provider.open(new AbortController().signal);
    const iterator = stream.events()[Symbol.asyncIterator]();
    try {
      await stream.sendPCM(new Int16Array(160));
      const partial = await iterator.next();
      const progress = await iterator.next();
      expect(progress.value).toMatchObject({
        kind: "progress",
        endOffsetMs: 640,
      });
      expect(progress.value.committedThroughMs).toBeUndefined();
      expect(partial.value).toMatchObject({
        kind: "partial",
        startOffsetMs: 0,
        endOffsetMs: 640,
        text: "Hello",
      });
    } finally {
      await stream.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps a revised dictation final monotonic with its pending utterance", async () => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    const port = await listen(server);
    server.on("connection", (socket) => {
      socket.on("message", (raw, isBinary) => {
        if (isBinary) {
          socket.send(
            JSON.stringify({
              total_audio_proc_ms: 1_200,
              tokens: [
                {
                  text: "first turn",
                  is_final: false,
                  start_ms: 100,
                  end_ms: 960,
                },
              ],
            }),
          );
        } else if ((raw as Buffer).toString() === "") {
          socket.send(
            JSON.stringify({
              final_audio_proc_ms: 1_200,
              total_audio_proc_ms: 1_200,
              tokens: [
                {
                  text: "first turn?",
                  is_final: true,
                  start_ms: 120,
                  end_ms: 720,
                },
                { text: "<end>", is_final: true },
              ],
              finished: true,
            }),
          );
        }
      });
    });
    const provider = new SonioxASRProvider({
      apiKey: "test",
      model: "stt-rt-v6",
      webSocketUrl: `ws://127.0.0.1:${port}`,
      dictation: true,
    });
    const stream = await provider.open(new AbortController().signal);
    const seen: ASREvent[] = [];
    const events = (async () => {
      for await (const event of stream.events()) seen.push(event);
    })();
    try {
      await stream.sendPCM(new Int16Array(160));
      await vi.waitFor(() =>
        expect(seen).toContainEqual(
          expect.objectContaining({
            kind: "partial",
            startOffsetMs: 100,
            endOffsetMs: 960,
            text: "first turn",
          }),
        ),
      );
      await stream.finish();
      await events;
      expect(seen).toContainEqual(
        expect.objectContaining({
          kind: "final",
          startOffsetMs: 120,
          endOffsetMs: 960,
          text: "first turn?",
        }),
      );
      expect(
        seen.find((event) => event.kind === "utterance_end"),
      ).toMatchObject({
        kind: "utterance_end",
        startOffsetMs: 960,
        endOffsetMs: 960,
      });
    } finally {
      await stream.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps partial and final speech boundaries separate from processed audio progress", async () => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    const port = await listen(server);
    let frames = 0;
    server.on("connection", (socket) => {
      socket.on("message", (raw, isBinary) => {
        if (isBinary) {
          frames += 1;
          socket.send(
            JSON.stringify({
              total_audio_proc_ms: frames === 1 ? 1_600 : 2_400,
              final_audio_proc_ms: frames === 1 ? 0 : 720,
              tokens: [
                {
                  text: "Hello",
                  is_final: frames > 1,
                  start_ms: 80,
                  end_ms: 320,
                },
                {
                  text: " world",
                  is_final: frames > 1,
                  start_ms: 320,
                  end_ms: 720,
                },
              ],
            }),
          );
        } else if ((raw as Buffer).toString() === "") {
          socket.send(
            JSON.stringify({
              total_audio_proc_ms: 3_200,
              final_audio_proc_ms: 3_200,
              tokens: [{ text: "<end>", is_final: true }],
              finished: true,
            }),
          );
        }
      });
    });
    const provider = new SonioxASRProvider({
      apiKey: "test",
      model: "stt-rt-v6",
      webSocketUrl: `ws://127.0.0.1:${port}`,
    });
    const stream = await provider.open(new AbortController().signal);
    const iterator = stream.events()[Symbol.asyncIterator]();
    try {
      for (const processedMs of [1_600, 2_400]) {
        await stream.sendPCM(new Int16Array(160));
        expect((await iterator.next()).value).toMatchObject({
          kind: "partial",
          startOffsetMs: 80,
          endOffsetMs: 720,
          text: "Hello world",
        });
        expect((await iterator.next()).value).toMatchObject({
          kind: "progress",
          endOffsetMs: processedMs,
        });
      }
      await stream.finish();
      expect((await iterator.next()).value).toMatchObject({
        kind: "final",
        startOffsetMs: 80,
        endOffsetMs: 720,
        text: "Hello world",
      });
      expect((await iterator.next()).value).toMatchObject({
        kind: "progress",
        endOffsetMs: 3_200,
        committedThroughMs: 3_200,
      });
      expect((await iterator.next()).done).toBe(true);
    } finally {
      await stream.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("fails the stream when Soniox rejects it without echoing provider text", async () => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    const port = await listen(server);
    server.on("connection", (socket) =>
      socket.on("message", () =>
        socket.send(
          JSON.stringify({
            error_code: 401,
            error_message: "private transcript",
          }),
        ),
      ),
    );
    const recovered = vi.fn();
    const provider = new SonioxASRProvider({
      apiKey: "test",
      model: "not-a-model",
      webSocketUrl: `ws://127.0.0.1:${port}`,
      onRecovery: recovered,
    });
    const stream = await provider.open(new AbortController().signal);
    const iterator = stream.events()[Symbol.asyncIterator]();
    const result = await iterator.next().then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      expect(result).toBeInstanceOf(VoiceFailure);
      expect(result).toMatchObject({
        code: "asr_auth_rejected",
        recoverable: false,
        message: "Soniox ASR rejected the stream with code 401",
      });
      expect(String(result)).not.toContain("private transcript");
      expect(recovered).not.toHaveBeenCalled();
    } finally {
      await stream.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([
    [401, "asr_auth_rejected"],
    [402, "asr_balance_exhausted"],
    [403, "asr_permission_denied"],
    [503, "asr_provider_503"],
    ["503x", "unknown"],
    [-1, "unknown"],
  ])("maps Soniox error_code %s to %s", async (errorCode, expected) => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    const port = await listen(server);
    server.on("connection", (socket) =>
      socket.on("message", () =>
        socket.send(JSON.stringify({ error_code: errorCode })),
      ),
    );
    const stream = await SonioxASRStream.connect(
      {
        apiKey: "test",
        model: "stt-rt-v6",
        webSocketUrl: `ws://127.0.0.1:${port}`,
      },
      new AbortController().signal,
    );
    const iterator = stream.events()[Symbol.asyncIterator]();
    try {
      const result = await iterator.next().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(voiceTrackFailureCode(result)).toBe(expected);
    } finally {
      await stream.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([
    [401, "asr_auth_rejected"],
    [402, "asr_balance_exhausted"],
    [403, "asr_permission_denied"],
    [503, "asr_http_503"],
  ])("reports handshake status %s as %s", async (status, expected) => {
    const server = new WebSocketServer({
      port: 0,
      host: "127.0.0.1",
      verifyClient: (_info, done) => done(false, status),
    });
    const port = await listen(server);
    try {
      const result = await SonioxASRStream.connect(
        {
          apiKey: "test",
          model: "stt-rt-v6",
          webSocketUrl: `ws://127.0.0.1:${port}`,
        },
        new AbortController().signal,
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(result).toBeInstanceOf(VoiceFailure);
      expect(voiceTrackFailureCode(result)).toBe(expected);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reports a connection that never reaches Soniox by its network cause", async () => {
    const closed = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    const closedPort = await listen(closed);
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    // A plain WebSocket server answers a TLS ClientHello with HTTP bytes.
    const plain = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    const plainPort = await listen(plain);
    const connectFailure = (webSocketUrl: string) =>
      SonioxASRStream.connect(
        { apiKey: "test", model: "stt-rt-v6", webSocketUrl },
        new AbortController().signal,
      ).then(
        () => "connected",
        (error: unknown) => voiceTrackFailureCode(error),
      );
    try {
      await expect(
        connectFailure(`ws://127.0.0.1:${closedPort}`),
      ).resolves.toBe("network_refused");
      await expect(
        connectFailure(`wss://127.0.0.1:${plainPort}`),
      ).resolves.toBe("network_tls");
      // The reserved .invalid domain never resolves.
      await expect(
        connectFailure("wss://soniox.invalid/transcribe-websocket"),
      ).resolves.toBe("network_dns");
    } finally {
      await new Promise<void>((resolve) => plain.close(() => resolve()));
    }
  });

  it("rejects writes on a closing or closed socket with recoverable failures", async () => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    const port = await listen(server);
    const stream = await SonioxASRStream.connect(
      {
        apiKey: "test",
        model: "stt-rt-v6",
        webSocketUrl: `ws://127.0.0.1:${port}`,
      },
      new AbortController().signal,
    );
    const internals = stream as unknown as {
      socket: {
        close(): void;
        once(event: "close", listener: () => void): void;
      };
      write(payload: string): Promise<void>;
    };
    const failed = (async () => {
      for await (const _ of stream.events());
    })().catch(() => undefined);
    try {
      const closed = once(internals.socket as never, "close");
      internals.socket.close();
      await expect(internals.write("")).rejects.toMatchObject({
        code: "asr_socket_closing",
        recoverable: true,
      });
      await closed;
      await expect(internals.write("")).rejects.toMatchObject({
        code: "asr_socket_closed",
        recoverable: true,
      });
    } finally {
      await stream.close();
      await failed;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("replays the tail when the socket closes without a finished acknowledgement", async () => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    const port = await listen(server);
    let connections = 0;
    let replayedSamples = 0;
    server.on("connection", (socket) => {
      const attempt = connections++;
      socket.on("message", (raw, binary) => {
        if (binary) {
          if (attempt > 0)
            replayedSamples += Buffer.from(raw as Buffer).length / 2;
          return;
        }
        if ((raw as Buffer).toString() !== "") return;
        if (attempt === 0) {
          socket.close();
          return;
        }
        socket.send(
          JSON.stringify({
            finished: true,
            final_audio_proc_ms: 100,
            total_audio_proc_ms: 100,
            tokens: [
              {
                text: "complete tail",
                is_final: true,
                start_ms: 0,
                end_ms: 100,
              },
            ],
          }),
        );
      });
    });
    const stream = await new SonioxASRProvider({
      apiKey: "test",
      model: "stt-rt-v6",
      webSocketUrl: `ws://127.0.0.1:${port}`,
    }).open(new AbortController().signal);
    const seen: ASREvent[] = [];
    const events = (async () => {
      for await (const event of stream.events()) seen.push(event);
    })();
    try {
      await stream.sendPCM(new Int16Array(1600));
      await stream.finish();
      await events;
      expect(connections).toBe(2);
      expect(replayedSamples).toBe(1600);
      expect(seen.filter((event) => event.kind === "final")).toEqual([
        expect.objectContaining({
          text: "complete tail",
          startOffsetMs: 0,
          endOffsetMs: 100,
        }),
      ]);
    } finally {
      await stream.close();
      await events.catch(() => undefined);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("discards unfinalized Turn-1 pendingFinals on discardPending() so a fast Turn 2 within 1.8 s never concatenates Turn 1", async () => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    const port = await listen(server);
    let serverSocket: import("ws").WebSocket | undefined;
    server.on("connection", (socket) => {
      serverSocket = socket;
    });
    const stream = await new SonioxASRProvider({
      apiKey: "test",
      model: "stt-rt-v6",
      webSocketUrl: `ws://127.0.0.1:${port}`,
      dictation: true,
    }).open(new AbortController().signal);
    const seen: ASREvent[] = [];
    const reading = (async () => {
      for await (const event of stream.events()) seen.push(event);
    })();
    try {
      // Turn 1: 1,000 ms of PCM (16,000 samples); Soniox finalizes the first
      // word into pendingFinals without sending <end> yet (within 1.8 s).
      await stream.sendPCM(new Int16Array(16_000));
      await vi.waitFor(() => expect(serverSocket).toBeDefined());
      serverSocket!.send(
        JSON.stringify({
          total_audio_proc_ms: 800,
          final_audio_proc_ms: 400,
          tokens: [
            { text: "Check", is_final: true, start_ms: 100, end_ms: 400 },
            {
              text: " my weather",
              is_final: false,
              start_ms: 400,
              end_ms: 800,
            },
          ],
        }),
      );
      await vi.waitFor(() =>
        expect(seen).toContainEqual(
          expect.objectContaining({
            kind: "partial",
            text: "Check my weather",
            endOffsetMs: 800,
          }),
        ),
      );

      // Turn 1 commits on partial at 1,000 ms and discards pending ASR state.
      stream.discardPending?.();

      // Turn 2 audio arrives within 1.8 s (1,000..2,000 ms). Soniox finalizes
      // the rest of Turn 1 and streams Turn 2 without an intervening <end>.
      await stream.sendPCM(new Int16Array(16_000));
      serverSocket!.send(
        JSON.stringify({
          total_audio_proc_ms: 2_000,
          final_audio_proc_ms: 1_600,
          tokens: [
            {
              text: " my weather",
              is_final: true,
              start_ms: 400,
              end_ms: 800,
            },
            {
              text: "What time",
              is_final: true,
              start_ms: 1_200,
              end_ms: 1_600,
            },
            {
              text: " is it?",
              is_final: false,
              start_ms: 1_600,
              end_ms: 2_000,
            },
          ],
        }),
      );
      await vi.waitFor(() =>
        expect(
          seen.filter(
            (event) => event.kind === "partial" && event.endOffsetMs > 1_000,
          ),
        ).toContainEqual(
          expect.objectContaining({
            text: "What time is it?",
            startOffsetMs: 1_200,
            endOffsetMs: 2_000,
          }),
        ),
      );
      serverSocket!.send(
        JSON.stringify({
          total_audio_proc_ms: 2_000,
          final_audio_proc_ms: 2_000,
          tokens: [
            {
              text: " is it?",
              is_final: true,
              start_ms: 1_600,
              end_ms: 2_000,
            },
            { text: "<end>", is_final: true },
          ],
        }),
      );

      await vi.waitFor(() =>
        expect(seen.some((event) => event.kind === "final")).toBe(true),
      );
      const turn2Partials = seen.filter(
        (event) => event.kind === "partial" && event.endOffsetMs > 1_000,
      );
      const turn2Finals = seen.filter((event) => event.kind === "final");
      expect(turn2Partials).toContainEqual(
        expect.objectContaining({
          text: "What time is it?",
          startOffsetMs: 1_200,
          endOffsetMs: 2_000,
        }),
      );
      expect(turn2Finals).toEqual([
        expect.objectContaining({
          text: "What time is it?",
          startOffsetMs: 1_200,
          endOffsetMs: 2_000,
        }),
      ]);
      for (const event of [...turn2Partials, ...turn2Finals]) {
        expect(event.text).not.toContain("Check");
        expect(event.text).not.toContain("weather");
      }
    } finally {
      await stream.close();
      await reading.catch(() => undefined);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
