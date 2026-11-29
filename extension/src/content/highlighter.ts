import type { WordTiming } from "../types/messages";

const HIGHLIGHT_STYLE_ID = "tuitts-highlight-style";
const SENTENCE_HIGHLIGHT_NAME = "tuitts-sentence";
const WORD_HIGHLIGHT_NAME = "tuitts-word";

const HIGHLIGHT_CSS = `
::highlight(tuitts-sentence) {
  background-color: rgba(122, 162, 247, 0.14);
}
::highlight(tuitts-word) {
  background-color: rgba(187, 154, 247, 0.38);
  color: inherit;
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

interface DomWordToken {
  raw: string;
  norm: string;
  vStart: number;
  vEnd: number;
  rawEnd: number;
  range: Range;
}

interface MappedSentence {
  sentenceRange: Range | null;
  words: DomWordToken[];
}

export interface TimedWordRange {
  start: number;
  end: number;
  range: Range;
}

const SKIPPED_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEMPLATE",
  "TEXTAREA",
  "INPUT",
  "SELECT",
]);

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

const SPEAKABLE_RE = /[\p{L}\p{N}]/u;
const LEADING_NON_WORD_RE = /^[^\p{L}\p{N}]+/u;
const TRAILING_NON_WORD_RE = /[^\p{L}\p{N}]+$/u;
const NORMALIZE_RE = /[^\p{L}\p{N}]+/gu;
const NON_SPACE_RE = /\S+/g;

function normalizeWord(word: string): string {
  return word.toLowerCase().replace(NORMALIZE_RE, "");
}

function extractNormalizedSentenceWords(sentence: string): string[] {
  const out: string[] = [];
  for (const match of sentence.matchAll(NON_SPACE_RE)) {
    const norm = normalizeWord(match[0]);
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

function isIgnoredTextNode(node: Text): boolean {
  let curr: Node | null = node.parentNode;
  while (curr) {
    if (curr instanceof HTMLElement) {
      if (
        SKIPPED_TAGS.has(curr.tagName) ||
        curr.hasAttribute("data-tuitts-host") ||
        curr.hidden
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

function collectTextSlicesFromRanges(
  selectionRanges: readonly Range[]
): { virtualText: string; slices: DomTextSlice[] } {
  const slices: DomTextSlice[] = [];
  const textParts: string[] = [];
  let virtualCursor = 0;
  let lastBlock: Element | null = null;
  let prevEndedWithWhitespace = true;
  const seenSliceKeys = new Set<Text>();

  const pushNodeSlice = (node: Text, startOff: number, endOff: number): void => {
    if (endOff <= startOff || isIgnoredTextNode(node)) {
      return;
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
    slices.push({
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
      if (!seenSliceKeys.has(textNode)) {
        seenSliceKeys.add(textNode);
        pushNodeSlice(textNode, range.startOffset, range.endOffset);
      }
      continue;
    }

    const walker = document.createTreeWalker(ancestor, NodeFilter.SHOW_TEXT);
    let current = walker.nextNode();
    while (current) {
      const textNode = current as Text;
      if (!seenSliceKeys.has(textNode) && range.intersectsNode(textNode)) {
        const startOff =
          textNode === range.startContainer ? range.startOffset : 0;
        const endOff =
          textNode === range.endContainer
            ? range.endOffset
            : textNode.data.length;
        if (endOff > startOff) {
          seenSliceKeys.add(textNode);
          pushNodeSlice(textNode, startOff, endOff);
        }
      }
      current = walker.nextNode();
    }
  }

  return {
    virtualText: textParts.join(""),
    slices,
  };
}

function buildRangeFromVirtualSpan(
  slices: readonly DomTextSlice[],
  vStart: number,
  vEnd: number
): Range | null {
  if (slices.length === 0 || vEnd <= vStart) {
    return null;
  }

  // Binary search for first slice with slice.vEnd > vStart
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

  // Binary search for last slice with slice.vStart < vEnd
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

function isRangeConnected(range: Range | null): range is Range {
  return (
    range !== null &&
    range.startContainer.isConnected &&
    range.endContainer.isConnected
  );
}

/**
 * Non-destructive host-page sentence & word highlighter powered by the
 * native Chrome CSS Custom Highlight API (`CSS.highlights` + `Highlight`).
 */
export class DomHighlighter {
  private mappedSentences: MappedSentence[] = [];
  private activeSentenceRange: Range | null = null;
  private activeWordRange: Range | null = null;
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

  private isSupported(): boolean {
    const cssObj = CSS as unknown as CssWithHighlights;
    const globalObj = globalThis as unknown as GlobalWithHighlightCtor;
    return (
      typeof CSS !== "undefined" &&
      Boolean(cssObj.highlights) &&
      typeof globalObj.Highlight === "function"
    );
  }

  private ensureStyleAndHighlights(): boolean {
    if (!this.isSupported()) {
      return false;
    }

    if (!document.getElementById(HIGHLIGHT_STYLE_ID)) {
      const styleEl = document.createElement("style");
      styleEl.id = HIGHLIGHT_STYLE_ID;
      styleEl.textContent = HIGHLIGHT_CSS;
      (document.head || document.documentElement).appendChild(styleEl);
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

  /**
   * Maps split queue sentences and all speakable words inside the captured
   * selection Range(s) to exact, non-destructive DOM Range objects.
   */
  public prepareSelectionMap(
    selectionRanges: readonly Range[],
    sentences: readonly string[]
  ): void {
    this.clear();
    this.mappedSentences = [];

    if (selectionRanges.length === 0 || sentences.length === 0) {
      return;
    }

    const { virtualText, slices } = collectTextSlicesFromRanges(selectionRanges);
    if (!virtualText || slices.length === 0) {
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
        rawStart + leadTrim < rawEnd - trailTrim
          ? rawStart + leadTrim
          : rawStart;
      const coreEnd =
        rawEnd - trailTrim > coreStart ? rawEnd - trailTrim : rawEnd;

      const norm = normalizeWord(raw);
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

    if (domWords.length === 0) {
      return;
    }

    let cursor = 0;
    for (const sentence of sentences) {
      const expectedNorms = extractNormalizedSentenceWords(sentence);
      if (expectedNorms.length === 0 || cursor >= domWords.length) {
        this.mappedSentences.push({ sentenceRange: null, words: [] });
        continue;
      }

      // Tolerant forward match of sentence start in case punctuation split tokens slightly differently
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

        // Check if DOM token combines multiple sentence words (e.g., "word—by—word")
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

        // Check if sentence token combines multiple DOM tokens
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

        // Small lookahead resync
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
      const sentenceWords = domWords.slice(startIdx, endIdx + 1);
      const sentenceRange =
        sentenceWords.length > 0
          ? buildRangeFromVirtualSpan(
              slices,
              sentenceWords[0]!.vStart,
              sentenceWords[sentenceWords.length - 1]!.rawEnd
            )
          : null;

      this.mappedSentences.push({
        sentenceRange,
        words: sentenceWords,
      });

      cursor = endIdx + 1;
    }
  }

  public getSentenceRange(sentenceIndex: number): Range | null {
    return this.mappedSentences[sentenceIndex]?.sentenceRange ?? null;
  }

  /**
   * Aligns kokoro-onnx word timings for `sentenceIndex` to its mapped DOM words,
   * tolerating punctuation, hyphenation, and compound-word differences.
   */
  public alignTimedWords(
    sentenceIndex: number,
    timings: readonly WordTiming[]
  ): TimedWordRange[] {
    const mapped = this.mappedSentences[sentenceIndex];
    if (!mapped || mapped.words.length === 0 || timings.length === 0) {
      return [];
    }

    const domWords = mapped.words;
    const timedNorms = timings.map((t) => normalizeWord(t.word));

    // Fast exact 1-to-1 path
    if (
      timings.length === domWords.length &&
      timedNorms.every((tn, idx) => tn === domWords[idx]!.norm)
    ) {
      return timings.map((t, idx) => ({
        start: t.start,
        end: t.end,
        range: domWords[idx]!.range,
      }));
    }

    const aligned: TimedWordRange[] = [];
    let ti = 0;
    let di = 0;

    while (ti < timings.length && di < domWords.length) {
      const tItem = timings[ti]!;
      const tNorm = timedNorms[ti]!;
      const dWord = domWords[di]!;
      const dNorm = dWord.norm;

      if (!tNorm) {
        ti++;
        continue;
      }

      if (tNorm === dNorm) {
        aligned.push({
          start: tItem.start,
          end: tItem.end,
          range: dWord.range,
        });
        ti++;
        di++;
        continue;
      }

      // Case 1: One DOM word corresponds to multiple timed words (e.g., "word—by—word")
      let concatTimed = tNorm;
      let countTimed = 1;
      while (
        concatTimed.length < dNorm.length &&
        ti + countTimed < timings.length
      ) {
        concatTimed += timedNorms[ti + countTimed]!;
        countTimed++;
        if (concatTimed === dNorm) {
          break;
        }
      }
      if (concatTimed === dNorm) {
        const lastTimed = timings[ti + countTimed - 1]!;
        aligned.push({
          start: tItem.start,
          end: lastTimed.end,
          range: dWord.range,
        });
        ti += countTimed;
        di++;
        continue;
      }

      // Case 2: One timed word spans multiple DOM tokens (e.g., split across punctuation)
      let concatDom = dNorm;
      let countDom = 1;
      while (
        concatDom.length < tNorm.length &&
        di + countDom < domWords.length
      ) {
        concatDom += domWords[di + countDom]!.norm;
        countDom++;
        if (concatDom === tNorm) {
          break;
        }
      }
      if (concatDom === tNorm) {
        const lastDom = domWords[di + countDom - 1]!;
        let mergedRange = dWord.range;
        try {
          const r = document.createRange();
          r.setStart(dWord.range.startContainer, dWord.range.startOffset);
          r.setEnd(lastDom.range.endContainer, lastDom.range.endOffset);
          mergedRange = r;
        } catch {
          // Keep first token's range on error
        }
        aligned.push({
          start: tItem.start,
          end: tItem.end,
          range: mergedRange,
        });
        ti++;
        di += countDom;
        continue;
      }

      // Case 3: Lookahead resync within a 4-token window
      let bestDt = -1;
      let bestDd = -1;
      let bestCost = 99;
      for (let dt = 0; dt <= 4; dt++) {
        for (let dd = 0; dd <= 4; dd++) {
          if (dt === 0 && dd === 0) {
            continue;
          }
          if (
            ti + dt < timings.length &&
            di + dd < domWords.length &&
            timedNorms[ti + dt] === domWords[di + dd]!.norm &&
            dt + dd < bestCost
          ) {
            bestDt = dt;
            bestDd = dd;
            bestCost = dt + dd;
          }
        }
      }

      if (bestDt !== -1 && bestDd !== -1) {
        const steps = Math.max(bestDt, bestDd);
        for (let s = 0; s < steps; s++) {
          const subTi = bestDt > 0 ? ti + Math.min(s, bestDt - 1) : -1;
          const subDi = bestDd > 0 ? di + Math.min(s, bestDd - 1) : -1;
          if (subTi >= ti && subTi < ti + bestDt && subDi >= di && subDi < di + bestDd) {
            const subT = timings[subTi]!;
            aligned.push({
              start: subT.start,
              end: subT.end,
              range: domWords[subDi]!.range,
            });
          }
        }
        ti += bestDt;
        di += bestDd;
        continue;
      }

      // Fallback 1-to-1 step
      aligned.push({
        start: tItem.start,
        end: tItem.end,
        range: dWord.range,
      });
      ti++;
      di++;
    }

    return aligned;
  }

  public setActiveSentence(range: Range | null): void {
    if (this.activeSentenceRange === range) {
      return;
    }
    this.activeSentenceRange = range;

    if (!this.ensureStyleAndHighlights() || !this.sentenceHighlight) {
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

    if (!this.ensureStyleAndHighlights() || !this.wordHighlight) {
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

    if (!this.isSupported()) {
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
