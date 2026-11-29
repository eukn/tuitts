/**
 * Splits arbitrary webpage selections into concise, natural sentences/clauses
 * using Intl.Segmenter (with regex fallback) so sentence 0 synthesizes in <500ms.
 */

interface SegmenterSegment {
  segment: string;
}

interface SentenceSegmenter {
  segment(input: string): Iterable<SegmenterSegment>;
}

interface IntlWithSegmenter {
  Segmenter?: new (
    locales?: string | string[],
    options?: { granularity: "sentence" }
  ) => SentenceSegmenter;
}

const FIRST_CHUNK_MAX_CHARS = 150;
const STANDARD_CHUNK_MAX_CHARS = 210;
const MIN_STANDALONE_CHARS = 10;

const PARAGRAPH_SPLIT_RE = /\r?\n+/;
const FALLBACK_SENTENCE_RE = /(?<=[.!?।！？]+["'”’)\]]*)\s+/;
const CLAUSE_SPLIT_RE = /(?<=[;:—–])\s+|(?<=,)\s+/;
const SPEAKABLE_CHAR_RE = /[\p{L}\p{N}]/u;

let cachedSegmenter: SentenceSegmenter | null | undefined;

function getSentenceSegmenter(): SentenceSegmenter | null {
  if (cachedSegmenter !== undefined) {
    return cachedSegmenter;
  }

  try {
    const intlObj = Intl as unknown as IntlWithSegmenter;
    if (typeof intlObj.Segmenter === "function") {
      cachedSegmenter = new intlObj.Segmenter(undefined, {
        granularity: "sentence",
      });
      return cachedSegmenter;
    }
  } catch {
    // Fall back to regex splitter
  }

  cachedSegmenter = null;
  return null;
}

function segmentParagraph(paragraph: string): string[] {
  const segmenter = getSentenceSegmenter();
  if (segmenter) {
    const out: string[] = [];
    for (const item of segmenter.segment(paragraph)) {
      const cleaned = item.segment.replace(/\s+/g, " ").trim();
      if (cleaned && SPEAKABLE_CHAR_RE.test(cleaned)) {
        out.push(cleaned);
      }
    }
    return out;
  }

  return paragraph
    .split(FALLBACK_SENTENCE_RE)
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter((part) => part.length > 0 && SPEAKABLE_CHAR_RE.test(part));
}

function splitLongSentence(sentence: string, maxChars: number): string[] {
  if (sentence.length <= maxChars) {
    return [sentence];
  }

  const clauses = sentence
    .split(CLAUSE_SPLIT_RE)
    .map((c) => c.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let current = "";

  const pushWords = (fragment: string): void => {
    const words = fragment.split(/\s+/).filter(Boolean);
    let sub = "";
    for (const word of words) {
      if (word.length > maxChars) {
        if (sub) {
          chunks.push(sub);
          sub = "";
        }
        for (let i = 0; i < word.length; i += maxChars) {
          chunks.push(word.slice(i, i + maxChars));
        }
      } else if (!sub) {
        sub = word;
      } else if (sub.length + 1 + word.length <= maxChars) {
        sub = `${sub} ${word}`;
      } else {
        chunks.push(sub);
        sub = word;
      }
    }
    if (sub) {
      current = sub;
    }
  };

  for (const clause of clauses) {
    if (clause.length > maxChars) {
      if (current) {
        chunks.push(current);
        current = "";
      }
      pushWords(clause);
    } else if (!current) {
      current = clause;
    } else if (current.length + 1 + clause.length <= maxChars) {
      current = `${current} ${clause}`;
    } else {
      chunks.push(current);
      current = clause;
    }
  }

  if (current) {
    chunks.push(current);
  }

  return chunks.filter((c) => SPEAKABLE_CHAR_RE.test(c));
}

export function splitTextIntoQueueChunks(rawText: string): string[] {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return [];
  }

  const paragraphs = trimmed
    .split(PARAGRAPH_SPLIT_RE)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  const rawSentences: string[] = [];
  for (const paragraph of paragraphs) {
    rawSentences.push(...segmentParagraph(paragraph));
  }

  if (rawSentences.length === 0) {
    return SPEAKABLE_CHAR_RE.test(trimmed) ? [trimmed] : [];
  }

  // Merge ultra-short prefixes (e.g., "1.", "Dr.", "Step A:") into the next sentence
  const merged: string[] = [];
  let carry = "";

  for (const sentence of rawSentences) {
    const candidate = carry ? `${carry} ${sentence}` : sentence;
    if (
      candidate.length < MIN_STANDALONE_CHARS &&
      candidate.length <= FIRST_CHUNK_MAX_CHARS
    ) {
      carry = candidate;
    } else {
      merged.push(candidate);
      carry = "";
    }
  }

  if (carry) {
    if (merged.length > 0) {
      const lastIdx = merged.length - 1;
      merged[lastIdx] = `${merged[lastIdx]} ${carry}`;
    } else {
      merged.push(carry);
    }
  }

  // Enforce concise length cap so sentence 0 synthesizes in <500ms
  const finalChunks: string[] = [];
  for (const item of merged) {
    const maxLen =
      finalChunks.length === 0
        ? FIRST_CHUNK_MAX_CHARS
        : STANDARD_CHUNK_MAX_CHARS;
    finalChunks.push(...splitLongSentence(item, maxLen));
  }

  return finalChunks;
}
