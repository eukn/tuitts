import type { CodeBlockMode, WordTiming } from "../types/messages";
import { isHighSymbolOrGibberish, splitTextIntoQueueChunks } from "./splitter";

const HIGHLIGHT_STYLE_ID = "tuitts-highlight-style";
const SENTENCE_HIGHLIGHT_NAME = "tuitts-sentence";
const WORD_HIGHLIGHT_NAME = "tuitts-word";
const CODE_ACTIVE_ATTR = "data-tuitts-code-active";
const BOUNDED_LOOKAHEAD_WINDOW = 6;
const CODE_SNIPPET_ANNOUNCEMENT = "Code snippet.";

const HIGHLIGHT_CSS = `
::highlight(tuitts-sentence) {
  background-color: rgba(122, 162, 247, 0.14);
}
::highlight(tuitts-word) {
  background-color: rgba(187, 154, 247, 0.38);
  color: inherit;
}
[${CODE_ACTIVE_ATTR}="true"] {
  outline: 1.5px solid rgba(122, 162, 247, 0.52) !important;
  outline-offset: 2px !important;
  background-color: rgba(122, 162, 247, 0.08) !important;
  border-radius: 4px;
}
`;

interface NativeHighlight {
  priority?: number;
  clear(): void;
  add(range: AbstractRange): void;
}

interface NativeHighlightRegistry {
  set(name: string, highlight: NativeHighlight): void;
  delete(name: string): boolean;
}

interface CssWithHighlights {
  highlights?: NativeHighlightRegistry;
}

interface GlobalWithHighlightCtor {
  Highlight?: new (...ranges: AbstractRange[]) => NativeHighlight;
}

interface DomTextSlice {
  node: Text;
  nodeStartOffset: number;
  vStart: number;
  vEnd: number;
}

export interface DomWordToken {
  raw: string;
  norm: string;
  vStart: number;
  vEnd: number;
  rawEnd: number;
  range: Range;
}

export interface QueueItem {
  text: string;
  isSynthetic: boolean;
  element?: Element | null;
  sentenceRange?: Range | null;
  domWords?: DomWordToken[];
}

export interface TimedWordSlot {
  start: number;
  end: number;
  range: Range | null;
}

const SKIPPED_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEMPLATE",
  "TEXTAREA",
  "INPUT",
  "SELECT",
  "SVG",
  "CANVAS",
]);

const WHOLE_PAGE_CHROME_TAGS = new Set(["NAV", "FOOTER", "ASIDE"]);

const BLOCK_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DD",
  "DIV",
  "DL",
  "DT",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "FORM",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HEADER",
  "HR",
  "LI",
  "MAIN",
  "NAV",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "TABLE",
  "TBODY",
  "TD",
  "TFOOT",
  "TH",
  "THEAD",
  "TR",
  "UL",
]);

const CODE_CONTAINER_SELECTOR =
  ".CodeMirror, .monaco-editor, .hljs, .prism";

const SPEAKABLE_RE = /[\p{L}\p{N}]/u;
const LEADING_NON_WORD_RE = /^[^\p{L}\p{N}]+/u;
const TRAILING_NON_WORD_RE = /[^\p{L}\p{N}]+$/u;
const ASCII_STRIP_RE = /[^a-z0-9]+/g;
const UNICODE_STRIP_RE = /[^\p{L}\p{N}]+/gu;
const NON_SPACE_RE = /\S+/g;

/**
 * Normalizes word tokens for self-healing alignment:
 * lowercases and strips [^a-z0-9] (falling back to Unicode alphanumeric for non-Latin scripts).
 */
export function normalizeHighlightToken(word: string): string {
  const lower = word.toLowerCase();
  const asciiNorm = lower.replace(ASCII_STRIP_RE, "");
  if (asciiNorm.length > 0) {
    return asciiNorm;
  }
  return lower.replace(UNICODE_STRIP_RE, "");
}

function extractNormalizedSentenceWords(sentence: string): string[] {
  const out: string[] = [];
  for (const match of sentence.matchAll(NON_SPACE_RE)) {
    const norm = normalizeHighlightToken(match[0]);
    if (norm.length > 0) {
      out.push(norm);
    }
  }
  return out;
}

