import {
  useLayoutEffect,
  useRef,
  type HTMLAttributes,
  type ReactNode,
} from "react";

const FULL_WIDTH_DESCENDANT_SELECTOR =
  "pre, table, figure, hr, [data-connection-card], .agent-status-card, .tiptap-table-scroll-wrapper, .message-code-block";

const RTL_UNSUPPORTED_INDENT_SELECTOR = "ul, ol, blockquote";

const ATOMIC_INLINE_TAGS = new Set([
  "A",
  "BUTTON",
  "CODE",
  "IMG",
  "INPUT",
  "MARK",
  "SVG",
]);

interface ObservedCardEntry {
  bubbles: Set<HTMLElement>;
  lastWidth: number | null;
}

const observedCards = new WeakMap<Element, ObservedCardEntry>();
const mountedBubbles = new Set<HTMLElement>();
const pendingMicrotaskBubbles = new Set<HTMLElement>();
let microtaskScheduled = false;
let sharedResizeObserver: ResizeObserver | null | undefined;
let fontListenerBound = false;

function flushBubbleSet(queue: Set<HTMLElement>) {
  if (queue.size === 0) return;
  const batch = [...queue];
  queue.clear();
  tightenBubbleBatch(batch);
}

/** Flushes any queued bubble width measurements immediately. */
export function flushPendingBubbleTighten() {
  microtaskScheduled = false;
  flushBubbleSet(pendingMicrotaskBubbles);
}

function scheduleBubbleTighten(bubble: HTMLElement) {
  pendingMicrotaskBubbles.add(bubble);
  if (microtaskScheduled) return;
  microtaskScheduled = true;
  queueMicrotask(() => {
    microtaskScheduled = false;
    flushBubbleSet(pendingMicrotaskBubbles);
  });
}

function getSharedResizeObserver(): ResizeObserver | null {
  if (sharedResizeObserver !== undefined) return sharedResizeObserver;
  if (typeof ResizeObserver === "undefined") {
    sharedResizeObserver = null;
    return null;
  }
  sharedResizeObserver = new ResizeObserver((entries) => {
    const dirty: HTMLElement[] = [];
    for (const entry of entries) {
      const record = observedCards.get(entry.target);
      if (!record) continue;
      const width = entry.contentRect.width;
      // Record the initial unscaled content width without forcing a duplicate
      // pass on mount (which also avoids scale-transform mismatches during
      // entrance animations).
      if (record.lastWidth === null) {
        record.lastWidth = width;
        continue;
      }
      if (Math.abs(width - record.lastWidth) < 0.5) continue;
      record.lastWidth = width;
      for (const bubble of record.bubbles) {
        dirty.push(bubble);
      }
    }
    if (dirty.length > 0) {
      tightenBubbleBatch(dirty);
    }
  });
  return sharedResizeObserver;
}

function bindFontLoadSync() {
  if (fontListenerBound || typeof document === "undefined") return;
  const fonts = document.fonts;
  if (!fonts) return;
  fontListenerBound = true;
  const sync = () => {
    if (mountedBubbles.size > 0) {
      tightenBubbleBatch([...mountedBubbles]);
    }
  };
  void fonts.ready.then(sync);
  fonts.addEventListener?.("loadingdone", sync);
}

function registerBubble(bubble: HTMLElement): () => void {
  mountedBubbles.add(bubble);
  bindFontLoadSync();
  const card = bubble.closest(".room-message-card");
  const observer = card ? getSharedResizeObserver() : null;
  if (card && observer) {
    let record = observedCards.get(card);
    if (!record) {
      record = {
        bubbles: new Set(),
        lastWidth: null,
      };
      observedCards.set(card, record);
      observer.observe(card);
    }
    record.bubbles.add(bubble);
  }
  return () => {
    mountedBubbles.delete(bubble);
    pendingMicrotaskBubbles.delete(bubble);
    if (card && observer) {
      const record = observedCards.get(card);
      if (record) {
        record.bubbles.delete(bubble);
        if (record.bubbles.size === 0) {
          observer.unobserve(card);
          observedCards.delete(card);
        }
      }
    }
  };
}

function directBodyElements(bubble: HTMLElement): HTMLElement[] {
  const bodies: HTMLElement[] = [];
  for (const child of bubble.children) {
    if (
      child instanceof HTMLElement &&
      child.classList.contains("message-row-body")
    ) {
      bodies.push(child);
    }
  }
  return bodies;
}

/**
 * Computes the tight border-box width (in CSS pixels) that wraps the widest
 * rendered line inside a `.room-message-bubble`, eliminating the trailing
 * empty space CSS `width: fit-content` leaves after soft line wraps.
 * Returns `null` when the bubble is already tight, unmeasured, or holds a
 * full-width block such as a code block or table.
 */
