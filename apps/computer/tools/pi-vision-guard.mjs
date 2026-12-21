import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { isPlainRecord } from "./pi-ui-obs-meta.mjs";

const imageOmission = "(image omitted: model does not support images)";
const toolImageOmission = "(tool image omitted: model does not support images)";
const failedImageOmission = "(image omitted after a failed image request)";
const visionInstruction =
  "This model is configured for text only. You cannot see images or screenshots. Use accessible text or structured data. If a task needs pixels, explain the limitation in the user's language and ask for a description or a switch to a vision model. Never claim to have seen an omitted image or retry a tool to get the same pixels.";

function isManagedPiModel(model) {
  return (
    model?.provider === "localmodels" ||
    model?.provider?.startsWith("localmodels-")
  );
}

function acceptsImages(model) {
  return Array.isArray(model.input) && model.input.includes("image");
}

function isImage(part) {
  return (
    part?.type === "image" ||
    part?.type === "input_image" ||
    part?.type === "image_url" ||
    (part?.type === "resource" &&
      part.resource?.mimeType?.startsWith?.("image/")) ||
    (part && typeof part === "object" && "image_url" in part)
  );
}

function withoutImages(content, marker) {
  if (!Array.isArray(content) || !content.some(isImage)) return content;
  const result = [];
  for (const part of content) {
    if (!isImage(part)) result.push(part);
    else if (result.at(-1)?.text !== marker)
      result.push({ type: "text", text: marker });
  }
  return result;
}

// Only provider-owned keys participate in routing. Leave opaque schemas,
// tool arguments and prompt variable names case-sensitive.
function requireExactKeys(value, ...keys) {
  for (const name of Object.keys(value)) {
    const folded = name.toLowerCase();
    if (keys.some((key) => name !== key && key.toLowerCase() === folded))
      throw new Error("Ambiguous provider field");
  }
}

// Visit model content, including Anthropic document sources and Responses
// prompt variables. A tool schema or literal text can describe these formats.
function projectWireImages(body, vision) {
  const images = [];
  function visit(parent, key, responses) {
    const value = parent[key];
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const [index, part] of value.entries()) {
        if (!part || typeof part !== "object" || Array.isArray(part)) {
          // Only typed objects are legal here, including on vision endpoints.
          value[index] = {
            type: responses ? "input_text" : "text",
            text: imageOmission,
          };
          images.push(undefined);
        } else visit(value, index, responses);
      }
      return;
    }
    requireExactKeys(
      value,
      "type",
      "content",
      "output",
      "outputs",
      "result",
      "source",
      "tools",
      "image_url",
      "resource",
      "input_image",
      "input_image_mask",
      "input",
    );
    if (value.type === "resource" && isPlainRecord(value.resource))
      requireExactKeys(value.resource, "mimeType");
    if (value.type === "image_generation_call" && value.result != null) {
      if (!vision) throw new Error("Generated image replay requires vision");
      // Replayed output is not evidence of accepted user or tool input.
      images.push(undefined);
    }
    if (value.type === "code_interpreter_call" && value.outputs != null) {
      if (!Array.isArray(value.outputs))
        throw new Error("Invalid interpreter outputs");
      for (const output of value.outputs) {
        if (!isPlainRecord(output))
          throw new Error("Invalid interpreter output");
        requireExactKeys(output, "type", "image_url");
        if (!isImage(output)) continue;
        if (!vision)
          throw new Error("Interpreter image replay requires vision");
        images.push(undefined);
      }
    }
    if ("input_image_mask" in value || "input_image" in value) {
      // Dropping a mask could turn an inpaint into an unmasked generation.
      if (!vision) throw new Error("Image input requires vision");
      const mask = value.input_image_mask ?? value.input_image;
      images.push(mask ? imageBytes(mask) : undefined);
    }
    if (isImage(value)) {
      images.push(imageBytes(value));
      if (!vision)
        parent[key] = {
          type: responses ? "input_text" : "text",
          text: imageOmission,
        };
      return;
    }
    if (!["tool_use", "server_tool_use", "mcp_tool_use"].includes(value.type))
      visit(value, "input", responses);
    for (const child of ["content", "output", "source", "tools"])
      visit(value, child, responses);
  }
  requireExactKeys(
    body,
    "model",
    "messages",
    "system",
    "input",
    "prompt",
    "tools",
  );
  visit(body, "tools", true);
  visit(body, "messages", false);
  visit(body, "system", false);
  visit(body, "input", true);
  if (isPlainRecord(body.prompt)) requireExactKeys(body.prompt, "variables");
  const vars = body.prompt?.variables;
  if (vars != null) {
    if (!isPlainRecord(vars)) throw new Error("Invalid model prompt variables");
    for (const key of Object.keys(vars)) visit(vars, key, true);
  }
  return images;
}