function getNearestBlockAncestor(node: Node): Element | null {
  let curr: Node | null = node.parentNode;
  while (curr && curr instanceof Element) {
    if (BLOCK_TAGS.has(curr.tagName)) {
      return curr;
    }
    curr = curr.parentNode;
  }
  return null;
}

function findCodeBlockAncestor(node: Text): Element | null {
  const parent = node.parentElement;
  if (!parent) {
    return null;
  }

  // Prefer outermost <pre> first so <pre><code class="hljs">...</code></pre> resolves to <pre>
  const preEl = parent.closest("pre");
  if (preEl) {
    return preEl;
  }

  const editorOrHighlightEl = parent.closest(CODE_CONTAINER_SELECTOR);
  if (!editorOrHighlightEl) {
    return null;
  }

  // Treat inline <code class="hljs">foo()</code> inside a paragraph as inline prose, not a block
  if (
    editorOrHighlightEl.tagName === "CODE" ||
    editorOrHighlightEl.tagName === "SPAN"
  ) {
    const text = editorOrHighlightEl.textContent ?? "";
    if (!text.includes("\n") && text.length < 100) {
      return null;
    }
  }

  return editorOrHighlightEl;
}

function isIgnoredTextNode(node: Text, isWholePage: boolean): boolean {
  let curr: Node | null = node.parentNode;
  while (curr) {
    if (curr instanceof HTMLElement) {
      if (
        SKIPPED_TAGS.has(curr.tagName) ||
        curr.hasAttribute("data-tuitts-host") ||
        curr.hidden ||
        curr.getAttribute("aria-hidden") === "true"
      ) {
        return true;
      }
      if (
        isWholePage &&
        (WHOLE_PAGE_CHROME_TAGS.has(curr.tagName) ||
          curr.getAttribute("role") === "navigation")
      ) {
        return true;
      }
    } else if (curr instanceof Element && SKIPPED_TAGS.has(curr.tagName)) {
      return true;
    }
    curr = curr.parentNode;
  }
  return false;
}

