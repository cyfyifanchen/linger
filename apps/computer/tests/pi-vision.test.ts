import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const cli = fileURLToPath(
  new URL(
    "../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
    import.meta.url,
  ),
);
const extension = fileURLToPath(
  new URL("../tools/pi-mcp.mjs", import.meta.url),
);
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGJigAI4AxAAAP//AEgABdCvTH4AAAAASUVORK5CYII=";
const alternatePNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const image = { type: "image", mimeType: "image/png", data: png };
const literal = 'plain text about "image_url" and "input_image"';
const injected = "https://images.example.com/fixture.png";
const provider = "localmodels-byok";
const apis = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
] as const;
type Api = (typeof apis)[number];
type Reply =
  | "read"
  | "offsetRead"
  | "liveCapture"
  | "navigate"
  | "newAction"
  | "heartbeat"
  | "emptyDelta"
  | "reasoning"
  | "reasoning_content"
  | "reasoning_text"
  | "reasoning.summary"
  | "reasoning.text"
  | "reasoning.encrypted"
  | "whitespace"
  | "textNavigation"
  | "redirect"
  | "serverOverflow"
  | "serverFailure"
  | "prefill"
  | "capture"
  | "stop"
  | "stall"
  | "stallStream"
  | "progress"
  | "multilineLF"
  | "multilineCR"
  | "multilineCRLF"
  | "oversizedThenProgress"
  | "length"
  | "overflow"
  | "proseOverflow"
  | "disconnect"
  | 404
  | 413
  | 503
  | "cancel"
  | 400
  | 500;
interface RpcResult {
  requests: string[];
  frames: Frame[];
  jsonl: string;
  captures: string;
}

interface Frame {
  type: string;
  id?: string;
  title?: string;
  statusKey?: string;
  statusText?: string;
  aborted?: boolean;
  message?: { role: string; stopReason?: string };
}

function history(root: string, api: Api, adjacent: boolean) {
  const calls = ["normal", "failed"].map((id) => ({
    type: "toolCall",
    id,
    name: "read",
    arguments: { path: "shot.png" },
  }));
  const messages = [
    { role: "user", content: [{ type: "text", text: literal }, image] },
    {
      role: "assistant",
      api,
      model: "fixture",
      provider,
      content: calls,
      stopReason: "toolUse",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
      },
    },
    ...calls.map((call) => ({
      role: "toolResult",
      toolCallId: call.id,
      toolName: "read",
      content: [{ type: "text", text: call.id + " text" }, image],
      isError: call.id === "failed",
    })),
  ];
  return [
    {
      type: "session",
      version: 3,
      id: "fixture",
      cwd: root,
      timestamp: new Date().toISOString(),
    },
    ...(adjacent
      ? [
          {
            role: "user",
            content: [
              { type: "text", text: literal },
              image,
              image,
              { ...image, data: alternatePNG },
            ],
          },
        ]
      : messages
    ).map((message, index) => ({
      type: "message",
      timestamp: new Date().toISOString(),
      id: String(index + 1),
      parentId: index ? String(index) : null,
      message: { ...message, timestamp: Date.now() },
    })),
  ]
    .map((row) => JSON.stringify(row) + "\n")
    .join("");
}