function imageBytes(part) {
  const url = part.image_url?.url ?? part.image_url ?? part.source?.url;
  if (typeof url === "string")
    return url.startsWith("data:") ? url.slice(url.indexOf(",") + 1) : url;
  return part.source?.data ?? part.data ?? part.resource?.blob;
}

const imageReceipt = "linger.accepted_images";
const imageRoutes = {
  "openai-completions": "/chat/completions",
  "openai-responses": "/responses",
  "anthropic-messages": "/v1/messages",
};

function authorizedImageEndpoint(model, url) {
  const route = imageRoutes[model.api];
  if (!route) return false;
  const expected = new URL(model.baseUrl.replace(/\/+$/, "") + route);
  const actual = new URL(url);
  if (model.api === "anthropic-messages" && actual.search === "?beta=true")
    actual.search = "";
  return actual.href === expected.href;
}

function receiptKey(id, index, data) {
  return (
    id + ":" + index + ":" + createHash("sha256").update(data).digest("hex")
  );
}

// A successful assistant turn alone proves nothing about prior images. Match
// projected session entries to actual wire bytes, including duplicate pixels.
function pendingImages(manager, model, images, requestHeaders) {
  const headers = new Headers(requestHeaders);
  const target = createHash("sha256")
    .update(
      JSON.stringify([
        model.provider,
        model.id,
        model.api,
        model.baseUrl,
        headers.get("authorization"),
        headers.get("x-api-key"),
      ]),
    )
    .digest("hex");
  const counts = new Map();
  for (const data of images)
    if (typeof data === "string" && data)
      counts.set(data, (counts.get(data) ?? 0) + 1);
  const accepted = new Set();
  const { entries } = manager.buildSessionProjection();
  for (const { sourceEntry } of entries) {
    if (
      sourceEntry.type === "custom" &&
      sourceEntry.customType === imageReceipt &&
      sourceEntry.data?.target === target &&
      Array.isArray(sourceEntry.data.ids)
    ) {
      for (const id of sourceEntry.data.ids) accepted.add(id);
    }
  }
  const candidates = new Map();
  for (const { sourceEntry, messages } of entries) {
    if (sourceEntry.type !== "message") continue;
    const [message] = messages;
    if (
      !["user", "toolResult"].includes(message?.role) ||
      !Array.isArray(message.content)
    )
      continue;
    for (const [index, part] of message.content.entries()) {
      if (!isImage(part)) continue;
      const data = imageBytes(part);
      if (!counts.has(data)) continue;
      const keys = candidates.get(data) ?? [];
      keys.push(receiptKey(sourceEntry.id, index, data));
      candidates.set(data, keys);
    }
  }
  const ids = [];
  const confirmed = [];
  for (const [data, keys] of candidates) {
    // A hook may retain just one of multiple byte-identical parts. The
    // serialized subset cannot identify which entry the provider accepted.
    // On rejection recover every unaccepted candidate, never prior receipts.
    const complete = counts.get(data) === keys.length;
    for (const key of keys) {
      if (accepted.has(key)) continue;
      ids.push(key);
      if (complete) confirmed.push(key);
    }
  }
  return { target, ids, confirmed };
}

function hasDelta(value) {
  return typeof value === "string" && value.length > 0;
}

export const MAX_SSE_EVENT_BUFFER_CHARS = 64 * 1024;

