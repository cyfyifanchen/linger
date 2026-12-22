import { createHash } from "node:crypto";

import {
  MARKDOWN_LINK_LABEL,
  MARKDOWN_LINK_URL,
  splitMarkdownInlineCode,
} from "@linger/service-kit/channel-bridge";

import {
  ITEM_TYPE_FILE,
  ITEM_TYPE_TEXT,
  ITEM_TYPE_VOICE,
  MESSAGE_TYPE_USER,
  type WeChatQuoteMemoryEntry,
  type WeChatQuoteReference,
  type WeixinMessage,
  type WeixinMessageItem,
  type WeixinPartialText,
  type WeixinRefMessage,
} from "./wechat-ilink-protocol.js";

// CommonMark §4.5: backtick fence info strings cannot contain backticks, so an
// inline triple-backtick span like ```code``` at line start does not open a fence.
const WECHAT_MD_FENCE = /^\s{0,3}(?:(`{3,})[^`\n]*|(~{3,}).*)$/;
const WECHAT_MD_FENCE_CLOSE = /^\s{0,3}(`{3,}|~{3,})\s*$/;
// Disjoint character classes keep horizontal-rule matching strictly O(n).
const WECHAT_MD_HR =
  /^\s{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const WECHAT_MD_H5_H6 = /^(\s{0,3})#{5,6}\s+/;
// Non-capturing forms of the shared linear-time link patterns.
const WECHAT_MD_LABEL = MARKDOWN_LINK_LABEL.replace("([", "(?:[");
const WECHAT_MD_IMAGE = new RegExp(
  String.raw`!${WECHAT_MD_LABEL}\(\s*${MARKDOWN_LINK_URL}(?:\s+"[^"]*")?\s*\)`,
  "g",
);
const WECHAT_MD_LINK = new RegExp(
  String.raw`(${WECHAT_MD_LABEL}\(\s*${MARKDOWN_LINK_URL}(?:\s+"[^"]*")?\s*\))`,
  "g",
);
const WECHAT_MD_CJK = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/;
const WECHAT_MD_BOLD_ITALIC_STAR = /\*\*\*([^*\n]+?)\*\*\*/g;
const WECHAT_MD_BOLD_ITALIC_UNDER = /___([^_\n]+?)___/g;
const WECHAT_MD_ITALIC_STAR =
  /(?<!\*)\*(?!\*)(?=\S)([^*\n]+?)(?<=\S)(?<!\*)\*(?!\*)/g;
const WECHAT_MD_ITALIC_UNDER =
  /(?<![\w_])_(?!_)(?=\S)([^_\n]+?)(?<=\S)(?<!_)_(?![\w_])/g;

function stripWeChatUnsupportedEmphasis(text: string): string {
  return text
    .replace(WECHAT_MD_BOLD_ITALIC_STAR, (match, content: string) =>
      WECHAT_MD_CJK.test(content) ? `**${content}**` : match,
    )
    .replace(WECHAT_MD_BOLD_ITALIC_UNDER, (match, content: string) =>
      WECHAT_MD_CJK.test(content) ? `**${content}**` : match,
    )
    .replace(WECHAT_MD_ITALIC_STAR, (match, content: string) =>
      WECHAT_MD_CJK.test(content) ? content : match,
    )
    .replace(WECHAT_MD_ITALIC_UNDER, (match, content: string) =>
      WECHAT_MD_CJK.test(content) ? content : match,
    );
}

function filterWeChatInline(line: string): string {
  const out: string[] = [];
  for (const part of splitMarkdownInlineCode(line)) {
    if (part.kind === "code") {
      out.push(`${part.ticks}${part.raw}${part.ticks}`);
      continue;
    }
    const withoutImages = part.text.replace(WECHAT_MD_IMAGE, "");
    const segments = withoutImages.split(WECHAT_MD_LINK);
    for (let j = 0; j < segments.length; j += 1) {
      const segment = segments[j] ?? "";
      // Preserve Markdown links verbatim so URLs are never altered.
      out.push(j % 2 === 1 ? segment : stripWeChatUnsupportedEmphasis(segment));
    }
  }
  return out.join("");
}

/**
 * Filters Markdown for WeChat ClawBot bubbles (matching openclaw-weixin):
 * passes through links, bold, code fences, inline code, tables, H1-H4,
 * blockquotes, lists, horizontal rules, and non-CJK italic while removing
 * inline image syntax, H5/H6 hashes, and CJK italic/bold-italic markers.
 */
export function filterWeChatMarkdown(markdown: string): string {
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    if (fence) {
      out.push(line);
      const closer = WECHAT_MD_FENCE_CLOSE.exec(line)?.[1];
      if (closer && closer[0] === fence[0] && closer.length >= fence.length) {
        fence = undefined;
      }
      continue;
    }
    const fenceMatch = WECHAT_MD_FENCE.exec(line);
    const opener = fenceMatch?.[1] ?? fenceMatch?.[2];
    if (opener) {
      fence = opener;
      out.push(line);
      continue;
    }
    if (WECHAT_MD_HR.test(line)) {
      out.push(line);
      continue;
    }
    const cleaned = line.replace(WECHAT_MD_H5_H6, "$1");
    out.push(filterWeChatInline(cleaned));
  }
  return out.join("\n").trim();
}

function nthIndexOf(
  text: string,
  value: string,
  occurrence: number,
  fromIndex = 0,
): number {
  if (!value || !Number.isInteger(occurrence) || occurrence < 0) return -1;
  let position = fromIndex;
  for (let current = 0; current <= occurrence; current += 1) {
    position = text.indexOf(value, position);
    if (position < 0) return -1;
    if (current < occurrence) position += value.length;
  }
  return position;
}

