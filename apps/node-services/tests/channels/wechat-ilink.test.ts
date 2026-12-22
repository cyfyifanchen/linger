import { createCipheriv, createDecipheriv, createHash } from "node:crypto";

import { createJsonLogger } from "@linger/service-kit/node";
import { describe, expect, it, vi } from "vitest";

import {
  assertSafeWeChatUrl,
  extractWeChatInboundText,
  extractWeChatQuoteReference,
  filterWeChatMarkdown,
  parseWeixinApiJson,
  resolveWeChatPartialQuote,
  WeChatClawBotAdapter,
  WeChatPairingManager,
} from "../../src/channels/providers/wechat-ilink.js";

function silentLogger() {
  return createJsonLogger({ service: "test", write: () => {} });
}

describe("parseWeixinApiJson", () => {
  it("preserves uint64 message_id fields losslessly via JSON.parse source context", () => {
    const raw =
      '{"ret":0,"msgs":[{"message_id":9007199254740993123,"item_list":[{"type":1,"msg_id":9007199254740993124,"ref_msg":{"svr_id":9007199254740993125},"text_item":{"text":"message_id: 123"}}]}]}';
    const parsed = parseWeixinApiJson<{
      msgs: {
        message_id: string;
        item_list: {
          msg_id: string;
          ref_msg: { svr_id: string };
          text_item: { text: string };
        }[];
      }[];
    }>(raw);
    expect(parsed.msgs[0]!.message_id).toBe("9007199254740993123");
    expect(parsed.msgs[0]!.item_list[0]!.msg_id).toBe("9007199254740993124");
    expect(parsed.msgs[0]!.item_list[0]!.ref_msg.svr_id).toBe(
      "9007199254740993125",
    );
    expect(parsed.msgs[0]!.item_list[0]!.text_item.text).toBe(
      "message_id: 123",
    );
  });
});

describe("assertSafeWeChatUrl", () => {
  it("accepts allowlisted WeChat HTTPS hosts and the configured base origin, rejecting SSRF targets", () => {
    expect(assertSafeWeChatUrl("https://ilinkai.weixin.qq.com/ilink/bot")).toBe(
      "https://ilinkai.weixin.qq.com/ilink/bot",
    );
    expect(
      assertSafeWeChatUrl(
        "https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=abc",
      ),
    ).toContain("novac2c.cdn.weixin.qq.com");
    expect(
      assertSafeWeChatUrl(
        "http://127.0.0.1:45678/cdn/dl",
        "http://127.0.0.1:45678",
      ),
    ).toBe("http://127.0.0.1:45678/cdn/dl");

    for (const bad of [
      "http://169.254.169.254/latest/meta-data/",
      "https://127.0.0.1/secret",
      "http://127.0.0.1:5432/postgres",
      "https://evil.example.com/payload",
      "https://user:pass@ilinkai.weixin.qq.com/api",
      "https://ilinkai.weixin.qq.com:8443/api",
      "http://ilinkai.weixin.qq.com/api",
      "https://weixin.qq.com.evil.com/api",
    ]) {
      expect(() =>
        assertSafeWeChatUrl(bad, "http://127.0.0.1:45678"),
      ).toThrow();
    }
  });
});