// Frames SSE events across arbitrary chunk splits (LF, CR, CRLF, and split
// CR/LF boundaries) while discarding oversized lines or events in O(1) memory.
export function createBoundedSseEventParser(
  onEvent,
  maxChars = MAX_SSE_EVENT_BUFFER_CHARS,
) {
  const decoder = new TextDecoder();
  let partial = "";
  let trailingCR = false;
  let eventName = "";
  let dataLines = [];
  let eventChars = 0;
  let discarding = false;
  let lineHasContent = false;

  const resetEvent = () => {
    eventName = "";
    dataLines = [];
    eventChars = 0;
  };

  const enterDiscard = (hasLineContent) => {
    discarding = true;
    partial = "";
    lineHasContent = hasLineContent;
    resetEvent();
  };

  const handleCompleteLine = (line) => {
    if (discarding) {
      if (!lineHasContent && line.length === 0) {
        discarding = false;
      }
      lineHasContent = false;
      return;
    }
    if (line.length === 0) {
      if (dataLines.length > 0 || eventName) {
        const payload = { eventName, dataLines };
        resetEvent();
        onEvent(payload);
      }
      return;
    }
    if (line === "data" || line.startsWith("data:")) {
      const value = line.slice(5).replace(/^ /, "");
      eventChars += value.length + 1;
      if (eventChars > maxChars) {
        enterDiscard(false);
        return;
      }
      dataLines.push(value);
    } else if (line === "event" || line.startsWith("event:")) {
      const value = line.slice(6).trim();
      eventChars += value.length + 1;
      if (eventChars > maxChars) {
        enterDiscard(false);
        return;
      }
      eventName = value;
    }
  };

  return (chunk) => {
    const eof = chunk === undefined;
    let text =
      typeof chunk === "string"
        ? chunk
        : decoder.decode(chunk, { stream: !eof });
    // A bare CR ends a line immediately. A following LF, even in the next
    // chunk, belongs to that same terminator and cannot end the event.
    if (trailingCR && text.startsWith("\n")) {
      text = text.slice(1);
      trailingCR = false;
    }
    if (text.length > 0) {
      trailingCR = text.endsWith("\r");
    }
    const lineBreak = /\r\n|[\r\n]/gu;
    let cursor = 0;
    for (const match of text.matchAll(lineBreak)) {
      const seg = text.slice(cursor, match.index);
      cursor = match.index + match[0].length;
      if (discarding) {
        if (seg.length > 0) lineHasContent = true;
        handleCompleteLine("");
      } else if (partial.length + seg.length > maxChars) {
        enterDiscard(false);
      } else {
        const line = partial + seg;
        partial = "";
        handleCompleteLine(line);
      }
    }
    const rem = text.slice(cursor);
    if (rem.length > 0) {
      if (discarding) {
        lineHasContent = true;
      } else if (partial.length + rem.length > maxChars) {
        enterDiscard(true);
      } else {
        partial += rem;
      }
    }
    if (eof) {
      if (!discarding) {
        if (partial.length > 0) {
          const line = partial;
          partial = "";
          handleCompleteLine(line);
        }
        handleCompleteLine("");
      } else {
        discarding = false;
        lineHasContent = false;
        partial = "";
        resetEvent();
      }
    }
  };
}

function streamProgress(parseStrataProgressEvent) {
  let prefilled = 0;
  let advanced = false;
  const push = createBoundedSseEventParser(({ dataLines }) => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join("\n");
    let data;
    try {
      data = JSON.parse(payload);
    } catch {
      return;
    }
    const prefill = parseStrataProgressEvent(data);
    if (prefill?.prefillDone > prefilled) {
      prefilled = prefill.prefillDone;
      advanced = true;
      return;
    }
    if (
      data?.choices?.some?.(
        (choice) =>
          choice.finish_reason ||
          hasDelta(choice.delta?.content) ||
          hasDelta(choice.delta?.reasoning_content) ||
          hasDelta(choice.delta?.reasoning) ||
          hasDelta(choice.delta?.reasoning_text) ||
          choice.delta?.reasoning_details?.some?.(
            (detail) =>
              (detail?.type === "reasoning.summary" &&
                hasDelta(detail.summary)) ||
              (detail?.type === "reasoning.text" && hasDelta(detail.text)) ||
              (detail?.type === "reasoning.encrypted" && hasDelta(detail.data)),
          ) ||
          choice.delta?.tool_calls?.some?.(
            (call) =>
              hasDelta(call?.function?.name) ||
              hasDelta(call?.function?.arguments),
          ),
      ) ||
      (data?.type === "content_block_delta" &&
        [
          data.delta?.text,
          data.delta?.thinking,
          data.delta?.partial_json,
          data.delta?.signature,
        ].some(hasDelta)) ||
      (data?.type?.endsWith?.(".delta") && hasDelta(data.delta)) ||
      data?.type === "response.completed" ||
      data?.type === "message_stop"
    )
      advanced = true;
  });
  return (chunk) => {
    advanced = false;
    push(chunk);
    return advanced;
  };
}