function partialQuoteCandidate(
  fullText: string,
  partial: WeixinPartialText,
  endSearchMode: "global" | "relative",
): string | undefined {
  if (
    !partial.start ||
    !partial.end ||
    typeof partial.startindex !== "number" ||
    typeof partial.endindex !== "number"
  ) {
    return undefined;
  }
  const start = nthIndexOf(fullText, partial.start, partial.startindex);
  if (start < 0) return undefined;
  const end =
    endSearchMode === "global"
      ? nthIndexOf(fullText, partial.end, partial.endindex)
      : nthIndexOf(
          fullText,
          partial.end,
          partial.endindex,
          start + partial.start.length,
        );
  if (end < start) return undefined;
  return fullText.slice(start, end + partial.end.length);
}

/**
 * Resolves a WeChat partial-text quote selection against the referenced full
 * message, supporting both global and relative `endindex` protocol variants.
 */
export function resolveWeChatPartialQuote(
  fullText: string,
  partial: WeixinPartialText,
): string | undefined {
  if (!fullText || !partial.start || !partial.end) return undefined;
  const candidates = [
    partialQuoteCandidate(fullText, partial, "global"),
    partialQuoteCandidate(fullText, partial, "relative"),
  ].filter(
    (value, index, all): value is string =>
      Boolean(value) && all.indexOf(value) === index,
  );
  if (candidates.length === 0) return undefined;
  const expectedMd5 = partial.quotemd5?.trim().toLowerCase();
  if (!expectedMd5) return candidates[0];
  return candidates.find(
    (value) =>
      createHash("md5").update(value, "utf8").digest("hex") === expectedMd5,
  );
}

function extractItemText(item: WeixinMessageItem): string | undefined {
  if (item.type === ITEM_TYPE_TEXT) {
    return item.text_item?.text?.trim() || undefined;
  }
  if (item.type === ITEM_TYPE_VOICE) {
    return item.voice_item?.text?.trim() || undefined;
  }
  if (item.type === ITEM_TYPE_FILE) {
    return item.file_item?.file_name?.trim() || undefined;
  }
  return undefined;
}

export function findReferenceMessage(
  message: WeixinMessage,
): WeixinRefMessage | undefined {
  return message.item_list?.find((item) => item.ref_msg)?.ref_msg;
}

function extractInlineQuotedText(ref: WeixinRefMessage): string | undefined {
  const title = ref.title?.trim() || undefined;
  const itemText = ref.message_item
    ? extractItemText(ref.message_item)
    : undefined;
  if (title && itemText) {
    if (itemText === title || itemText.includes(title)) return itemText;
    if (title.includes(itemText)) return title;
    return `${title}\n${itemText}`;
  }
  return itemText ?? title;
}

function resolveReferenceId(ref: WeixinRefMessage): string | undefined {
  return ref.svr_id?.trim() || ref.message_item?.msg_id?.trim() || undefined;
}

export function resolveWeChatMessageId(
  message: WeixinMessage,
): string | undefined {
  const topLevel = message.message_id?.trim();
  if (topLevel) return topLevel;
  for (const item of message.item_list ?? []) {
    const itemId = item.msg_id?.trim();
    if (itemId) return itemId;
  }
  return undefined;
}

/**
 * Extracts structured quote metadata (`contextMessageIds` and fallback
 * `quotedText`) from a WeChat message's `ref_msg` so ChannelSupervisor can
 * attach native Room `context_message_ids` without altering user message text.
 */
export function extractWeChatQuoteReference(
  message: WeixinMessage,
  resolveQuotedEntry?: (
    referenceId: string,
  ) => WeChatQuoteMemoryEntry | undefined,
): WeChatQuoteReference {
  const ref = findReferenceMessage(message);
  if (!ref) return {};
  const inline = extractInlineQuotedText(ref);
  const referenceId = resolveReferenceId(ref);
  const cached = referenceId ? resolveQuotedEntry?.(referenceId) : undefined;
  const cachedText = cached?.text?.trim() || undefined;
  const cachedMessageId = cached?.messageId?.trim() || undefined;

  let quotedText: string | undefined;
  if (ref.partial_text) {
    quotedText =
      (cachedText && resolveWeChatPartialQuote(cachedText, ref.partial_text)) ||
      (inline && resolveWeChatPartialQuote(inline, ref.partial_text)) ||
      inline ||
      cachedText;
  } else {
    quotedText = inline ?? cachedText;
  }

  const contextMessageIds = cachedMessageId ? [cachedMessageId] : undefined;
  if (contextMessageIds || quotedText) {
    return {
      ...(contextMessageIds ? { contextMessageIds } : {}),
      ...(quotedText ? { quotedText } : {}),
    };
  }
  return referenceId ? { cacheMissReferenceId: referenceId } : {};
}

/** Extracts plain text from an inbound WeChat message, including server ASR for voice notes. */
export function extractWeChatInboundText(
  message: WeixinMessage,
): string | undefined {
  if (message.message_type !== MESSAGE_TYPE_USER) return undefined;
  if (message.group_id?.trim()) return undefined;
  const items = message.item_list ?? [];
  const parts: string[] = [];
  for (const item of items) {
    if (item.type === ITEM_TYPE_TEXT) {
      const text = item.text_item?.text?.trim();
      if (text) parts.push(text);
    } else if (item.type === ITEM_TYPE_VOICE) {
      const transcript = item.voice_item?.text?.trim();
      if (transcript) parts.push(transcript);
    }
  }
  const combined = parts.join("\n").trim();
  return combined || undefined;
}