async function fixture(
  api: Api,
  run: (
    rpc: (
      vision: boolean,
      responder: (request: number) => Reply,
      inject?:
        | boolean
        | "switch"
        | "nested"
        | "remove"
        | "mask"
        | "toolInput"
        | "generated"
        | "interpreter"
        | "opaqueInvocations"
        | "lastOnly"
        | "folded"
        | "opaque"
        | "latest"
        | "subset",
      endpointPath?: string,
      credential?: string,
    ) => Promise<RpcResult>,
  ) => Promise<void>,
  seed: boolean | "adjacent" = false,
  runtimeProvider = provider,
  compact = false,
) {
  const root = await mkdtemp(join(tmpdir(), "pi-vision-"));
  const agentDir = join(root, "agent");
  await mkdir(agentDir);
  const file = join(root, "session.jsonl");
  const extra = join(root, "inject.mjs");
  const capture = join(root, "capture.mjs");
  const evidence = join(root, "evidence.txt");
  const requests: string[] = [];
  let respond: (request: number) => Reply = () => 400;
  let cancel: () => void;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (part: string) => {
      body += part;
    });
    req.on("end", () => {
      requests.push(body);
      const reply = respond(requests.length);
      if (reply === "stall") return;
      if (reply === "redirect") {
        res.writeHead(307, { location: "/other/chat/completions" });
        res.end();
        return;
      }
      if (reply === "heartbeat" || reply === "emptyDelta") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.flushHeaders();
        const timer = setInterval(() => {
          res.write(
            reply === "heartbeat"
              ? ': heartbeat\n\nevent: ping\ndata: {"type":"ping"}\n\n'
              : 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":""}\n\n',
          );
        }, 150);
        const limit = setTimeout(() => res.end("data: [DONE]\n\n"), 2600);
        res.on("close", () => {
          clearInterval(timer);
          clearTimeout(limit);
        });
        return;
      }
      if (reply === "stallStream") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.flushHeaders();
        return;
      }
      if (reply === "cancel") {
        cancel();
        return;
      }
      if (reply === "disconnect") {
        res.destroy();
        return;
      }
      if (
        reply === "overflow" ||
        reply === "proseOverflow" ||
        reply === "serverOverflow"
      ) {
        res.writeHead(reply === "serverOverflow" ? 500 : 400, {
          "content-type": "application/json",
        });
        res.end(
          JSON.stringify({
            error:
              reply !== "overflow"
                ? {
                    type: "invalid_request_error",
                    message: "prompt is too long: 86000 tokens > 65536 maximum",
                  }
                : {
                    code: "context_length_exceeded",
                    message:
                      "This model\u0027s maximum context length is 1024 tokens. Please reduce the length of the messages.",
                  },
          }),
        );
        return;
      }
      if (typeof reply === "number" || reply === "serverFailure") {
        res.writeHead(reply === "serverFailure" ? 500 : reply, {
          "content-type": "application/json",
        });
        res.end(
          JSON.stringify({
            error: {
              type: reply === 400 ? "invalid_request_error" : "server_error",
              message:
                reply === "serverFailure"
                  ? "Internal server error"
                  : "fixture rejection",
            },
          }),
        );
        return;
      }
      const navigating =
        reply === "navigate" ||
        reply === "newAction" ||
        reply === "whitespace" ||
        reply === "textNavigation";
      const capturing = reply === "capture" || reply === "liveCapture";
      const action = {
        code:
          reply === "newAction" && requests.length > 3
            ? "openItem()"
            : "inspect()",
        navigate: reply === "navigate",
      };
      if (reply === "whitespace") action.code += " ".repeat(requests.length);
      if (reply === "textNavigation") action.code = "goToPage2()";
      const readInput = {
        path: "shot.png",
        ...(reply === "offsetRead" ? { offset: requests.length } : {}),
      };
      const call = {
        index: 0,
        id: "call_" + requests.length,
        type: "function",
        function: {
          name: navigating
            ? "mcp__computer__ui_exec"
            : capturing
              ? "mcp__computer__capture"
              : "read",
          arguments: JSON.stringify(
            navigating
              ? action
              : capturing
                ? { live: reply === "liveCapture" }
                : readInput,
          ),
        },
      };
      const toolCall =
        reply === "read" || reply === "offsetRead" || capturing || navigating;
      const delta = toolCall
        ? { role: "assistant", tool_calls: [call] }
        : { role: "assistant", content: "done" };
      const chunk = (data: object, reason: string | null) =>
        "data: " +
        JSON.stringify({
          id: "fixture",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: data, finish_reason: reason }],
        }) +
        "\n\n";
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (reply === "stop" && api === "openai-responses") {
        const item = {
          type: "message",
          role: "assistant",
          id: "msg",
          content: [{ type: "output_text", text: "done", annotations: [] }],
        };
        const events = [
          { type: "response.output_item.done", output_index: 0, item },
          {
            type: "response.completed",
            response: { id: "resp", status: "completed", output: [item] },
          },
        ];
        res.end(
          events
            .map((event) => "data: " + JSON.stringify(event) + "\n\n")
            .join(""),
        );
        return;
      }
      if (reply === "prefill") {
        const progress = (done: number) =>
          "data: " +
          JSON.stringify({
            strata_progress: {
              stage: "prefilling",
              prefill_done: done,
              prefill_total: 20,
            },
          }) +
          "\n\n";
        res.write(progress(1));
        setTimeout(() => res.write(progress(8)), 300);
        setTimeout(() => res.write(progress(16)), 600);
        setTimeout(
          () =>
            res.end(
              chunk(delta, null) + chunk({}, "stop") + "data: [DONE]\n\n",
            ),
          900,
        );
        return;
      }
      if (
        reply === "reasoning" ||
        reply === "reasoning_text" ||
        reply === "reasoning_content" ||
        reply === "reasoning.summary" ||
        reply === "reasoning.text" ||
        reply === "reasoning.encrypted"
      ) {
        const field =
          reply === "reasoning.encrypted"
            ? "data"
            : reply.slice("reasoning.".length);
        const reasoning = chunk(
          reply.startsWith("reasoning.")
            ? { reasoning_details: [{ type: reply, [field]: "thinking" }] }
            : { [reply]: "thinking" },
          null,
        );
        res.write(reasoning);
        setTimeout(() => res.write(reasoning), 300);
        setTimeout(() => res.write(reasoning), 600);
        setTimeout(
          () =>
            res.end(
              chunk(delta, null) + chunk({}, "stop") + "data: [DONE]\n\n",
            ),
          900,
        );
        return;
      }
      if (reply === "oversizedThenProgress") {
        // Send an oversized (>64 KiB) valid SSE JSON event split across chunks,
        // terminate its event with a split CRLF + blank line, then stream
        // valid split-CRLF progress events that keep the idle budget alive.
        const oversizedChunk =
          'data: {"choices":[],"pad":"' + "x".repeat(40_000);
        const progress = chunk({ content: "progress" }, null)
          .replace('"choices"', '\ndata: "choices"')
          .replaceAll("\n", "\r\n");
        const boundary = progress.indexOf("\r\n") + 1;
        res.write(oversizedChunk);
        setTimeout(() => res.write("y".repeat(40_000) + '"}\r'), 50);
        setTimeout(() => res.write("\n\r\n"), 100);
        for (const delay of [200, 450, 700]) {
          setTimeout(() => res.write(progress.slice(0, boundary)), delay);
          setTimeout(() => res.write(progress.slice(boundary)), delay + 40);
        }
        setTimeout(() => res.end(chunk({}, "stop") + "data: [DONE]\n\n"), 950);
        return;
      }
      if (
        reply === "multilineLF" ||
        reply === "multilineCR" ||
        reply === "multilineCRLF"
      ) {
        const newline = {
          multilineLF: "\n",
          multilineCR: "\r",
          multilineCRLF: "\r\n",
        }[reply];
        const progress = chunk({ content: "progress" }, null)
          .replace('"choices"', '\ndata: "choices"')
          .replaceAll("\n", newline);
        // Split CRLF between the two bytes inside each multiline event.
        const boundary = progress.indexOf(newline) + 1;
        for (const delay of [0, 300, 600]) {
          setTimeout(() => res.write(progress.slice(0, boundary)), delay);
          setTimeout(() => res.write(progress.slice(boundary)), delay + 50);
        }
        setTimeout(() => res.end(chunk({}, "stop") + "data: [DONE]\n\n"), 900);
        return;
      }
      if (reply === "progress") {
        res.write(chunk(delta, null));
        setTimeout(() => res.write(chunk({ content: " still" }, null)), 300);
        setTimeout(() => res.write(chunk({ content: " here" }, null)), 600);
        setTimeout(() => res.end(chunk({}, "stop") + "data: [DONE]\n\n"), 900);
        return;
      }
      const finish = reply === "length" ? "length" : "stop";
      res.end(
        chunk(delta, null) +
          chunk({}, toolCall ? "tool_calls" : finish) +
          "data: [DONE]\n\n",
      );
    });
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string")
      throw new Error("missing mock server address");
    const baseUrl =
      "http://" +
      addr.address +
      ":" +
      addr.port +
      (api === "anthropic-messages" ? "" : "/v1");
    if (seed) await writeFile(file, history(root, api, seed === "adjacent"));
    await writeFile(join(root, "shot.png"), Buffer.from(png, "base64"));
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        retry: { enabled: true, baseDelayMs: 5, provider: { timeoutMs: 650 } },
        compaction: { enabled: compact, keepRecentTokens: 64 },
      }),
    );
    await writeFile(evidence, "");
    await writeFile(
      capture,
      `
import {appendFile} from "node:fs/promises";
export default function(pi) {
  let page=0;
  let label="accessible label";
  pi.registerTool({
    name:"mcp__computer__ui_exec", label:"Navigate", description:"Inspect a page",
    parameters:{type:"object",properties:{code:{type:"string"},navigate:{type:"boolean"}}},
    async execute(id,args) {
      if(args.code==="goToPage2()"){
        label="page 2";
        return {content:[{type:"text",text:"navigated to page 2"}]};
      }
      if(args.code!==args.code.trim()) return {content:[{type:"text",text:"same page"},${JSON.stringify(image)}]};
      const screens=args.navigate ? ["list","dialog","list","item"] : ["list","list","list","item"];
      const text=args.code+" "+screens[page++];
      return {content:[{type:"text",text},${JSON.stringify(image)}]};
    },
  });
  pi.registerTool({
    name:"mcp__computer__capture", label:"Capture", description:"Capture evidence",
    parameters:{type:"object",properties:{live:{type:"boolean"}}},
    async execute(id,args) {
      await appendFile("evidence.txt","captured");
      const content=[{type:"text",text:args.live?"page "+(++page):label},${JSON.stringify(image)}];
      return {content,details:{fullOutputPath:"evidence.txt"},structuredContent:{content,structuredContent:{count:1}}};
    },
  });
}`,
    );
    const injection = `
 export default function (pi) {
  pi.on("context",({messages})=>({messages: [...messages,{role:"user",content:[{type:"image_url",image_url:{url:${JSON.stringify(injected)}}},{type:"input_image",image_url:${JSON.stringify(injected)}}]}]}))
  pi.on("before_provider_request",({payload})=>{
   const url=${JSON.stringify(injected)}
   const part=payload.input ? {type:"input_image",image_url:url}
     : payload.max_tokens && ${JSON.stringify(api)}==="anthropic-messages" ? {type:"image",source:{type:"url",url}}
     : {type:"image_url",image_url:{url}}
   const target=payload.input??payload.messages
   target.push({role:"user",content:[part,{type:"image",source:{type:"base64",data:${JSON.stringify(png)}}}]})
   target.push({role:"user",content:[{type:"tool_result",content:[part]}]})
   return payload
  })
 }`;
    await run(async (vision, responder, inject, endpointPath, credential) => {
      if (inject) {
        const hooks = {
          generated: `payload.input.unshift({type:"image_generation_call",id:"ig",status:"completed",result:"${png}"})`,
          interpreter: `payload.input.unshift({type:"code_interpreter_call",id:"ci",status:"completed",code:"",container_id:"c",outputs:[{type:"logs",logs:"hello"},{type:"image",url:"${injected}"}]})`,
          opaqueInvocations: `payload.messages.unshift({role:"assistant",content:["mcp_tool_use","server_tool_use","tool_use"].map(type=>({type,id:type,name:"fixture",input:{Input:"opaque",Content:"fixture",id:1,ID:2}}))})`,
          lastOnly: `const parts=payload.messages.flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(p=>p.type==="image_url");payload.messages=[{role:"user",content:[parts.at(-1)]}]`,
          toolInput: `payload.tools=[{type:"namespace",tools:[{type:"image_generation",input:[{type:"input_image",image_url:"data:image/png;base64,${png}"}]}]}]`,
          mask: `payload.tools=[{type:"image_generation",input_image_mask:{image_url:"data:image/png;base64,${png}"}}]`,
          folded: `payload.Messages = [{role:"user",content:[{type:"image_url", image_url:{url:"data:image/png;base64,${png}"}}]}]`,
          opaque:
            'payload.tools=[{type:"function",function:{name:"demo",parameters:{properties:{Input:{},Tools:{},Messages:{},Type:{}}}}}]',
          subset: `
            const part=payload.messages.flatMap(m=>Array.isArray(m.content)?m.content:[]).find(p=>p.type==="image_url");
            payload.messages=[{role:"user",content:[part]}];
          `,
          latest: `
            const parts=payload.messages.flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(p=>p.type==="image_url");
            if(parts.length>3) payload.messages=[{role:"user",content:[parts.at(-1)]}];
          `,
          switch: 'payload.model = "other"',
          remove: 'payload.messages = [{role:"user",content:"plain"}]',
          nested: `
          const part = {type:"image",source:{type:"base64",data:${JSON.stringify(png)}}}
          if(payload.input) payload.prompt={id:"fixture",variables:{photo:{type:"input_image",image_url:${JSON.stringify(injected)}}}};
          else if(${JSON.stringify(api)}==="anthropic-messages") payload.messages.push({role:"user",content:[{type:"document",source:{type:"content",content:[part]}}]});
          else payload.messages.push({role:"user",content:[[part]]});
         `,
        };
        await writeFile(
          extra,
          inject === true
            ? injection
            : `export default function(pi){pi.on("before_provider_request",({payload})=>{ ${hooks[inject]}; return payload })}`,
        );
      }
      respond = responder;
      requests.length = 0;
      const input = vision ? ["text", "image"] : ["text"];
      await writeFile(
        join(agentDir, "models.json"),
        JSON.stringify({
          providers: {
            [runtimeProvider]: {
              api,
              apiKey: credential ?? "fixture",
              baseUrl: baseUrl + (endpointPath ?? ""),
              models: [
                {
                  id: "fixture",
                  name: "Fixture",
                  input,
                  reasoning: false,
                  contextWindow: 65536,
                  maxTokens: 4096,
                },
              ],
            },
          },
        }),
      );
      const child = spawn(
        process.execPath,
        [
          cli,
          "--offline",
          "--mode",
          "rpc",
          "--session",
          file,
          "--model",
          runtimeProvider + "/fixture",
          "--no-extensions",
          "--no-mcp",
          "--no-approve",
          "--no-skills",
          "--no-prompt-templates",
          "--no-themes",
          "--no-context-files",
          "--system-prompt",
          "fixture",
          "--append-system-prompt",
          "",
          "--tools",
          "read,mcp__computer__capture,mcp__computer__ui_exec",
          "--extension",
          extension,
          "--extension",
          capture,
          ...(inject ? ["--extension", extra] : []),
        ],
        {
          cwd: root,
          env: {
            PATH: process.env.PATH,
            PI_CODING_AGENT_DIR: agentDir,
            PI_OFFLINE: "1",
          },
          timeout: 18000,
        },
      );
      const frames: Frame[] = [];
      const closed = once(child, "close");
      const lines = createInterface({ input: child.stdout });
      lines.on("line", (line) => {
        const frame = JSON.parse(line) as Frame;
        frames.push(frame);
        if (
          frame.type === "extension_ui_request" &&
          (frame.title === "linger.permission_review" ||
            frame.title === "linger.incomplete_response_retry_budget")
        ) {
          child.stdin.write(
            JSON.stringify({
              type: "extension_ui_response",
              id: frame.id,
              value: JSON.stringify({ allow: true }),
            }) + "\n",
          );
        }
        if (frame.type === "agent_settled") child.stdin.end();
      });
      let stderr = "";
      child.stderr.on("data", (part) => {
        stderr += part;
      });
      cancel = () => {
        child.stdin.write(JSON.stringify({ type: "abort" }) + "\n");
      };
      child.stdin.write(
        JSON.stringify({ type: "prompt", message: "continue" }) + "\n",
      );
      const [code] = await closed;
      expect(code, stderr).toBe(0);
      expect(frames.filter((f) => f.type === "extension_error")).toEqual([]);
      expect(frames.filter((f) => f.type === "agent_settled")).toHaveLength(1);
      return {
        requests: [...requests],
        frames,
        jsonl: await readFile(file, "utf8"),
        captures: await readFile(evidence, "utf8"),
      };
    });
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
}