export function measureTightBubbleWidth(bubble: HTMLElement): number | null {
  if (
    typeof document === "undefined" ||
    typeof document.createRange !== "function"
  ) {
    return null;
  }
  if (bubble.querySelector(FULL_WIDTH_DESCENDANT_SELECTOR)) {
    return null;
  }
  const bodies = directBodyElements(bubble);
  if (bodies.length === 0) return null;

  const layoutWidth = bubble.offsetWidth;
  const bubbleRect = bubble.getBoundingClientRect();
  if (layoutWidth <= 0 || bubbleRect.width <= 0) return null;

  // Normalize out any active CSS transform scale (e.g. entrance pop animation)
  // so measured line widths stay in untransformed CSS pixels.
  const scaleX = bubbleRect.width / layoutWidth;
  if (scaleX < 0.05) return null;

  const computed = getComputedStyle(bubble);
  const padLeft = parseFloat(computed.paddingLeft) || 0;
  const padRight = parseFloat(computed.paddingRight) || 0;
  const borderLeft = parseFloat(computed.borderLeftWidth) || 0;
  const borderRight = parseFloat(computed.borderRightWidth) || 0;
  const isRtl = computed.direction === "rtl";
  if (isRtl && bubble.querySelector(RTL_UNSUPPORTED_INDENT_SELECTOR)) {
    return null;
  }

  const contentLeft = bubbleRect.left + (borderLeft + padLeft) * scaleX;
  const contentRight = bubbleRect.right - (borderRight + padRight) * scaleX;

  let maxRight = contentLeft;
  let minLeft = contentRight;
  let sawRect = false;

  const range = document.createRange();
  const trackRects = (rects: DOMRectList | readonly DOMRect[]) => {
    for (const rect of rects) {
      if (rect.width <= 0 || rect.height <= 0) continue;
      sawRect = true;
      if (rect.right > maxRight) maxRight = rect.right;
      if (rect.left < minLeft) minLeft = rect.left;
    }
  };

  for (const body of bodies) {
    const walker = document.createTreeWalker(
      body,
      NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
    );
    let node = walker.nextNode();
    while (node) {
      if (node.nodeType === Node.TEXT_NODE) {
        if (node.nodeValue && node.nodeValue.trim() !== "") {
          range.selectNodeContents(node);
          trackRects(range.getClientRects());
        }
      } else if (
        node.nodeType === Node.ELEMENT_NODE &&
        ATOMIC_INLINE_TAGS.has((node as Element).tagName)
      ) {
        trackRects((node as Element).getClientRects());
      }
      node = walker.nextNode();
    }
  }

  if (!sawRect) return null;

  const contentWidthCss = isRtl
    ? (contentRight - minLeft) / scaleX
    : (maxRight - contentLeft) / scaleX;
  if (contentWidthCss <= 0) return null;

  // Add a 1px buffer above the ceiling so subpixel font rounding never
  // forces a wrapped line onto an extra line.
  const tightWidth =
    Math.ceil(contentWidthCss + padLeft + padRight + borderLeft + borderRight) +
    1;

  if (tightWidth >= layoutWidth - 1) return null;
  return tightWidth;
}

function tightenBubbleBatch(bubbles: readonly HTMLElement[]) {
  for (const bubble of bubbles) {
    if (bubble.style.width) {
      bubble.style.width = "";
    }
  }
  const updates: Array<readonly [HTMLElement, number]> = [];
  for (const bubble of bubbles) {
    if (!bubble.isConnected) continue;
    const tight = measureTightBubbleWidth(bubble);
    if (tight !== null) {
      updates.push([bubble, tight]);
    }
  }
  for (const [bubble, tight] of updates) {
    bubble.style.width = `${tight}px`;
  }
}

export interface MessageBubbleProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
  /** Value that changes whenever the bubble's rendered copy changes. */
  contentKey: string;
  /** Skips JS pixel-width tightening while streaming text grows naturally. */
  streaming?: boolean;
}

/**
 * Renders a `.room-message-bubble` that hugs its widest wrapped text line
 * before paint so soft-wrapped messages never leave a blank trailing tail or
 * jump wide across live-draft, pending, and committed states.
 */
export function MessageBubble({
  children,
  contentKey,
  streaming = false,
  ...props
}: MessageBubbleProps) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const bubble = ref.current;
    if (!bubble || streaming) return;
    return registerBubble(bubble);
  }, [streaming]);

  useLayoutEffect(() => {
    const bubble = ref.current;
    if (!bubble) return;
    if (streaming) {
      // Let CSS handle natural growth while text streams in; locking an earlier
      // tight pixel width would squeeze incoming words onto an extra line for a
      // frame and bounce the timeline height back up once re-measured.
      pendingMicrotaskBubbles.delete(bubble);
      if (bubble.style.width) {
        bubble.style.width = "";
      }
      return;
    }
    scheduleBubbleTighten(bubble);
  }, [contentKey, streaming]);

  return (
    <div {...props} ref={ref}>
      {children}
    </div>
  );
}