// Only advancing prefill or provider output extends the idle budget.
async function fetchWithIdleDeadline(
  send,
  url,
  init,
  options,
  progressed,
  onTimeout,
) {
  const idleMs = options?.timeoutMs || 300000;
  const idle = new AbortController();
  const signal = init.signal
    ? AbortSignal.any([init.signal, idle.signal])
    : idle.signal;
  const timer = setTimeout(() => {
    onTimeout();
    idle.abort();
  }, idleMs);
  timer.unref();
  let response;
  try {
    response = await send(url, { ...init, signal });
  } catch (error) {
    clearTimeout(timer);
    // The SDK may expire its header timer first. Caller cancellation
    // remains an ordinary abort.
    if (init.signal?.aborted && !options?.signal?.aborted) onTimeout("sdk");
    throw error;
  }
  if (!response.body) {
    clearTimeout(timer);
    return response;
  }
  timer.refresh();
  const reader = response.body.getReader();
  const clear = () => clearTimeout(timer);
  reader.closed.then(clear, clear);
  const stream = new ReadableStream({
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) {
        progressed();
        controller.close();
        return;
      }
      if (progressed(value)) timer.refresh();
      controller.enqueue(value);
    },
    cancel(reason) {
      clear();
      return reader.cancel(reason);
    },
  });
  return new Response(stream, response);
}

function registerVisualTools(pi, notify) {
  const observed = new Map();
  let stalled = 0;
  const textResults = new Map();
  pi.on("before_agent_start", () => {
    observed.clear();
    textResults.clear();
    stalled = 0;
  });
  function visualSource({ toolName, input }) {
    if (toolName === "read" && typeof input?.path === "string")
      return "read:" + resolve(input.path);
    return JSON.stringify([
      toolName,
      input?.tabId,
      input?.windowId,
      input?.url,
    ]);
  }
  function visualAction({ input }) {
    const action = input?.code ?? input?.action;
    return typeof action === "string" ? action.trim() : action;
  }
  pi.on("tool_call", (event, ctx) => {
    const source = observed.get(visualSource(event));
    if (
      source &&
      source.action === visualAction(event) &&
      stalled >= 2 &&
      isManagedPiModel(ctx.model) &&
      !acceptsImages(ctx.model)
    ) {
      return {
        block: true,
        terminate: true,
        reason:
          "Repeated image request stopped. This model receives text only. Use accessible text or switch to a vision model.",
      };
    }
  });
  pi.on("tool_result", (event, ctx) => {
    if (!isManagedPiModel(ctx.model) || acceptsImages(ctx.model)) return;
    const content = withoutImages(event.content, toolImageOmission);
    const structured = event.structuredContent;
    const rawContent = withoutImages(structured?.content, toolImageOmission);
    const omitted =
      content !== event.content || rawContent !== structured?.content;
    if (!omitted && (event.isError || !observed.size)) return;
    const key = visualSource(event);
    const text = (content ?? [])
      .filter((part) => part.type === "text" && part.text !== toolImageOmission)
      .map((part) => part.text)
      .join("\n");
    const state = structured?.structuredContent;
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([text, state]))
      .digest("hex");
    if (!omitted) {
      // A text-only action can navigate away from a stalled screen. Repeated
      // identical text from an interleaved tool is not additional progress.
      if ((text.trim() || state) && textResults.get(key) !== fingerprint) {
        textResults.set(key, fingerprint);
        observed.clear();
        stalled = 0;
      }
      return;
    }
    notify(ctx, "text_only");
    const previous = observed.get(key);
    const action = visualAction(event);
    // A trip back to a prior screen is progress. Compare only with the
    // preceding observation of the same source, and allow a new action.
    const unchanged =
      previous?.fingerprint === fingerprint && previous.action === action;
    stalled = unchanged || (!text.trim() && !state) ? stalled + 1 : 0;
    observed.set(key, { action, fingerprint });
    if (rawContent !== structured?.content) {
      return {
        content,
        structuredContent: { ...structured, content: rawContent },
      };
    }
    return { content };
  });
}