function buildRangeFromVirtualSpan(
  slices: readonly DomTextSlice[],
  vStart: number,
  vEnd: number
): Range | null {
  if (slices.length === 0 || vEnd <= vStart) {
    return null;
  }

  let lo = 0;
  let hi = slices.length - 1;
  let startSliceIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const s = slices[mid]!;
    if (s.vEnd > vStart) {
      startSliceIdx = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }

  lo = 0;
  hi = slices.length - 1;
  let endSliceIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const s = slices[mid]!;
    if (s.vStart < vEnd) {
      endSliceIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (
    startSliceIdx === -1 ||
    endSliceIdx === -1 ||
    startSliceIdx > endSliceIdx
  ) {
    return null;
  }

  const firstSlice = slices[startSliceIdx]!;
  const lastSlice = slices[endSliceIdx]!;

  const clampedStart = Math.max(firstSlice.vStart, vStart);
  const clampedEnd = Math.min(lastSlice.vEnd, vEnd);

  const domStartOffset =
    firstSlice.nodeStartOffset + (clampedStart - firstSlice.vStart);
  const domEndOffset =
    lastSlice.nodeStartOffset + (clampedEnd - lastSlice.vStart);

  try {
    const domRange = document.createRange();
    domRange.setStart(firstSlice.node, domStartOffset);
    domRange.setEnd(lastSlice.node, domEndOffset);
    return domRange.collapsed ? null : domRange;
  } catch {
    return null;
  }
}

function flushProseSegmentToQueueItems(
  virtualText: string,
  slices: readonly DomTextSlice[],
  codeBlockMode: CodeBlockMode,
  outputItems: QueueItem[]
): void {
  if (!virtualText.trim() || slices.length === 0) {
    return;
  }

  const sentences = splitTextIntoQueueChunks(virtualText);
  if (sentences.length === 0) {
    return;
  }

  const domWords: DomWordToken[] = [];
  for (const match of virtualText.matchAll(NON_SPACE_RE)) {
    const raw = match[0];
    if (!SPEAKABLE_RE.test(raw)) {
      continue;
    }

    const rawStart = match.index ?? 0;
    const rawEnd = rawStart + raw.length;
    const leadTrim = raw.match(LEADING_NON_WORD_RE)?.[0].length ?? 0;
    const trailTrim = raw.match(TRAILING_NON_WORD_RE)?.[0].length ?? 0;

    const coreStart =
      rawStart + leadTrim < rawEnd - trailTrim ? rawStart + leadTrim : rawStart;
    const coreEnd =
      rawEnd - trailTrim > coreStart ? rawEnd - trailTrim : rawEnd;

    const norm = normalizeHighlightToken(raw);
    if (!norm) {
      continue;
    }

    const wordRange = buildRangeFromVirtualSpan(slices, coreStart, coreEnd);
    if (!wordRange) {
      continue;
    }

    domWords.push({
      raw,
      norm,
      vStart: coreStart,
      vEnd: coreEnd,
      rawEnd,
      range: wordRange,
    });
  }

  let cursor = 0;

  for (const sentence of sentences) {
    const expectedNorms = extractNormalizedSentenceWords(sentence);
    let sentenceWords: DomWordToken[] = [];
    let sentenceRange: Range | null = null;

    if (expectedNorms.length > 0 && cursor < domWords.length) {
      const firstNorm = expectedNorms[0]!;
      let startIdx = cursor;
      for (
        let probe = cursor;
        probe < Math.min(domWords.length, cursor + 4);
        probe++
      ) {
        const dw = domWords[probe]!.norm;
        if (
          dw === firstNorm ||
          dw.startsWith(firstNorm) ||
          firstNorm.startsWith(dw)
        ) {
          startIdx = probe;
          break;
        }
      }

      let domIdx = startIdx;
      let sentIdx = 0;
      while (sentIdx < expectedNorms.length && domIdx < domWords.length) {
        const sNorm = expectedNorms[sentIdx]!;
        const dNorm = domWords[domIdx]!.norm;

        if (sNorm === dNorm) {
          sentIdx++;
          domIdx++;
          continue;
        }

        // Check compound DOM word
        let combinedSent = sNorm;
        let consumedSent = 1;
        while (
          combinedSent.length < dNorm.length &&
          sentIdx + consumedSent < expectedNorms.length
        ) {
          combinedSent += expectedNorms[sentIdx + consumedSent]!;
          consumedSent++;
          if (combinedSent === dNorm) {
            break;
          }
        }
        if (combinedSent === dNorm) {
          sentIdx += consumedSent;
          domIdx++;
          continue;
        }

        // Check compound sentence word
        let combinedDom = dNorm;
        let consumedDom = 1;
        while (
          combinedDom.length < sNorm.length &&
          domIdx + consumedDom < domWords.length
        ) {
          combinedDom += domWords[domIdx + consumedDom]!.norm;
          consumedDom++;
          if (combinedDom === sNorm) {
            break;
          }
        }
        if (combinedDom === sNorm) {
          sentIdx++;
          domIdx += consumedDom;
          continue;
        }

        // Bounded sentence resync
        let synced = false;
        for (let ds = 0; ds <= 2 && !synced; ds++) {
          for (let dd = 0; dd <= 2 && !synced; dd++) {
            if (ds === 0 && dd === 0) {
              continue;
            }
            if (
              sentIdx + ds < expectedNorms.length &&
              domIdx + dd < domWords.length &&
              expectedNorms[sentIdx + ds] === domWords[domIdx + dd]!.norm
            ) {
              sentIdx += ds;
              domIdx += dd;
              synced = true;
            }
          }
        }

        if (!synced) {
          sentIdx++;
          domIdx++;
        }
      }

      const endIdx = Math.max(startIdx, domIdx - 1);
      sentenceWords = domWords.slice(startIdx, endIdx + 1);
      sentenceRange =
        sentenceWords.length > 0
          ? buildRangeFromVirtualSpan(
              slices,
              sentenceWords[0]!.vStart,
              sentenceWords[sentenceWords.length - 1]!.rawEnd
            )
          : null;
      cursor = endIdx + 1;
    }

    // Apply symbol-density / gibberish filter when codeBlockMode !== "read"
    if (codeBlockMode !== "read" && isHighSymbolOrGibberish(sentence)) {
      if (codeBlockMode === "announce") {
        const blockEl = sentenceRange
          ? getNearestBlockAncestor(sentenceRange.startContainer)
          : null;
        const prev = outputItems[outputItems.length - 1];
        if (!prev || !prev.isSynthetic || prev.element !== blockEl) {
          outputItems.push({
            text: CODE_SNIPPET_ANNOUNCEMENT,
            isSynthetic: true,
            element: blockEl,
          });
        }
      }
      continue;
    }

    outputItems.push({
      text: sentence,
      isSynthetic: false,
      sentenceRange,
      domWords: sentenceWords,
    });
  }
}

/**
 * Extracts QueueItem[] from DOM Range(s), handling <pre> / code containers once
 * via `seenCodeBlocks` and filtering high-symbol gibberish according to `codeBlockMode`.
 */
export function buildQueueItemsFromDom(options: {
  fallbackText: string;
  selectionRanges: readonly Range[];
  codeBlockMode: CodeBlockMode;
  isWholePage?: boolean;
}): QueueItem[] {
  const {
    fallbackText,
    selectionRanges,
    codeBlockMode,
    isWholePage = false,
  } = options;

  const items: QueueItem[] = [];
  const seenCodeBlocks = new Set<Element>();
  const seenTextNodes = new Set<Text>();

  let currentSlices: DomTextSlice[] = [];
  let textParts: string[] = [];
  let virtualCursor = 0;
  let lastBlock: Element | null = null;
  let prevEndedWithWhitespace = true;

  const flushCurrentProse = (): void => {
    if (currentSlices.length > 0) {
      flushProseSegmentToQueueItems(
        textParts.join(""),
        currentSlices,
        codeBlockMode,
        items
      );
      currentSlices = [];
      textParts = [];
      virtualCursor = 0;
      lastBlock = null;
      prevEndedWithWhitespace = true;
    }
  };

  const handleTextSlice = (
    node: Text,
    startOff: number,
    endOff: number
  ): void => {
    if (endOff <= startOff || isIgnoredTextNode(node, isWholePage)) {
      return;
    }

    if (codeBlockMode !== "read") {
      const codeBlockEl = findCodeBlockAncestor(node);
      if (codeBlockEl) {
        flushCurrentProse();
        if (!seenCodeBlocks.has(codeBlockEl)) {
          seenCodeBlocks.add(codeBlockEl);
          if (
            codeBlockMode === "announce" &&
            (codeBlockEl.textContent?.trim().length ?? 0) > 0
          ) {
            items.push({
              text: CODE_SNIPPET_ANNOUNCEMENT,
              isSynthetic: true,
              element: codeBlockEl,
            });
          }
        }
        return;
      }
    }

    const content = node.data.slice(startOff, endOff);
    if (content.length === 0) {
      return;
    }

    const block = getNearestBlockAncestor(node);
    if (
      lastBlock !== null &&
      block !== lastBlock &&
      !prevEndedWithWhitespace &&
      !/^\s/.test(content)
    ) {
      textParts.push("\n");
      virtualCursor += 1;
    }

    const vStart = virtualCursor;
    const vEnd = vStart + content.length;
    currentSlices.push({
      node,
      nodeStartOffset: startOff,
      vStart,
      vEnd,
    });
    textParts.push(content);
    virtualCursor = vEnd;
    lastBlock = block;
    prevEndedWithWhitespace = /\s$/.test(content);
  };

  for (const range of selectionRanges) {
    if (range.collapsed || !range.commonAncestorContainer.isConnected) {
      continue;
    }

    const ancestor = range.commonAncestorContainer;
    if (ancestor.nodeType === Node.TEXT_NODE) {
      const textNode = ancestor as Text;
      if (!seenTextNodes.has(textNode)) {
        seenTextNodes.add(textNode);
        handleTextSlice(textNode, range.startOffset, range.endOffset);
      }
      continue;
    }

    const walker = document.createTreeWalker(ancestor, NodeFilter.SHOW_TEXT);
    let current = walker.nextNode();
    while (current) {
      const textNode = current as Text;
      if (!seenTextNodes.has(textNode) && range.intersectsNode(textNode)) {
        const startOff =
          textNode === range.startContainer ? range.startOffset : 0;
        const endOff =
          textNode === range.endContainer
            ? range.endOffset
            : textNode.data.length;
        if (endOff > startOff) {
          seenTextNodes.add(textNode);
          handleTextSlice(textNode, startOff, endOff);
        }
      }
      current = walker.nextNode();
    }
  }

  flushCurrentProse();

  if (items.length > 0) {
    return items;
  }

  // Plain-text fallback when live DOM selection ranges were unavailable
  const fallbackChunks = splitTextIntoQueueChunks(fallbackText);
  for (const chunk of fallbackChunks) {
    if (codeBlockMode !== "read" && isHighSymbolOrGibberish(chunk)) {
      if (codeBlockMode === "announce") {
        const prev = items[items.length - 1];
        if (!prev || !prev.isSynthetic) {
          items.push({
            text: CODE_SNIPPET_ANNOUNCEMENT,
            isSynthetic: true,
          });
        }
      }
      continue;
    }
    items.push({
      text: chunk,
      isSynthetic: false,
    });
  }

  return items;
}

/**
 * Self-healing bounded-lookahead word-to-DOM alignment for a single sentence:
 * - Resets `domCursor = 0` per sentence so mismatches never cascade.
 * - Searches [domCursor .. domCursor + 6] for an exact, prefix, or substring match.
 * - On miss, holds `domCursor` steady and emits `range: null` (clearing word highlight
 *   momentarily while preserving sentence highlight until the next normal word).
 */
export function alignSentenceWordsSelfHealing(
  domWords: readonly DomWordToken[],
  timings: readonly WordTiming[]
): TimedWordSlot[] {
  if (domWords.length === 0 || timings.length === 0) {
    return [];
  }

  const slots: TimedWordSlot[] = [];
  let domCursor = 0;

  for (let tIdx = 0; tIdx < timings.length; tIdx++) {
    const tItem = timings[tIdx]!;
    const tNorm = normalizeHighlightToken(tItem.word);

    if (!tNorm || domCursor >= domWords.length) {
      slots.push({ start: tItem.start, end: tItem.end, range: null });
      continue;
    }

    const searchEnd = Math.min(
      domWords.length - 1,
      domCursor + BOUNDED_LOOKAHEAD_WINDOW
    );

    let matchedIdx = -1;

    // 1. Prefer exact normalized match within [domCursor .. domCursor + 6]
    for (let i = domCursor; i <= searchEnd; i++) {
      if (domWords[i]!.norm === tNorm) {
        matchedIdx = i;
        break;
      }
    }

    // 2. Prefix or substring match within [domCursor .. domCursor + 6]
    if (matchedIdx === -1) {
      for (let i = domCursor; i <= searchEnd; i++) {
        const dNorm = domWords[i]!.norm;
        const minLen = Math.min(dNorm.length, tNorm.length);
        const isPrefixMatch =
          minLen >= 2 &&
          (dNorm.startsWith(tNorm) || tNorm.startsWith(dNorm));
        const isSubstringMatch =
          (tNorm.length >= 3 && dNorm.includes(tNorm)) ||
          (dNorm.length >= 3 && tNorm.includes(dNorm));

        if (isPrefixMatch || isSubstringMatch) {
          matchedIdx = i;
          break;
        }
      }
    }

    if (matchedIdx !== -1) {
      const matchedDom = domWords[matchedIdx]!;
      slots.push({
        start: tItem.start,
        end: tItem.end,
        range: matchedDom.range,
      });

      // If a single compound DOM word (e.g. "word-by-word") contains the next timed subword too,
      // hold cursor at `matchedIdx` for that subword before advancing to `matchedIdx + 1`.
      const nextRaw = timings[tIdx + 1]?.word;
      const nextNorm = nextRaw ? normalizeHighlightToken(nextRaw) : "";
      const nextDomNorm = domWords[matchedIdx + 1]?.norm ?? "";
      if (
        nextNorm.length >= 2 &&
        matchedDom.norm !== tNorm &&
        matchedDom.norm.includes(nextNorm) &&
        nextDomNorm !== nextNorm
      ) {
        domCursor = matchedIdx;
      } else {
        domCursor = matchedIdx + 1;
      }
    } else {
      // Hold domCursor steady and momentarily clear word highlight
      slots.push({
        start: tItem.start,
        end: tItem.end,
        range: null,
      });
    }
  }

  return slots;
}

function isRangeConnected(range: Range | null): range is Range {
  return (
    range !== null &&
    range.startContainer.isConnected &&
    range.endContainer.isConnected
  );
}

/**
 * Non-destructive host-page sentence, word, and code-block highlighter powered
 * by the CSS Custom Highlight API (`CSS.highlights` + `Highlight`).
 */
export class DomHighlighter {
  private activeSentenceRange: Range | null = null;
  private activeWordRange: Range | null = null;
  private activeCodeElement: Element | null = null;
  private sentenceHighlight: NativeHighlight | null = null;
  private wordHighlight: NativeHighlight | null = null;

  public static cloneLiveSelectionRanges(): Range[] {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) {
      return [];
    }

    const cloned: Range[] = [];
    for (let i = 0; i < selection.rangeCount; i++) {
      const r = selection.getRangeAt(i);
      if (!r.collapsed) {
        cloned.push(r.cloneRange());
      }
    }
    return cloned;
  }

  public static buildReadablePageRange(): { text: string; ranges: Range[] } {
    const root =
      document.querySelector("article, [role='main'], main") ?? document.body;
    if (!root) {
      return { text: "", ranges: [] };
    }

    const range = document.createRange();
    range.selectNodeContents(root);
    const text = root.textContent?.trim() ?? "";
    return { text, ranges: [range] };
  }

  private isHighlightApiSupported(): boolean {
    const cssObj = CSS as unknown as CssWithHighlights;
    const globalObj = globalThis as unknown as GlobalWithHighlightCtor;
    return (
      typeof CSS !== "undefined" &&
      Boolean(cssObj.highlights) &&
      typeof globalObj.Highlight === "function"
    );
  }

  private ensureStyleInjected(): void {
    if (!document.getElementById(HIGHLIGHT_STYLE_ID)) {
      const styleEl = document.createElement("style");
      styleEl.id = HIGHLIGHT_STYLE_ID;
      styleEl.textContent = HIGHLIGHT_CSS;
      (document.head || document.documentElement).appendChild(styleEl);
    }
  }

  private ensureHighlights(): boolean {
    this.ensureStyleInjected();
    if (!this.isHighlightApiSupported()) {
      return false;
    }

    const registry = (CSS as unknown as CssWithHighlights).highlights!;
    const HighlightCtor = (globalThis as unknown as GlobalWithHighlightCtor)
      .Highlight!;

    if (!this.sentenceHighlight) {
      this.sentenceHighlight = new HighlightCtor();
      this.sentenceHighlight.priority = 1;
    }
    if (!this.wordHighlight) {
      this.wordHighlight = new HighlightCtor();
      this.wordHighlight.priority = 2;
    }

    registry.set(SENTENCE_HIGHLIGHT_NAME, this.sentenceHighlight);
    registry.set(WORD_HIGHLIGHT_NAME, this.wordHighlight);
    return true;
  }

  public setActiveCodeBlock(element: Element | null): void {
    if (this.activeCodeElement === element) {
      return;
    }

    if (this.activeCodeElement) {
      this.activeCodeElement.removeAttribute(CODE_ACTIVE_ATTR);
      this.activeCodeElement = null;
    }

    if (element && element.isConnected) {
      this.ensureStyleInjected();
      element.setAttribute(CODE_ACTIVE_ATTR, "true");
      this.activeCodeElement = element;
    }
  }

  public setActiveSentence(range: Range | null): void {
    if (this.activeSentenceRange === range) {
      return;
    }
    this.activeSentenceRange = range;

    if (!this.ensureHighlights() || !this.sentenceHighlight) {
      return;
    }

    this.sentenceHighlight.clear();
    if (isRangeConnected(range)) {
      this.sentenceHighlight.add(range);
    }
  }

  public setActiveWord(range: Range | null): void {
    if (this.activeWordRange === range) {
      return;
    }
    this.activeWordRange = range;

    if (!this.ensureHighlights() || !this.wordHighlight) {
      return;
    }

    this.wordHighlight.clear();
    if (isRangeConnected(range)) {
      this.wordHighlight.add(range);
    }
  }

  public clear(): void {
    this.activeSentenceRange = null;
    this.activeWordRange = null;
    this.setActiveCodeBlock(null);

    if (!this.isHighlightApiSupported()) {
      return;
    }

    if (this.sentenceHighlight) {
      this.sentenceHighlight.clear();
    }
    if (this.wordHighlight) {
      this.wordHighlight.clear();
    }

    const registry = (CSS as unknown as CssWithHighlights).highlights;
    if (registry) {
      registry.delete(SENTENCE_HIGHLIGHT_NAME);
      registry.delete(WORD_HIGHLIGHT_NAME);
    }
  }
}