it.each(apis)(
  "protects %s replay after a late payload hook",
  async (api) => {
    await fixture(
      api,
      async (rpc) => {
        const text = await rpc(false, () => 400, true);
        expect(text.requests).toHaveLength(1);
        const body = text.requests[0]!;
        expect(body).toContain(JSON.stringify(literal).slice(1, -1));
        expect(body).toContain("normal text");
        expect(body).toContain("failed text");
        expect(body).not.toContain(injected);
        expect(body).not.toContain(png);
        expect(body).not.toMatch(
          /"type"\s*:\s*"(image|input_image|image_url)"/,
        );
        expect(body).not.toContain("data:undefined");
        expect(text.jsonl).toContain(png);
        const supported = await rpc(true, () => 400);
        expect(supported.requests).toHaveLength(1);
        expect(supported.requests[0]!.split(png)).toHaveLength(4);
        expect(supported.requests[0]!.indexOf("normal text")).toBeLessThan(
          supported.requests[0]!.indexOf("failed text"),
        );
      },
      true,
    );
  },
  45000,
);

it("degrades real read results before persistence and bounds visual repetitions", async () => {
  await fixture("openai-completions", async (rpc) => {
    const result = await rpc(false, (n) => (n <= 6 ? "read" : "stop"));
    expect(result.requests.length).toBeLessThanOrEqual(4);
    expect(result.requests.length).toBeGreaterThan(1);
    expect(result.frames.find((f) => f.type === "agent_settled")?.aborted).toBe(
      false,
    );
    expect(result.requests.join("")).not.toContain(png);
    expect(result.jsonl).not.toContain(png);
    expect(result.jsonl).toContain("tool image omitted");
    const notices = result.frames.filter(
      (frame) => frame.statusKey === "linger.image_input_omitted",
    );
    expect(notices).toHaveLength(1);
    expect(JSON.parse(notices[0]!.statusText!)).toEqual({
      reason: "text_only",
    });
  });
}, 25000);