function registerImageRecovery(
  pi,
  notify,
  { classifyCompactionError, parseStrataProgressEvent },
) {
  let imageFailure;
  let pending;
  let failedEntryId;
  pi.on("before_agent_start", () => {
    imageFailure = undefined;
    failedEntryId = undefined;
    pending = undefined;
  });
  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant") return;
    if (!imageFailure || message.stopReason !== "error") return;
    if (classifyCompactionError(message).kind === "too_long") {
      imageFailure = undefined;
      return;
    }
    if (imageFailure === 500) {
      // Preserve the diagnostic for Pi's native overflow classifier without
      // the transport status that would retry a rejected image automatically.
      const diagnostic = (message.errorMessage ?? "").replace(/^500:?\s*/, "");
      let errorMessage = diagnostic;
      try {
        const body = JSON.parse(diagnostic);
        const detail = body?.error?.message ?? body?.message;
        if (typeof detail === "string" && detail) errorMessage = detail;
      } catch {
        // Some adapters expose plain text.
      }
      return { message: { ...message, errorMessage } };
    }
    if (imageFailure !== "idle") return;
    return {
      message: {
        ...message,
        errorMessage: pending?.ids.length
          ? "Image request failed. Continue with text or switch to a vision model."
          : "Request timed out.",
      },
    };
  });
  pi.on("turn_end", ({ message, messageEntryId, entries }) => {
    failedEntryId =
      imageFailure && pending?.ids.length && message.stopReason === "error"
        ? messageEntryId
        : undefined;
    imageFailure = undefined;
    if (
      pending?.confirmed.length &&
      ["stop", "toolUse", "length"].includes(message.stopReason)
    ) {
      const receipt = {
        type: "custom",
        customType: imageReceipt,
        data: { target: pending.target, ids: pending.confirmed },
      };
      pending = undefined;
      return { entries: [...entries, receipt] };
    }
  });
  pi.on("session_before_compact", ({ reason }) => {
    if (reason === "overflow") failedEntryId = undefined;
  });
  pi.on("agent_before_settle", (event, ctx) => {
    if (!failedEntryId) return;
    const { context } = event;
    const failed = failedEntryId;
    failedEntryId = undefined;
    // Pi omits its failed attempt from context before overflow recovery.
    if (
      !context.contextEntries.some(
        (entry) => entry.sourceEntry.id === failed && entry.messages.length > 0,
      )
    )
      return;
    notify(ctx, "image_request_failed");
    // A context edit keeps original evidence and the call/result pair in the
    // same session while excluding rejected pixels from subsequent prompts.
    const entries = [];
    const rejected = new Set(pending?.ids);
    for (const { sourceEntry, messages } of context.contextEntries) {
      const [message] = messages;
      if (
        sourceEntry.type !== "message" ||
        !["user", "toolResult"].includes(message?.role)
      )
        continue;
      if (!Array.isArray(message.content)) continue;
      // Receipts for surviving images use their original part positions.
      // Keep one slot per rejected part in the persisted edit.
      let edited = false;
      const content = message.content.map((part, index) => {
        if (!isImage(part)) return part;
        const data = imageBytes(part);
        if (
          typeof data !== "string" ||
          !rejected.has(receiptKey(sourceEntry.id, index, data))
        )
          return part;
        edited = true;
        return { type: "text", text: failedImageOmission };
      });
      if (edited)
        entries.push({
          type: "context_edit",
          targetId: sourceEntry.id,
          replacement: { content },
        });
    }
    if (entries.length === 0) return;
    // Pi replaces the entire draft, including earlier retry cleanup edits.
    const priorEntries = Array.isArray(event.entries) ? event.entries : [];
    return { entries: [...priorEntries, ...entries] };
  });

  return async function sendRequest({
    sessionManager,
    model,
    images,
    send,
    url,
    request,
    options,
  }) {
    const rejected = failedEntryId ? pending : undefined;
    imageFailure = undefined;
    pending = images.length
      ? pendingImages(sessionManager, model, images, request.headers)
      : undefined;
    // Pi can schedule a retry from the provider diagnostic itself. Let its
    // normal overflow recovery run, but never send rejected pixels twice.
    if (
      pending &&
      rejected?.target === pending.target &&
      rejected.ids.some((id) => pending.ids.includes(id))
    ) {
      imageFailure = 400;
      return Response.json(
        {
          error: {
            message:
              "Image request failed. Continue with text or switch to a vision model.",
          },
        },
        { status: 400 },
      );
    }
    const response = await fetchWithIdleDeadline(
      send,
      url,
      request,
      options,
      streamProgress(parseStrataProgressEvent),
      (source) => {
        // Keep the SDK's retryable timeout diagnostic for ordinary requests.
        if (source !== "sdk" || pending?.ids.length) imageFailure = "idle";
      },
    );
    if (pending?.ids.length && [400, 415, 422, 500].includes(response.status))
      imageFailure = response.status;
    return response;
  };
}