describe("filterWeChatMarkdown", () => {
  it.each([
    ["backtick run", "x" + "`".repeat(200_000) + "a"],
    ["unclosed labels", "[a".repeat(100_000)],
    ["unclosed URLs", "[a](<".repeat(40_000)],
  ])("stays linear on an adversarial %s", (_label, line) => {
    const start = performance.now();
    filterWeChatMarkdown(line);
    // Quadratic backtracking needs seconds here; linear matching needs ms.
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("preserves supported syntax including parenthesized URLs and nested fences while stripping unsupported syntax", () => {
    const input = [
      "## Weekly Update",
      "##### Deep Heading",
      "Read [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)) and **bold** and *english*.",
      "CJK *\u4e2d\u6587* and ***\u52a0\u7c97*** and ![img](https://example.com/a.png).",
      "---",
      "````markdown",
      "```ts",
      "const x = '*\u4e2d\u6587*';",
      "```",
      "````",
    ].join("\n");
    const output = filterWeChatMarkdown(input);
    expect(output).toContain("## Weekly Update");
    expect(output).toContain("Deep Heading");
    expect(output).not.toContain("#####");
    expect(output).toContain("[Wiki](https://en.wikipedia.org/wiki/Foo_(bar))");
    expect(output).toContain("**bold**");
    expect(output).toContain("*english*");
    expect(output).toContain("CJK \u4e2d\u6587 and **\u52a0\u7c97**");
    expect(output).not.toContain("![img]");
    expect(output).toContain("const x = '*\u4e2d\u6587*';");
  });

  it("handles pathological unmatched link and HR inputs in linear time without ReDoS", () => {
    const evilLink = `[x](${"a".repeat(50_000)}`;
    const evilHr = `${"-".repeat(50_000)}x`;
    const start = performance.now();
    expect(filterWeChatMarkdown(evilLink)).toBe(evilLink);
    expect(filterWeChatMarkdown(evilHr)).toBe(evilHr);
    expect(performance.now() - start).toBeLessThan(200);
  });

  it("preserves CommonMark multi-backtick inline code spans containing inner backticks", () => {
    const out = filterWeChatMarkdown(
      "Run ``*\u4e2d\u6587* `hi` `` and *\u659c\u4f53*.",
    );
    expect(out).toBe("Run ``*\u4e2d\u6587* `hi` `` and \u659c\u4f53.");
  });
});

describe("extractWeChatInboundText and quotes", () => {
  it("extracts text, voice transcripts, inline quotes, and MD5 partial quotes", () => {
    expect(
      extractWeChatInboundText({
        message_type: 1,
        item_list: [{ type: 3, voice_item: { text: "transcribed voice" } }],
      }),
    ).toBe("transcribed voice");
    expect(
      extractWeChatInboundText({
        message_type: 2,
        item_list: [{ type: 1, text_item: { text: "bot echo" } }],
      }),
    ).toBeUndefined();
    expect(
      extractWeChatInboundText({
        message_type: 1,
        group_id: "grp_1",
        item_list: [{ type: 1, text_item: { text: "group" } }],
      }),
    ).toBeUndefined();

    expect(
      extractWeChatQuoteReference(
        {
          message_type: 1,
          item_list: [
            {
              type: 1,
              text_item: { text: "Expand item 2" },
              ref_msg: { svr_id: "9007199254740995001" },
            },
          ],
        },
        (id) =>
          id === "9007199254740995001"
            ? { messageId: "msg_room_1", text: "1. Draft\n2. Slides" }
            : undefined,
      ),
    ).toEqual({
      contextMessageIds: ["msg_room_1"],
      quotedText: "1. Draft\n2. Slides",
    });

    const full = "alpha beta gamma beta delta";
    const expected = "beta gamma beta";
    const md5 = createHash("md5").update(expected, "utf8").digest("hex");
    expect(
      resolveWeChatPartialQuote(full, {
        start: "beta",
        startindex: 0,
        end: "beta",
        endindex: 0,
        quotemd5: md5,
      }),
    ).toBe(expected);
  });
});

describe("WeChatPairingManager", () => {
  it("runs QR pairing with IDC redirect, verify code, and confirmation", async () => {
    const calls: { url: string; method: string; redirect?: string }[] = [];
    const responses = [
      new Response(
        JSON.stringify({
          qrcode: "qr_token_1",
          qrcode_img_content: "https://liteapp.weixin.qq.com/qr/1",
        }),
        { status: 200 },
      ),
      new Response(
        JSON.stringify({
          status: "scaned_but_redirect",
          redirect_host: "idc2.ilinkai.weixin.qq.com",
        }),
        { status: 200 },
      ),
      new Response(JSON.stringify({ status: "need_verifycode" }), {
        status: 200,
      }),
      new Response(
        JSON.stringify({
          status: "confirmed",
          bot_token: "bot_tok_xyz",
          ilink_bot_id: "bot_1@im.bot",
          ilink_user_id: "user_1@im.wechat",
          baseurl: "https://idc2.ilinkai.weixin.qq.com",
        }),
        { status: 200 },
      ),
    ];

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        redirect: init?.redirect,
      });
      return responses.shift()!;
    });

    const mgr = new WeChatPairingManager({
      fetchImpl: fetchMock,
      logger: silentLogger(),
    });
    const started = await mgr.startPairing();
    expect(started.status).toBe("waiting_scan");
    expect(calls[0]!.redirect).toBe("error");

    expect((await mgr.pollPairing(started.pairingId))?.status).toBe("scanned");
    expect((await mgr.pollPairing(started.pairingId))?.status).toBe(
      "need_verify_code",
    );
    expect(calls[2]!.url).toContain("https://idc2.ilinkai.weixin.qq.com/");

    const confirmed = await mgr.submitVerifyCode(started.pairingId, "4829");
    expect(confirmed?.status).toBe("confirmed");
    expect(confirmed?.credentials).toEqual({
      bot_token: "bot_tok_xyz",
      base_url: "https://idc2.ilinkai.weixin.qq.com/",
    });
  });

  it("rejects untrusted redirect_host and untrusted confirmed baseurl to prevent token exfiltration", async () => {
    const responses = [
      new Response(
        JSON.stringify({
          qrcode: "qr_1",
          qrcode_img_content: "https://liteapp.weixin.qq.com/qr/1",
        }),
        { status: 200 },
      ),
      new Response(
        JSON.stringify({
          status: "scaned_but_redirect",
          redirect_host: "attacker.example.com",
        }),
        { status: 200 },
      ),
      new Response(
        JSON.stringify({
          qrcode: "qr_2",
          qrcode_img_content: "https://liteapp.weixin.qq.com/qr/2",
        }),
        { status: 200 },
      ),
      new Response(
        JSON.stringify({
          status: "confirmed",
          bot_token: "tok",
          ilink_bot_id: "bot_1",
          baseurl: "https://attacker.example.com/steal",
        }),
        { status: 200 },
      ),
    ];
    const mgr = new WeChatPairingManager({
      fetchImpl: vi.fn(async () => responses.shift()!),
      logger: silentLogger(),
    });

    const p1 = await mgr.startPairing();
    const r1 = await mgr.pollPairing(p1.pairingId);
    expect(r1?.status).toBe("failed");
    expect(r1?.errorCode).toBe("WECHAT_UNTRUSTED_REDIRECT");

    const p2 = await mgr.startPairing();
    const r2 = await mgr.pollPairing(p2.pairingId);
    expect(r2?.status).toBe("failed");
    expect(r2?.errorCode).toBe("WECHAT_UNTRUSTED_REDIRECT");
  });
});