it("omits both copies of MCP pixels and keeps the accessible text and evidence", async () => {
  await fixture(
    "openai-completions",
    async (rpc) => {
      const result = await rpc(false, (n) => (n === 1 ? "capture" : "stop"));
      expect(result.requests).toHaveLength(2);
      expect(result.requests[0]).toContain("configured for text only");
      expect(result.requests[1]).toContain("accessible label");
      expect(result.requests.join("")).not.toContain(png);
      expect(result.jsonl).not.toContain(png);
      expect(result.jsonl).toContain("evidence.txt");
      expect(result.captures).toBe("captured");
    },
    false,
    "localmodels-lib-fixture",
  );
}, 25000);

it.each([400, 500, "stall", "stallStream"] as const)(
  "recovers in the same session after %s without repeating a tool",
  async (failure) => {
    await fixture("openai-completions", async (rpc) => {
      const stopped = await rpc(true, (n) => (n === 1 ? "capture" : failure));
      expect(stopped.requests).toHaveLength(2);
      expect(stopped.requests[1]).toContain(png);
      expect(stopped.frames.some((f) => f.type === "auto_retry_start")).toBe(
        false,
      );
      expect(stopped.jsonl).toContain(png);
      expect(
        stopped.frames
          .filter((frame) => frame.statusKey === "linger.image_input_omitted")
          .map((frame) => frame.statusText),
      ).toEqual([JSON.stringify({ reason: "image_request_failed" })]);
      const next = await rpc(true, () => "stop");
      expect(next.requests).toHaveLength(1);
      expect(next.requests[0]).not.toContain(png);
      expect(next.frames.some((f) => f.message?.stopReason === "stop")).toBe(
        true,
      );
      expect(next.captures).toBe("captured");
      expect(next.jsonl).toContain('"type":"context_edit"');
      expect(next.jsonl.match(/"role":"toolResult"/g)).toHaveLength(1);
    });
  },
  45000,
);