function registerImageTransport(pi, notify, sendRequest) {
  const registered = new Map();
  // Pi catches errors from before_provider_request extensions. Enforce the
  // policy on the SDK's serialized body, after every such extension.
  function guardedFetch(ctx, model, options) {
    const send = options?.fetch ?? globalThis.fetch;
    return async (url, init) => {
      if (typeof init?.body !== "string")
        throw new Error("Expected a JSON model request");
      const body = JSON.parse(init.body);
      const vision =
        acceptsImages(model) &&
        body.model === model.id &&
        authorizedImageEndpoint(model, url);
      let images;
      try {
        images = projectWireImages(body, vision);
      } catch {
        notify(ctx, vision ? "image_request_failed" : "text_only");
        return Response.json(
          { error: { message: "Invalid or unsupported model input." } },
          { status: 400 },
        );
      }
      if (images.length && !vision) notify(ctx, "text_only");
      const request = images.length
        ? {
            ...init,
            redirect: "manual",
            body: JSON.stringify(body),
          }
        : init;
      return sendRequest({
        sessionManager: ctx.sessionManager,
        model,
        images: vision ? images : [],
        send,
        url,
        request,
        options,
      });
    };
  }

  function projectMessage(ctx, message) {
    if (message.role !== "user" && message.role !== "toolResult")
      return message;
    const content = withoutImages(
      message.content,
      message.role === "user" ? imageOmission : toolImageOmission,
    );
    if (content === message.content) return message;
    notify(ctx, "text_only");
    return { ...message, content };
  }

  function install(_event, ctx) {
    const model = ctx.model;
    if (
      !isManagedPiModel(model) ||
      registered.get(model.provider) === model.api
    )
      return;
    const original = ctx.modelRegistry.getProvider(model.provider);
    pi.registerProvider(model.provider, {
      api: model.api,
      streamSimple(target, context, options) {
        const vision = acceptsImages(target);
        const messages = vision
          ? context.messages
          : context.messages.map((message) => projectMessage(ctx, message));
        const hasImages =
          vision &&
          messages.some(
            (message) =>
              Array.isArray(message.content) && message.content.some(isImage),
          );
        return original.streamSimple(
          target,
          { ...context, messages },
          {
            ...options,
            ...(hasImages ? { maxRetries: 0 } : {}),
            fetch: guardedFetch(
              ctx,
              { ...target, input: [...(target.input ?? [])] },
              options,
            ),
          },
        );
      },
    });
    registered.set(model.provider, model.api);
  }

  pi.on("session_start", install);
  pi.on("model_select", install);
  pi.on("before_agent_start", (event, ctx) => {
    if (!isManagedPiModel(ctx.model)) return;
    try {
      install(event, ctx);
    } catch (error) {
      ctx.abort();
      throw error;
    }
    if (!acceptsImages(ctx.model)) {
      event.systemPromptOptions.sections.image_input = visionInstruction;
    }
  });
}

export function registerVisionGuard(pi, helpers) {
  if (typeof pi.registerProvider !== "function") return;
  let notified = false;
  pi.on("before_agent_start", () => {
    notified = false;
  });
  function notify(ctx, reason) {
    if (notified) return;
    notified = true;
    ctx.ui.setStatus("linger.image_input_omitted", JSON.stringify({ reason }));
  }

  const sendRequest = registerImageRecovery(pi, notify, helpers);
  registerImageTransport(pi, notify, sendRequest);
  registerVisualTools(pi, notify);
}