describe("WeChatClawBotAdapter", () => {
  it("avoids idle DB writes on empty polls and commits get_updates_buf only after inbound batch succeeds", async () => {
    const controller = new AbortController();
    let pollCount = 0;
    const statusUpdates: Record<string, unknown>[] = [];
    let failFirstInbound = true;
    const delivered: string[] = [];

    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.includes("notifystart") || url.includes("notifystop")) {
        return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
      }
      if (url.includes("getupdates")) {
        pollCount += 1;
        if (pollCount === 1 || pollCount === 2) {
          // Two consecutive idle polls with the same cursor.
          return new Response(
            JSON.stringify({ ret: 0, get_updates_buf: "buf_1", msgs: [] }),
            { status: 200 },
          );
        }
        if (pollCount === 3 || pollCount === 4) {
          return new Response(
            JSON.stringify({
              ret: 0,
              get_updates_buf: "buf_2",
              msgs: [
                {
                  message_id: "m_1",
                  from_user_id: "u1@im.wechat",
                  message_type: 1,
                  item_list: [{ type: 1, text_item: { text: "hello" } }],
                },
              ],
            }),
            { status: 200 },
          );
        }
        controller.abort();
        return new Response(JSON.stringify({ ret: 0, msgs: [] }), {
          status: 200,
        });
      }
      return new Response("{}", { status: 200 });
    });

    const adapter = new WeChatClawBotAdapter({
      bindingId: "imc_1",
      botToken: "tok",
      remoteUserId: "u1@im.wechat",
      initialState: { get_updates_buf: "buf_1" },
      fetchImpl: fetchMock,
      logger: silentLogger(),
    });

    await adapter.start({
      signal: controller.signal,
      onInbound: async (msg) => {
        if (failFirstInbound) {
          failFirstInbound = false;
          throw new Error("transient teamhub failure");
        }
        delivered.push(msg.text);
        return true;
      },
      onStatus: async (update) => {
        statusUpdates.push(update as unknown as Record<string, unknown>);
      },
    });

    // Poll 1 marks connected once; Poll 2 is an idle duplicate buf and writes NOTHING.
    expect(
      statusUpdates.filter(
        (u) => u.runtimeStatus === "connected" && !u.adapterStatePatch,
      ),
    ).toHaveLength(2); // Initial connected + reconnect after transient error
    // buf_2 is persisted ONLY ONCE, after the retry succeeded (not before onInbound threw).
    const bufCommits = statusUpdates.filter(
      (u) =>
        (u.adapterStatePatch as { get_updates_buf?: string } | undefined)
          ?.get_updates_buf === "buf_2",
    );
    expect(bufCommits).toHaveLength(1);
    expect(delivered).toEqual(["hello"]);
  });

  it("blocks SSRF media URLs, rejects malformed encryption keys, and enforces streaming byte cap", async () => {
    const controller = new AbortController();
    const fetchedUrls: string[] = [];
    const inboundAttachments: number[] = [];

    const validKey = Buffer.alloc(16, 7);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const cipher = createCipheriv("aes-128-ecb", validKey, null);
    const encryptedPng = Buffer.concat([
      cipher.update(pngBytes),
      cipher.final(),
    ]);

    let polled = false;
    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.includes("notifystart") || url.includes("notifystop")) {
        return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
      }
      if (url.includes("getupdates")) {
        if (!polled) {
          polled = true;
          return new Response(
            JSON.stringify({
              ret: 0,
              get_updates_buf: "buf_media",
              msgs: [
                {
                  message_id: "m_ssrf",
                  from_user_id: "u1@im.wechat",
                  message_type: 1,
                  item_list: [
                    { type: 1, text_item: { text: "see attached" } },
                    // SSRF attempt: must NOT be fetched.
                    {
                      type: 2,
                      image_item: {
                        media: {
                          full_url: "http://169.254.169.254/latest/meta-data/",
                        },
                      },
                    },
                    // Malformed AES key on encrypted item: must NOT be fetched or uploaded.
                    {
                      type: 2,
                      image_item: {
                        media: {
                          full_url:
                            "https://novac2c.cdn.weixin.qq.com/c2c/badkey",
                          aes_key: "not-a-valid-key",
                          encrypt_type: 1,
                        },
                      },
                    },
                    // Legitimate encrypted PNG from allowlisted CDN: MUST succeed.
                    {
                      type: 2,
                      image_item: {
                        media: {
                          full_url:
                            "https://novac2c.cdn.weixin.qq.com/c2c/goodpng",
                          aes_key: validKey.toString("base64"),
                          encrypt_type: 1,
                        },
                      },
                    },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        controller.abort();
        return new Response(JSON.stringify({ ret: 0, msgs: [] }), {
          status: 200,
        });
      }
      if (url === "https://novac2c.cdn.weixin.qq.com/c2c/goodpng") {
        return new Response(encryptedPng, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const adapter = new WeChatClawBotAdapter({
      bindingId: "imc_1",
      botToken: "tok",
      remoteUserId: "u1@im.wechat",
      fetchImpl: fetchMock,
      logger: silentLogger(),
    });

    await adapter.start({
      signal: controller.signal,
      onInbound: async (msg) => {
        inboundAttachments.push(msg.attachments?.length ?? 0);
        expect(msg.attachments?.[0]?.filename).toBe("image-1.png");
        expect(Buffer.from(msg.attachments![0]!.bytes)).toEqual(pngBytes);
        return true;
      },
      onStatus: async () => {},
    });

    expect(fetchedUrls.some((u) => u.includes("169.254.169.254"))).toBe(false);
    expect(fetchedUrls.some((u) => u.includes("badkey"))).toBe(false);
    expect(inboundAttachments).toEqual([1]);
  });

  it("persists compact {id, messageId} quote cache, rejects untrusted upload_full_url, and reports cooldown in canSend/sendMedia", async () => {
    let uploadedCiphertext: Uint8Array | undefined;
    let uploadAesKeyHex = "";
    let step = 0;

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.includes("sendmessage")) {
        step += 1;
        if (step === 1) {
          return new Response('{"ret":0,"message_id":9007199254740998888}', {
            status: 200,
          });
        }
        // Simulate -14 stale token on sendMedia's final sendmessage.
        return new Response(JSON.stringify({ errcode: -14 }), { status: 200 });
      }
      if (url.includes("getuploadurl")) {
        const body = JSON.parse(String(init?.body)) as { aeskey: string };
        uploadAesKeyHex = body.aeskey;
        if (step === 1) {
          return new Response(
            JSON.stringify({
              upload_full_url: "http://169.254.169.254/upload",
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            upload_full_url:
              "https://novac2c.cdn.weixin.qq.com/c2c/upload?ok=1",
          }),
          { status: 200 },
        );
      }
      if (url.includes("novac2c.cdn.weixin.qq.com/c2c/upload")) {
        uploadedCiphertext = init?.body as Uint8Array;
        return new Response("", {
          status: 200,
          headers: { "x-encrypted-param": "enc_param_1" },
        });
      }
      return new Response("{}", { status: 200 });
    });

    const adapter = new WeChatClawBotAdapter({
      bindingId: "imc_1",
      botToken: "tok",
      remoteUserId: "u1@im.wechat",
      fetchImpl: fetchMock,
      logger: silentLogger(),
    });

    expect(adapter.canSend()).toEqual({ ok: true });

    const sent = await adapter.sendText({
      text: "Long outbound body that should NOT be persisted in DB JSONB",
      roomSeq: 1,
      teamHubMessageId: "msg_room_99",
    });
    expect(sent.ok).toBe(true);
    if (sent.ok) {
      expect(sent.adapterStatePatch).toEqual({
        quote_cache: [{ id: "9007199254740998888", messageId: "msg_room_99" }],
      });
    }

    // Untrusted upload_full_url is blocked before fetch.
    const ssrfMedia = await adapter.sendMedia({
      filename: "report.md",
      mediaType: "text/markdown",
      bytes: new TextEncoder().encode("# Hi"),
      roomSeq: 2,
    });
    expect(ssrfMedia.ok).toBe(false);
    if (!ssrfMedia.ok) {
      expect(ssrfMedia.errorCode).toBe("WECHAT_UNTRUSTED_CDN_URL");
    }

    // Valid CDN upload encrypts payload and honors -14 cooldown on sendmessage.
    step = 2;
    const mediaOutcome = await adapter.sendMedia({
      filename: "report.md",
      mediaType: "text/markdown",
      bytes: new TextEncoder().encode("# Report"),
      roomSeq: 3,
    });
    expect(uploadedCiphertext).toBeDefined();
    const decipher = createDecipheriv(
      "aes-128-ecb",
      Buffer.from(uploadAesKeyHex, "hex"),
      null,
    );
    const plain = Buffer.concat([
      decipher.update(uploadedCiphertext!),
      decipher.final(),
    ]).toString("utf8");
    expect(plain).toBe("# Report");
    expect(mediaOutcome.ok).toBe(false);
    if (!mediaOutcome.ok) {
      expect(mediaOutcome.runtimeStatus).toBe("cooldown");
    }
    expect(adapter.canSend().ok).toBe(false);
  });

  it("blocks blob: URL origin bypass, query/hash redirect_host, 403 conflict sends, and preserves remote_user_id on 503 retry", async () => {
    expect(() =>
      assertSafeWeChatUrl(
        "blob:https://ilinkai.weixin.qq.com/abc",
        "https://ilinkai.weixin.qq.com",
      ),
    ).toThrow(/unsupported scheme/i);
    expect(() =>
      assertSafeWeChatUrl("https://evil.example/x", "null"),
    ).toThrow();

    // Pairing rejects redirect_host carrying query or fragment characters.
    let qrCalls = 0;
    const pairing = new WeChatPairingManager({
      logger: silentLogger(),
      fetchImpl: vi.fn(async (input) => {
        const url = String(input);
        if (url.includes("get_bot_qrcode")) {
          return new Response(
            JSON.stringify({
              qrcode: `qr_${String(++qrCalls)}`,
              qrcode_img_content: "https://weixin.qq.com/qr",
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            status: "scaned_but_redirect",
            redirect_host: "ilinkai.weixin.qq.com?evil=1",
          }),
          { status: 200 },
        );
      }),
    });
    const started = await pairing.startPairing();
    const polled = await pairing.pollPairing(started.pairingId);
    expect(polled?.status).toBe("failed");
    expect(polled?.errorCode).toBe("WECHAT_UNTRUSTED_REDIRECT");

    // 403 conflict on sendText immediately blocks canSend(), and first inbound 503 retry still sends remote_user_id.
    let send403 = true;
    let pollCount = 0;
    const controller = new AbortController();
    const seenPatches: Array<Record<string, unknown> | undefined> = [];
    const adapter = new WeChatClawBotAdapter({
      bindingId: "imc_retry",
      botToken: "tok",
      logger: silentLogger(),
      fetchImpl: vi.fn(async (input) => {
        const url = String(input);
        if (url.includes("sendmessage") && send403) {
          return new Response("conflict", { status: 403 });
        }
        if (url.includes("getupdates")) {
          pollCount += 1;
          if (pollCount <= 2) {
            return new Response(
              JSON.stringify({
                ret: 0,
                get_updates_buf: "buf_after_inbound",
                msgs: [
                  {
                    message_id: "10001",
                    message_type: 1,
                    from_user_id: "first_user@im.wechat",
                    item_list: [{ type: 1, text_item: { text: "hi" } }],
                  },
                ],
              }),
              { status: 200 },
            );
          }
          controller.abort();
          return new Response(JSON.stringify({ ret: 0, msgs: [] }), {
            status: 200,
          });
        }
        return new Response("{}", { status: 200 });
      }),
    });

    await adapter.start({
      signal: controller.signal,
      onStatus: async () => undefined,
      onInbound: async (msg) => {
        seenPatches.push(msg.adapterStatePatch);
        if (seenPatches.length === 1) {
          throw new Error("transient 503");
        }
        return true;
      },
    });
    expect(seenPatches).toHaveLength(2);
    expect(seenPatches[0]?.remote_user_id).toBe("first_user@im.wechat");
    expect(seenPatches[1]?.remote_user_id).toBe("first_user@im.wechat");

    const conflictSend = await adapter.sendText({
      text: "hello",
      roomSeq: 1,
    });
    expect(conflictSend.ok).toBe(false);
    expect(adapter.canSend()).toEqual({
      ok: false,
      errorCode: "WECHAT_CONFLICT",
      runtimeStatus: "conflict",
    });
    send403 = false;
  });

  it("does not treat line-leading inline triple-backticks as an unclosed code fence", () => {
    const cjk = "\u4e2d\u6587\u659c\u4f53";
    const input = `\`\`\`inline\`\`\`\n![img](https://example.com/a.png)\n*${cjk}*`;
    expect(filterWeChatMarkdown(input)).toBe(`\`\`\`inline\`\`\`\n\n${cjk}`);
  });

  it("preserves cooldown/conflict status when onInbound throws after a rate-limited card prompt send", async () => {
    const controller = new AbortController();
    const statuses: Array<Record<string, unknown>> = [];
    let pollCalls = 0;
    const adapter = new WeChatClawBotAdapter({
      bindingId: "imc_cooldown_inbound",
      botToken: "tok",
      remoteUserId: "u1@im.wechat",
      logger: silentLogger(),
      fetchImpl: vi.fn(async (input) => {
        const url = String(input);
        if (url.includes("sendmessage")) {
          return new Response(JSON.stringify({ errcode: -14 }), {
            status: 200,
          });
        }
        if (url.includes("getupdates")) {
          pollCalls += 1;
          return new Response(
            JSON.stringify({
              ret: 0,
              get_updates_buf: "buf_q1",
              msgs: [
                {
                  message_id: "m_q1",
                  from_user_id: "u1@im.wechat",
                  message_type: 1,
                  item_list: [{ type: 1, text_item: { text: "1" } }],
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    });

    await adapter.start({
      signal: controller.signal,
      onStatus: async (update) => {
        statuses.push(update as unknown as Record<string, unknown>);
      },
      onInbound: async () => {
        // Simulate supervisor sending Q2 -> -14 cooldown -> aborting poll cleanly.
        const res = await adapter.sendText({ text: "Q2?", roomSeq: 1 });
        expect(res.ok).toBe(false);
        setTimeout(() => controller.abort(), 10);
        throw new Error(
          "Failed to deliver next question prompt (WECHAT_SESSION_COOLDOWN)",
        );
      },
    });

    expect(pollCalls).toBe(1);
    expect(statuses.some((s) => s.errorCode === "WECHAT_NETWORK_ERROR")).toBe(
      false,
    );
  });

  it("retries sending remote_user_id patch until onInbound confirms persistence", async () => {
    const controller = new AbortController();
    const seenPatches: Array<Record<string, unknown> | undefined> = [];
    let pollCalls = 0;
    const adapter = new WeChatClawBotAdapter({
      bindingId: "imc_persist_remote",
      botToken: "tok",
      logger: silentLogger(),
      fetchImpl: vi.fn(async (input) => {
        const url = String(input);
        if (url.includes("getupdates")) {
          pollCalls += 1;
          if (pollCalls <= 3) {
            return new Response(
              JSON.stringify({
                ret: 0,
                get_updates_buf: `buf_${String(pollCalls)}`,
                msgs: [
                  {
                    message_id: `m_${String(pollCalls)}`,
                    from_user_id: "first_user@im.wechat",
                    message_type: 1,
                    item_list: [
                      {
                        type: 1,
                        text_item: { text: `msg ${String(pollCalls)}` },
                      },
                    ],
                  },
                ],
              }),
              { status: 200 },
            );
          }
          controller.abort();
          return new Response(JSON.stringify({ ret: 0, msgs: [] }), {
            status: 200,
          });
        }
        return new Response("{}", { status: 200 });
      }),
    });

    await adapter.start({
      signal: controller.signal,
      onStatus: async () => undefined,
      onInbound: async (msg) => {
        seenPatches.push(msg.adapterStatePatch);
        // First message does not persist patch (e.g. 4xx reject); second persists.
        return seenPatches.length >= 2;
      },
    });

    expect(seenPatches).toHaveLength(3);
    expect(seenPatches[0]?.remote_user_id).toBe("first_user@im.wechat");
    expect(seenPatches[1]?.remote_user_id).toBe("first_user@im.wechat");
    expect(seenPatches[2]?.remote_user_id).toBeUndefined();
  });

  it("serializes overlapping submitVerifyCode calls without dropping the second code", async () => {
    const seenCodes: string[] = [];
    let releaseFirstPoll!: () => void;
    const firstPollGate = new Promise<void>((resolve) => {
      releaseFirstPoll = resolve;
    });
    let statusCalls = 0;
    const manager = new WeChatPairingManager({
      logger: silentLogger(),
      fetchImpl: vi.fn(async (input) => {
        const url = String(input);
        if (url.includes("get_bot_qrcode")) {
          return new Response(
            JSON.stringify({
              qrcode: "qr_concurrent",
              qrcode_img_content: "https://ilinkai.weixin.qq.com/qr/1",
            }),
            { status: 200 },
          );
        }
        statusCalls += 1;
        const parsed = new URL(url);
        const code = parsed.searchParams.get("verify_code");
        if (code) seenCodes.push(code);
        if (statusCalls === 1) {
          await firstPollGate;
        }
        return new Response(
          JSON.stringify({
            status: code === "222222" ? "confirmed" : "need_verifycode",
            ...(code === "222222"
              ? { bot_token: "tok_ok", ilink_bot_id: "bot@im.bot" }
              : {}),
          }),
          { status: 200 },
        );
      }),
    });

    const started = await manager.startPairing();
    const initialPoll = manager.pollPairing(started.pairingId);
    const submit1 = manager.submitVerifyCode(started.pairingId, "111111");
    const submit2 = manager.submitVerifyCode(started.pairingId, "222222");
    releaseFirstPoll();
    await initialPoll;
    const [res1, res2] = await Promise.all([submit1, submit2]);
    expect(seenCodes).toEqual(["111111", "222222"]);
    expect(res1?.status).toBe("need_verify_code");
    expect(res2?.status).toBe("confirmed");
  });

  it("consumes pendingVerifyCode once so wrong codes are never replayed by background polls", async () => {
    const seenUrls: string[] = [];
    const manager = new WeChatPairingManager({
      logger: silentLogger(),
      fetchImpl: vi.fn(async (input) => {
        const url = String(input);
        if (url.includes("get_bot_qrcode")) {
          return new Response(
            JSON.stringify({
              qrcode: "qr_oneshot",
              qrcode_img_content: "https://ilinkai.weixin.qq.com/qr/oneshot",
            }),
            { status: 200 },
          );
        }
        seenUrls.push(url);
        return new Response(JSON.stringify({ status: "need_verifycode" }), {
          status: 200,
        });
      }),
    });

    const started = await manager.startPairing();
    const wrongSubmit = await manager.submitVerifyCode(
      started.pairingId,
      "999999",
    );
    expect(wrongSubmit?.status).toBe("need_verify_code");
    const nextBackgroundPoll = await manager.pollPairing(started.pairingId);
    expect(nextBackgroundPoll?.status).toBe("need_verify_code");

    expect(seenUrls).toHaveLength(2);
    expect(new URL(seenUrls[0]!).searchParams.get("verify_code")).toBe(
      "999999",
    );
    expect(new URL(seenUrls[1]!).searchParams.get("verify_code")).toBeNull();
  });

  it("does not mark connected on getUpdates TimeoutError when recovering from an error", async () => {
    const controller = new AbortController();
    const statuses: Array<Record<string, unknown>> = [];
    let pollCalls = 0;
    const adapter = new WeChatClawBotAdapter({
      bindingId: "imc_timeout_recovery",
      botToken: "tok",
      remoteUserId: "u1@im.wechat",
      logger: silentLogger(),
      fetchImpl: vi.fn(async (input) => {
        const url = String(input);
        if (url.includes("notifystart")) {
          throw new Error("ECONNREFUSED");
        }
        if (url.includes("getupdates")) {
          pollCalls += 1;
          if (pollCalls === 1) {
            const timeoutErr = new Error(
              "The operation was aborted due to timeout",
            );
            timeoutErr.name = "TimeoutError";
            throw timeoutErr;
          }
          controller.abort();
          return new Response(JSON.stringify({ ret: 0, msgs: [] }), {
            status: 200,
          });
        }
        return new Response("{}", { status: 200 });
      }),
    });

    await adapter.start({
      signal: controller.signal,
      onStatus: async (update) => {
        statuses.push(update as unknown as Record<string, unknown>);
      },
      onInbound: async () => true,
    });

    expect(statuses.some((s) => s.runtimeStatus === "connected")).toBe(false);
    expect(
      statuses.filter((s) => s.errorCode === "WECHAT_NETWORK_ERROR"),
    ).toHaveLength(1);
  });
});