it("keeps retry reminder cleanup alongside image recovery edits", async () => {
  await fixture("openai-completions", async (rpc) => {
    const stopped = await rpc(true, (n) => {
      if (n === 1) return "capture";
      if (n === 2) return "length";
      return 400;
    });
    expect(stopped.requests).toHaveLength(3);
    const entries = stopped.jsonl
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const reminder = entries.find(
      (entry) => entry.customType === "linger.incomplete_response_retry",
    );
    const capture = entries.find(
      (entry) => entry.message?.role === "toolResult",
    );
    expect(entries.slice(-2)).toMatchObject([
      { type: "context_edit", targetId: reminder.id, replacement: null },
      { type: "context_edit", targetId: capture.id },
    ]);
    const next = await rpc(true, () => "stop");
    expect(next.requests).toHaveLength(1);
    expect(next.requests[0]).not.toContain(png);
    const reminderText = JSON.stringify(reminder.content).slice(1, -1);
    expect(stopped.requests[2]).toContain(reminderText);
    expect(next.requests[0]).not.toContain(reminderText);
    expect(next.captures).toBe("captured");
  });
}, 45000);

it.each(["proseOverflow", "serverOverflow"] as const)(
  "lets Pi compact %s before considering image recovery",
  async (failure) => {
    await fixture(
      "openai-completions",
      async (rpc) => {
        const result = await rpc(true, (n) => (n === 1 ? failure : "stop"));
        expect(
          result.frames.some((frame) => frame.type === "compaction_start"),
        ).toBe(true);
        expect(
          result.frames.some(
            (frame) => frame.statusKey === "linger.image_input_omitted",
          ),
        ).toBe(false);
        expect(result.jsonl).not.toContain(
          "image omitted after a failed image request",
        );
      },
      true,
      provider,
      true,
    );
  },
  25000,
);

it.each([
  "progress",
  "prefill",
  "reasoning",
  "reasoning_text",
  "reasoning_content",
  "reasoning.summary",
  "reasoning.text",
  "reasoning.encrypted",
] as const)(
  "keeps vision replies alive during %s",
  async (progress) => {
    await fixture(
      "openai-completions",
      async (rpc) => {
        const result = await rpc(true, () => progress);
        expect(result.requests).toHaveLength(1);
        expect(
          result.frames.some((f) => f.message?.stopReason === "stop"),
        ).toBe(true);
        expect(result.jsonl).not.toContain("image omitted");
      },
      true,
    );
  },
  25000,
);

it.each(["overflow", 404, 413, 503, "disconnect"] as const)(
  "preserves normal Pi error handling with images for %s",
  async (failure) => {
    await fixture(
      "openai-completions",
      async (rpc) => {
        const result = await rpc(true, (n) => (n === 1 ? failure : "stop"));
        expect(
          result.frames.some(
            (f) => f.statusKey === "linger.image_input_omitted",
          ),
        ).toBe(false);
        expect(result.jsonl).not.toContain("image omitted");
        expect(result.requests.every((body) => body.includes(png))).toBe(true);
        if (failure === 503 || failure === "disconnect")
          expect(result.requests.length).toBeGreaterThan(1);
      },
      true,
    );
  },
  25000,
);

it("retains previously accepted pictures and retries on a later service failure", async () => {
  await fixture(
    "openai-completions",
    async (rpc) => {
      const accepted = await rpc(true, () => "stop");
      expect(accepted.requests[0]?.split(png)).toHaveLength(4);
      const result = await rpc(true, (n) => (n === 1 ? 500 : "stop"));
      expect(result.requests.length).toBeGreaterThan(1);
      expect(result.requests.at(-1)?.split(png)).toHaveLength(4);
      expect(result.jsonl).not.toContain("image omitted");
      const failed = await rpc(true, (n) => (n === 1 ? "capture" : 400));
      expect(failed.requests[1]?.split(png)).toHaveLength(5);
      const continued = await rpc(true, () => "stop");
      expect(continued.requests).toHaveLength(1);
      expect(continued.requests[0]?.split(png)).toHaveLength(4);
      expect(continued.captures).toBe("captured");
    },
    true,
  );
}, 45000);

it("cancels a stalled image request and releases RPC", async () => {
  await fixture(
    "openai-completions",
    async (rpc) => {
      const { requests, frames } = await rpc(true, () => "cancel");
      expect(requests).toHaveLength(1);
      expect(frames.find((f) => f.type === "agent_settled")?.aborted).toBe(
        true,
      );
    },
    true,
  );
}, 25000);

it.each(apis)(
  "binds %s image permission to the final model",
  async (api) => {
    await fixture(
      api,
      async (rpc) => {
        const switched = await rpc(true, () => 400, "switch");
        expect(switched.requests).toHaveLength(1);
        expect(JSON.parse(switched.requests[0]!).model).toBe("other");
        expect(switched.requests[0]).not.toContain(png);
      },
      true,
    );
  },
  25000,
);

it.each(apis)(
  "projects nested %s image containers",
  async (api) => {
    await fixture(
      api,
      async (rpc) => {
        const nested = await rpc(false, () => 400, "nested");
        expect(nested.requests).toHaveLength(1);
        expect(nested.requests[0]).not.toContain(png);
        expect(nested.requests[0]).not.toContain(injected);
        expect(nested.requests[0]).not.toMatch(/"content":\[\[/);
      },
      true,
    );
  },
  45000,
);

it("refuses to redirect a vision request outside the selected endpoint", async () => {
  await fixture(
    "openai-completions",
    async (rpc) => {
      const result = await rpc(true, (n) => (n === 1 ? "redirect" : 400));
      expect(result.requests).toHaveLength(1);
      expect(result.requests[0]).toContain(png);
    },
    true,
  );
}, 25000);

it.each(["text", "removed"] as const)(
  "recovers images after an earlier %s turn never transmitted them",
  async (mode) => {
    await fixture(
      "openai-completions",
      async (rpc) => {
        const first = await rpc(
          mode === "removed",
          () => "stop",
          mode === "removed" ? "remove" : false,
        );
        expect(first.requests[0]).not.toContain(png);
        const failure = await rpc(true, () => 400);
        expect(failure.requests[0]).toContain(png);
        expect(
          failure.frames.filter(
            (f) => f.statusKey === "linger.image_input_omitted",
          ),
        ).toHaveLength(1);
        const next = await rpc(true, () => "stop");
        expect(next.requests).toHaveLength(1);
        expect(next.requests[0]).not.toContain(png);
      },
      true,
    );
  },
  45000,
);

it("expires a heartbeat-only stream and recovers on the next turn", async () => {
  await fixture("openai-completions", async (rpc) => {
    const failed = await rpc(true, (n) => (n === 1 ? "capture" : "heartbeat"));
    expect(failed.requests).toHaveLength(2);
    expect(
      failed.frames.some((f) => f.statusKey === "linger.image_input_omitted"),
    ).toBe(true);
    const next = await rpc(true, () => "stop");
    expect(next.requests).toHaveLength(1);
    expect(next.requests[0]).not.toContain(png);
    expect(next.captures).toBe("captured");
  });
}, 45000);

it.each(["offsetRead", "alternate"] as const)(
  "bounds no-progress visual calls with %s",
  async (mode) => {
    await fixture("openai-completions", async (rpc) => {
      const result = await rpc(false, (n) => {
        if (n > 7) return "stop";
        if (mode === "offsetRead") return "offsetRead";
        return n % 2 === 1 ? "read" : "capture";
      });
      expect(result.requests.length).toBeLessThanOrEqual(5);
      expect(result.requests.join("")).not.toContain(png);
      expect(
        result.frames.filter(
          (f) => f.statusKey === "linger.image_input_omitted",
        ),
      ).toHaveLength(1);
    });
  },
  25000,
);

it("permits repeated visual calls while accessible text advances", async () => {
  await fixture("openai-completions", async (rpc) => {
    const result = await rpc(false, (n) => (n <= 5 ? "liveCapture" : "stop"));
    expect(result.requests).toHaveLength(6);
    expect(result.requests[5]).toContain("page 5");
    expect(result.requests.join("")).not.toContain(png);
  });
}, 25000);

it.each(["navigate", "newAction"] as const)(
  "allows ui_exec to return to a screen or take a different action with %s",
  async (mode) => {
    await fixture("openai-completions", async (rpc) => {
      const result = await rpc(false, (n) => (n <= 4 ? mode : "stop"));
      expect(result.requests).toHaveLength(5);
      expect(result.requests[4]).toContain(
        mode === "navigate" ? "inspect() item" : "openItem() item",
      );
      expect(result.requests.join("")).not.toContain(png);
    });
  },
  25000,
);

it("requires new acceptance at a different endpoint with the same model ID", async () => {
  await fixture(
    "openai-completions",
    async (rpc) => {
      const accepted = await rpc(true, () => "stop");
      expect(accepted.requests[0]).toContain(png);
      const failure = await rpc(true, () => 400, false, "/moved");
      expect(failure.requests[0]).toContain(png);
      const next = await rpc(true, () => "stop", false, "/moved");
      expect(next.requests).toHaveLength(1);
      expect(next.requests[0]).not.toContain(png);
    },
    true,
  );
}, 45000);

it("never repeats rejected pixels when a 500 diagnostic triggers native retries", async () => {
  await fixture(
    "openai-completions",
    async (rpc) => {
      const failed = await rpc(true, () => "serverFailure");
      expect(failed.requests).toHaveLength(1);
      const next = await rpc(true, () => "stop");
      expect(next.requests).toHaveLength(1);
      expect(next.requests[0]).not.toContain(png);
    },
    true,
  );
}, 45000);

it("checks image generation masks on the serialized Responses request", async () => {
  await fixture("openai-responses", async (rpc) => {
    const denied = await rpc(false, () => 400, "mask");
    expect(denied.requests.join("")).not.toContain(png);
    expect(
      denied.frames.filter((f) => f.statusKey === "linger.image_input_omitted"),
    ).toHaveLength(1);
    const nested = await rpc(false, () => 400, "toolInput");
    expect(nested.requests.join("")).not.toContain(png);
    expect(
      nested.frames.filter((f) => f.statusKey === "linger.image_input_omitted"),
    ).toHaveLength(1);
    const allowed = await rpc(true, () => 400, "mask");
    expect(allowed.requests[0]).toContain(png);
  });
}, 25000);

it("rejects case-folded message envelopes without blocking opaque schemas", async () => {
  await fixture("openai-completions", async (rpc) => {
    const denied = await rpc(false, () => 400, "folded");
    expect(denied.requests).toHaveLength(0);
    expect(
      denied.frames.filter((f) => f.statusKey === "linger.image_input_omitted"),
    ).toHaveLength(1);
    const plain = await rpc(false, () => "stop", "opaque");
    expect(plain.requests[0]).toContain('"Messages":{}');
    expect(plain.requests[0]).toContain('"Input":{}');
  });
}, 25000);

it("requires new image receipts after credential rotation", async () => {
  await fixture(
    "openai-completions",
    async (rpc) => {
      const accepted = await rpc(
        true,
        () => "stop",
        false,
        "",
        "fixture-credential-a",
      );
      expect(accepted.requests[0]).toContain(png);
      expect(accepted.jsonl).not.toContain("fixture-credential-a");
      const failed = await rpc(
        true,
        () => 400,
        false,
        "",
        "fixture-credential-b",
      );
      expect(failed.requests[0]).toContain(png);
      expect(
        failed.frames.filter(
          (f) => f.statusKey === "linger.image_input_omitted",
        ),
      ).toHaveLength(1);
      const next = await rpc(
        true,
        () => "stop",
        false,
        "",
        "fixture-credential-b",
      );
      expect(next.requests).toHaveLength(1);
      expect(next.requests[0]).not.toContain(png);
      expect(next.jsonl).not.toContain("fixture-credential-b");
    },
    true,
  );
}, 45000);

it("defers receipts for an ambiguous subset of identical session images", async () => {
  await fixture(
    "openai-completions",
    async (rpc) => {
      const subset = await rpc(true, () => "stop", "subset");
      expect(subset.requests[0]?.split(png)).toHaveLength(2);
      expect(subset.jsonl).not.toContain("linger.accepted_images");
      const failed = await rpc(true, () => 400);
      expect(failed.requests[0]?.split(png)).toHaveLength(4);
      const next = await rpc(true, () => "stop");
      expect(next.requests).toHaveLength(1);
      expect(next.requests[0]).not.toContain(png);
    },
    true,
  );
}, 45000);

it("recovers a retained duplicate without charging it to earlier accepted history", async () => {
  await fixture(
    "openai-completions",
    async (rpc) => {
      await rpc(true, () => "stop");
      const failed = await rpc(
        true,
        (n) => (n === 1 ? "capture" : 400),
        "latest",
      );
      expect(failed.requests[1]?.split(png)).toHaveLength(2);
      expect(
        failed.frames.filter(
          (f) => f.statusKey === "linger.image_input_omitted",
        ),
      ).toHaveLength(1);
      const next = await rpc(true, () => "stop");
      expect(next.requests).toHaveLength(1);
      expect(next.requests[0]?.split(png)).toHaveLength(4);
      expect(next.captures).toBe("captured");
    },
    true,
  );
}, 45000);

it.each(["heartbeat", "emptyDelta"] as const)(
  "bounds %s streams independently of image receipt eligibility",
  async (mode) => {
    await fixture(
      mode === "heartbeat" ? "openai-completions" : "openai-responses",
      async (rpc) => {
        if (mode === "heartbeat") await rpc(true, () => "stop");
        const stalled = await rpc(true, () => mode);
        expect(stalled.requests).toHaveLength(mode === "heartbeat" ? 4 : 1);
        expect(
          stalled.frames.some((f) => f.message?.stopReason === "error"),
        ).toBe(true);
        const next = await rpc(true, () => "stop");
        expect(next.requests).toHaveLength(1);
        expect(next.requests[0]?.includes(png)).toBe(mode === "heartbeat");
      },
      true,
    );
  },
  45000,
);

it("bounds visual retries with whitespace-only script changes", async () => {
  await fixture("openai-completions", async (rpc) => {
    const result = await rpc(false, (n) => (n < 8 ? "whitespace" : "stop"));
    expect(result.requests.length).toBeLessThanOrEqual(4);
    expect(
      result.frames.filter((f) => f.statusKey === "linger.image_input_omitted"),
    ).toHaveLength(1);
  });
}, 25000);

it("resets visual stalls after a text-only navigation reports progress", async () => {
  await fixture("openai-completions", async (rpc) => {
    const result = await rpc(false, (n) =>
      n === 4 ? "textNavigation" : n <= 5 ? "capture" : "stop",
    );
    expect(result.requests).toHaveLength(6);
    expect(result.requests[5]).toContain('"content":"page 2');
    expect(result.captures).toBe("captured".repeat(4));
  });
}, 25000);

it("bounds an empty stream on text turns without claiming an image failed", async () => {
  await fixture("openai-completions", async (rpc) => {
    const result = await rpc(false, () => "heartbeat");
    expect(result.requests).toHaveLength(4);
    expect(result.frames.some((f) => f.message?.stopReason === "error")).toBe(
      true,
    );
    expect(
      result.frames.some((f) => f.statusKey === "linger.image_input_omitted"),
    ).toBe(false);
    expect(result.jsonl).not.toContain("Image request failed");
  });
}, 25000);

it.each(["stall", "heartbeat"] as const)(
  "lets Pi retry a transient %s on a text turn",
  async (mode) => {
    await fixture("openai-completions", async (rpc) => {
      const result = await rpc(false, (n) => (n === 1 ? mode : "stop"));
      expect(result.requests).toHaveLength(2);
      expect(result.frames.some((f) => f.message?.stopReason === "stop")).toBe(
        true,
      );
      expect(result.jsonl).not.toContain("Image request failed");
    });
  },
  25000,
);

it.each(["generated", "interpreter"] as const)(
  "guards Responses %s output images in replay",
  async (hook) => {
    await fixture("openai-responses", async (rpc) => {
      const denied = await rpc(false, () => 400, hook);
      expect(denied.requests).toHaveLength(0);
      expect(
        denied.frames.filter(
          (f) => f.statusKey === "linger.image_input_omitted",
        ),
      ).toHaveLength(1);
      const allowed = await rpc(true, () => "stop", hook);
      expect(allowed.requests).toHaveLength(1);
      expect(allowed.requests[0]).toContain(
        hook === "generated" ? png : injected,
      );
    });
  },
  25000,
);

it("keeps opaque Anthropic invocation arguments in replay", async () => {
  await fixture("anthropic-messages", async (rpc) => {
    for (const vision of [false, true]) {
      const result = await rpc(vision, () => 400, "opaqueInvocations");
      expect(result.requests).toHaveLength(1);
      const replay = JSON.parse(result.requests[0]!).messages[0].content;
      expect(replay).toMatchObject(
        ["mcp_tool_use", "server_tool_use", "tool_use"].map((type) => ({
          type,
          input: { Input: "opaque", Content: "fixture", id: 1, ID: 2 },
        })),
      );
      expect(
        result.frames.filter(
          (f) => f.statusKey === "linger.image_input_omitted",
        ),
      ).toHaveLength(0);
    }
  });
}, 25000);

it("keeps accepted receipts after rejecting adjacent earlier images", async () => {
  await fixture(
    "openai-completions",
    async (rpc) => {
      const accepted = await rpc(true, () => "stop", "lastOnly");
      expect(accepted.requests[0]).toContain(alternatePNG);
      expect(accepted.requests[0]).not.toContain(png);
      const denied = await rpc(true, () => 400);
      expect(denied.requests[0]?.split(png)).toHaveLength(3);
      const retried = await rpc(true, (n) => (n === 1 ? 500 : "stop"));
      expect(retried.requests).toHaveLength(2);
      for (const request of retried.requests) {
        expect(request).toContain(alternatePNG);
        expect(request).not.toContain(png);
      }
      const resumed = await rpc(true, () => "stop");
      expect(resumed.requests[0]).toContain(alternatePNG);
    },
    "adjacent",
  );
}, 45000);

it.each(["multilineLF", "multilineCR", "multilineCRLF"] as const)(
  "counts complete %s events as progress across chunks",
  async (reply) => {
    await fixture(
      "openai-completions",
      async (rpc) => {
        for (const vision of [true, false]) {
          const streamed = await rpc(vision, () => reply);
          expect(streamed.requests).toHaveLength(1);
          expect(streamed.jsonl).toContain("progressprogressprogress");
          expect(
            streamed.frames.some((f) => f.message?.stopReason === "stop"),
          ).toBe(true);
          expect(streamed.jsonl).not.toContain(
            "image omitted after a failed image request",
          );
        }
      },
      true,
    );
  },
  30000,
);

it("bounds oversized unterminated SSE events and still counts subsequent split-CRLF progress", async () => {
  const mod = await import("../tools/pi-vision-guard.mjs");
  expect(typeof mod.createBoundedSseEventParser).toBe("function");
  expect(mod.MAX_SSE_EVENT_BUFFER_CHARS).toBeGreaterThan(0);
  const events: Array<{ eventName: string; dataLines: string[] }> = [];
  const push = mod.createBoundedSseEventParser(
    (event: { eventName: string; dataLines: string[] }) => events.push(event),
    1024,
  );
  // 1. Oversized unterminated line across chunks, terminated by split CRLF + blank line.
  push("data: " + "x".repeat(2048));
  push("y".repeat(2048) + "\r");
  push("\n\r");
  push("\n");
  expect(events).toHaveLength(0);

  // 2. Valid split-CRLF multiline event immediately after must still parse.
  push('data: {"choices":\r');
  push('\ndata: [{"delta":{"content":"ok"}}]}\r\n\r\n');
  expect(events).toHaveLength(1);
  expect(JSON.parse(events[0]!.dataLines.join("\n"))).toEqual({
    choices: [{ delta: { content: "ok" } }],
  });

  // 3. Oversized multi-line event (many short data lines exceeding cap) discarded cleanly.
  for (let i = 0; i < 60; i++) {
    push(`data: ${"z".repeat(32)}\n`);
  }
  push("\n");
  expect(events).toHaveLength(1);

  // 4. Subsequent valid event still parses.
  push('event: progress\ndata: {"done":true}\n\n');
  expect(events).toHaveLength(2);
  expect(events[1]).toEqual({
    eventName: "progress",
    dataLines: ['{"done":true}'],
  });

  // 5. End-to-end live Pi RPC stream with oversized unterminated event followed by split-CRLF progress.
  await fixture(
    "openai-completions",
    async (rpc) => {
      const streamed = await rpc(false, () => "oversizedThenProgress");
      expect(streamed.requests).toHaveLength(1);
      expect(streamed.jsonl).toContain("progressprogressprogress");
      expect(
        streamed.frames.some((f) => f.message?.stopReason === "stop"),
      ).toBe(true);
    },
    true,
  );
}, 30000);
