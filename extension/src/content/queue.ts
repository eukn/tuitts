import {
  DEFAULT_SETTINGS,
  type AbortSynthesisMessage,
  type PlaybackSpeed,
  type SynthesizeMessage,
  type SynthesizeResponse,
  type WordTiming,
} from "../types/messages";
import {
  WebAudioPlayer,
  type PlaybackState,
  type VisualizerLevels,
} from "./audio";
import { DomHighlighter, type TimedWordRange } from "./highlighter";
import { splitTextIntoQueueChunks } from "./splitter";

const PREFETCH_AHEAD_COUNT = 2;
const MAX_AUDIO_BUFFER_CACHE = 64;
const WORD_GAP_HOLD_SEC = 0.06;

interface CachedSentenceEntry {
  buffer: AudioBuffer;
  words: WordTiming[];
}

class SynthesisCancelledError extends Error {
  constructor() {
    super("Synthesis cancelled");
    this.name = "SynthesisCancelledError";
  }
}

export interface QueueSnapshot {
  index: number;
  total: number;
  canPrev: boolean;
  canNext: boolean;
}

export class SentencePlaybackQueue {
  private readonly audio: WebAudioPlayer;
  private readonly highlighter = new DomHighlighter();
  private readonly audioCache = new Map<string, CachedSentenceEntry>();
  private readonly inFlight = new Map<
    string,
    { sessionId: number; promise: Promise<CachedSentenceEntry> }
  >();

  private rawText = "";
  private sentences: string[] = [];
  private currentIndex = 0;
  private voice: string = DEFAULT_SETTINGS.voice;
  private speed: PlaybackSpeed = DEFAULT_SETTINGS.speed;

  private activeTimedWords: TimedWordRange[] = [];
  private wordCursorHint = 0;
  private clearedNativeSelectionForSession = false;

  private sessionId = 0;
  private navId = 0;
  private loadingCurrent = false;

  private readonly onStateChange: (state: PlaybackState) => void;
  private readonly onLoadingChange: (loading: boolean) => void;
  private readonly onVisualizerUpdate: (levels: VisualizerLevels) => void;
  private readonly onQueueUpdate: (snapshot: QueueSnapshot) => void;
  private readonly onError: (message: string) => void;

  constructor(options: {
    onStateChange: (state: PlaybackState) => void;
    onLoadingChange: (loading: boolean) => void;
    onVisualizerUpdate: (levels: VisualizerLevels) => void;
    onQueueUpdate: (snapshot: QueueSnapshot) => void;
    onError: (message: string) => void;
  }) {
    this.onStateChange = options.onStateChange;
    this.onLoadingChange = options.onLoadingChange;
    this.onVisualizerUpdate = options.onVisualizerUpdate;
    this.onQueueUpdate = options.onQueueUpdate;
    this.onError = options.onError;

    this.audio = new WebAudioPlayer({
      onStateChange: (state) => this.onStateChange(state),
      onVisualizerUpdate: (levels) => this.onVisualizerUpdate(levels),
      onPlaybackTick: (elapsed) => this.syncWordHighlightAtTime(elapsed),
    });
  }

  public getRawText(): string {
    return this.rawText;
  }

  public hasContent(): boolean {
    return this.sentences.length > 0;
  }

  public getPlaybackState(): PlaybackState {
    return this.audio.getState();
  }

  public isLoadingCurrentSentence(): boolean {
    return this.loadingCurrent;
  }

  public getSnapshot(): QueueSnapshot {
    const total = this.sentences.length;
    return {
      index: this.currentIndex,
      total,
      canPrev: total > 1 && this.currentIndex > 0,
      canNext: total > 1 && this.currentIndex < total - 1,
    };
  }

  /**
   * Loads new text and its captured DOM selection Range(s) into the queue,
   * immediately clearing any previous highlights and cancelling old prefetches.
   */
  public setSelectionText(
    text: string,
    selectionRanges?: readonly Range[]
  ): void {
    const cleaned = text.trim();
    this.cancelSessionOnly(true);
    this.rawText = cleaned;
    this.sentences = splitTextIntoQueueChunks(cleaned);
    this.currentIndex = 0;
    this.clearedNativeSelectionForSession = false;

    const ranges =
      selectionRanges && selectionRanges.length > 0
        ? selectionRanges
        : DomHighlighter.cloneLiveSelectionRanges();
    this.highlighter.prepareSelectionMap(ranges, this.sentences);

    this.emitQueueSnapshot();
  }

  /**
   * Updates voice and/or speed. Immediately cancels in-flight prefetches for the
   * old session; if currently active, seamlessly re-synthesizes from currentIndex
   * while preserving the mapped DOM highlight ranges.
   */
  public updateVoiceAndSpeed(
    voice: string,
    speed: PlaybackSpeed,
    resumeIfPlaying: boolean
  ): void {
    if (voice === this.voice && speed === this.speed) {
      return;
    }

    const wasActive =
      resumeIfPlaying &&
      (this.audio.getState() === "playing" || this.loadingCurrent);

    this.voice = voice;
    this.speed = speed;
    this.cancelSessionOnly(!wasActive);

    if (wasActive && this.sentences.length > 0) {
      void this.playSentenceAt(this.currentIndex);
    }
  }

  /**
   * Stops playback, clears all CSS Custom Highlights, and aborts in-flight requests.
   */
  public stopAndCancelSession(): void {
    this.cancelSessionOnly(true);
    this.currentIndex = 0;
    this.emitQueueSnapshot();
  }

  public async togglePlayPause(): Promise<void> {
    if (this.loadingCurrent) {
      this.navId++;
      this.setLoadingCurrent(false);
      this.audio.stop();
      this.clearActiveHighlights();
      return;
    }

    const state = this.audio.getState();
    if (state === "playing") {
      this.navId++;
      this.audio.pause();
      return;
    }

    if (state === "paused") {
      await this.audio.resume();
      void this.prefetchLookahead(this.currentIndex, this.sessionId);
      return;
    }

    if (this.sentences.length === 0) {
      return;
    }

    await this.playSentenceAt(this.currentIndex);
  }

  public async playFromStart(): Promise<void> {
    if (this.sentences.length === 0) {
      return;
    }
    this.currentIndex = 0;
    this.emitQueueSnapshot();
    await this.playSentenceAt(0);
  }

  public async skipPrevious(): Promise<void> {
    if (this.currentIndex <= 0 || this.sentences.length === 0) {
      return;
    }
    await this.playSentenceAt(this.currentIndex - 1);
  }

  public async skipNext(): Promise<void> {
    if (
      this.sentences.length === 0 ||
      this.currentIndex >= this.sentences.length - 1
    ) {
      return;
    }
    await this.playSentenceAt(this.currentIndex + 1);
  }

  private cancelSessionOnly(clearHighlights: boolean): void {
    const previousSessionId = this.sessionId;
    this.sessionId++;
    this.navId++;
    this.setLoadingCurrent(false);
    this.audio.stop();
    this.activeTimedWords = [];
    this.wordCursorHint = 0;
    if (clearHighlights) {
      this.highlighter.clear();
    } else {
      this.highlighter.setActiveWord(null);
    }
    this.abortBackgroundSession(previousSessionId);
  }

  private clearActiveHighlights(): void {
    this.activeTimedWords = [];
    this.wordCursorHint = 0;
    this.highlighter.clear();
  }

  private activateSentenceHighlights(
    sentenceIndex: number,
    words: readonly WordTiming[]
  ): void {
    if (!this.clearedNativeSelectionForSession) {
      this.clearedNativeSelectionForSession = true;
      try {
        window.getSelection()?.removeAllRanges();
      } catch {
        // Ignore if selection cannot be modified
      }
    }

    const sentRange = this.highlighter.getSentenceRange(sentenceIndex);
    this.highlighter.setActiveSentence(sentRange);
    this.activeTimedWords = this.highlighter.alignTimedWords(
      sentenceIndex,
      words
    );
    this.wordCursorHint = 0;
    this.syncWordHighlightAtTime(0);
  }

  private syncWordHighlightAtTime(elapsed: number): void {
    const list = this.activeTimedWords;
    if (list.length === 0) {
      this.highlighter.setActiveWord(null);
      return;
    }

    // Fast path around wordCursorHint for O(1) 60fps lookup
    const hint = this.wordCursorHint;
    if (hint >= 0 && hint < list.length) {
      const candidate = list[hint]!;
      const nextStart = list[hint + 1]?.start ?? Infinity;
      const holdEnd = Math.min(nextStart, candidate.end + WORD_GAP_HOLD_SEC);
      if (candidate.start <= elapsed && elapsed < holdEnd) {
        this.highlighter.setActiveWord(candidate.range);
        return;
      }
      if (hint + 1 < list.length) {
        const nextCandidate = list[hint + 1]!;
        const afterNextStart = list[hint + 2]?.start ?? Infinity;
        const nextHoldEnd = Math.min(
          afterNextStart,
          nextCandidate.end + WORD_GAP_HOLD_SEC
        );
        if (nextCandidate.start <= elapsed && elapsed < nextHoldEnd) {
          this.wordCursorHint = hint + 1;
          this.highlighter.setActiveWord(nextCandidate.range);
          return;
        }
      }
    }

    // Binary search fallback (e.g., after pause/resume or rapid transition)
    let lo = 0;
    let hi = list.length - 1;
    let foundIdx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const item = list[mid]!;
      const nextStart = list[mid + 1]?.start ?? Infinity;
      const holdEnd = Math.min(nextStart, item.end + WORD_GAP_HOLD_SEC);

      if (elapsed < item.start) {
        hi = mid - 1;
      } else if (elapsed >= holdEnd) {
        lo = mid + 1;
      } else {
        foundIdx = mid;
        break;
      }
    }

    if (foundIdx !== -1) {
      this.wordCursorHint = foundIdx;
      this.highlighter.setActiveWord(list[foundIdx]!.range);
    } else {
      this.highlighter.setActiveWord(null);
    }
  }

  private abortBackgroundSession(targetSessionId: number): void {
    if (targetSessionId <= 0) {
      return;
    }
    const msg: AbortSynthesisMessage = {
      type: "ABORT_SYNTHESIS",
      sessionId: targetSessionId,
    };
    chrome.runtime.sendMessage(msg).catch(() => {
      // Ignore if service worker is inactive
    });
  }

  private makeCacheKey(
    sentence: string,
    voice: string,
    speed: PlaybackSpeed
  ): string {
    return `${voice}\u0000${speed}\u0000${sentence}`;
  }

  private getCachedEntry(key: string): CachedSentenceEntry | undefined {
    const hit = this.audioCache.get(key);
    if (hit !== undefined) {
      this.audioCache.delete(key);
      this.audioCache.set(key, hit);
    }
    return hit;
  }

  private setCachedEntry(key: string, entry: CachedSentenceEntry): void {
    if (this.audioCache.has(key)) {
      this.audioCache.delete(key);
    }
    this.audioCache.set(key, entry);
    while (this.audioCache.size > MAX_AUDIO_BUFFER_CACHE) {
      const oldestKey = this.audioCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.audioCache.delete(oldestKey);
    }
  }

  private async playSentenceAt(index: number): Promise<void> {
    const sentence = this.sentences[index];
    if (!sentence) {
      return;
    }

    if (this.sessionId === 0) {
      this.sessionId = 1;
    }

    this.currentIndex = index;
    this.emitQueueSnapshot();

    const activeSession = this.sessionId;
    const activeNav = ++this.navId;
    const activeVoice = this.voice;
    const activeSpeed = this.speed;
    const cacheKey = this.makeCacheKey(sentence, activeVoice, activeSpeed);

    const cached = this.getCachedEntry(cacheKey);
    if (cached) {
      this.setLoadingCurrent(false);
      this.activateSentenceHighlights(index, cached.words);
      await this.audio.playBuffer(cached.buffer, () =>
        this.handleSentenceEnded(index, activeSession)
      );
      if (activeSession === this.sessionId && activeNav === this.navId) {
        void this.prefetchLookahead(index, activeSession);
      }
      return;
    }

    this.audio.stop();
    this.activeTimedWords = [];
    this.highlighter.setActiveWord(null);
    this.highlighter.setActiveSentence(this.highlighter.getSentenceRange(index));
    this.setLoadingCurrent(true);

    try {
      const entry = await this.fetchAndDecodeSentence(
        sentence,
        activeVoice,
        activeSpeed,
        activeSession
      );

      if (activeSession !== this.sessionId || activeNav !== this.navId) {
        return;
      }

      this.setLoadingCurrent(false);
      this.activateSentenceHighlights(index, entry.words);
      await this.audio.playBuffer(entry.buffer, () =>
        this.handleSentenceEnded(index, activeSession)
      );

      if (activeSession === this.sessionId && activeNav === this.navId) {
        void this.prefetchLookahead(index, activeSession);
      }
    } catch (err: unknown) {
      if (activeSession !== this.sessionId || activeNav !== this.navId) {
        return;
      }
      this.setLoadingCurrent(false);
      this.clearActiveHighlights();
      if (err instanceof SynthesisCancelledError) {
        return;
      }
      const message =
        err instanceof Error
          ? err.message
          : "Local TTS server offline (127.0.0.1:8880)";
      this.onError(message);
    }
  }

  /**
   * Invoked synchronously inside AudioBufferSourceNode.onended.
   * Advances both audio playback and sentence/word highlights gaplessly.
   */
  private handleSentenceEnded(
    finishedIndex: number,
    expectedSession: number
  ): boolean {
    if (expectedSession !== this.sessionId) {
      return false;
    }

    const nextIndex = finishedIndex + 1;
    if (nextIndex >= this.sentences.length) {
      this.currentIndex = 0;
      this.clearActiveHighlights();
      this.emitQueueSnapshot();
      return false;
    }

    const nextSentence = this.sentences[nextIndex];
    if (!nextSentence) {
      this.clearActiveHighlights();
      return false;
    }

    const key = this.makeCacheKey(nextSentence, this.voice, this.speed);
    const prefetched = this.getCachedEntry(key);

    if (prefetched && this.audio.isContextRunning()) {
      this.currentIndex = nextIndex;
      this.navId++;
      this.emitQueueSnapshot();
      this.activateSentenceHighlights(nextIndex, prefetched.words);
      this.audio.playBufferImmediate(prefetched.buffer, () =>
        this.handleSentenceEnded(nextIndex, expectedSession)
      );
      void this.prefetchLookahead(nextIndex, expectedSession);
      return true;
    }

    void this.playSentenceAt(nextIndex);
    return false;
  }

  private async prefetchLookahead(
    fromIndex: number,
    expectedSession: number
  ): Promise<void> {
    const voice = this.voice;
    const speed = this.speed;

    for (let offset = 1; offset <= PREFETCH_AHEAD_COUNT; offset++) {
      if (expectedSession !== this.sessionId) {
        return;
      }

      const targetIdx = fromIndex + offset;
      const sentence = this.sentences[targetIdx];
      if (!sentence) {
        return;
      }

      const cacheKey = this.makeCacheKey(sentence, voice, speed);
      if (this.audioCache.has(cacheKey)) {
        continue;
      }

      try {
        await this.fetchAndDecodeSentence(
          sentence,
          voice,
          speed,
          expectedSession
        );
      } catch {
        if (expectedSession !== this.sessionId) {
          return;
        }
      }
    }
  }

  private fetchAndDecodeSentence(
    sentence: string,
    voice: string,
    speed: PlaybackSpeed,
    expectedSession: number
  ): Promise<CachedSentenceEntry> {
    if (expectedSession !== this.sessionId) {
      return Promise.reject(new SynthesisCancelledError());
    }

    const cacheKey = this.makeCacheKey(sentence, voice, speed);
    const cached = this.getCachedEntry(cacheKey);
    if (cached) {
      return Promise.resolve(cached);
    }

    const existing = this.inFlight.get(cacheKey);
    if (existing && existing.sessionId === expectedSession) {
      return existing.promise;
    }

    const promise = (async (): Promise<CachedSentenceEntry> => {
      if (expectedSession !== this.sessionId) {
        throw new SynthesisCancelledError();
      }

      const req: SynthesizeMessage = {
        type: "SYNTHESIZE",
        text: sentence,
        voice,
        speed,
        sessionId: expectedSession,
      };

      let response: SynthesizeResponse | undefined;
      try {
        response = (await chrome.runtime.sendMessage(req)) as
          | SynthesizeResponse
          | undefined;
      } catch {
        throw new Error("Unable to connect to TuiTTS background worker");
      }

      if (expectedSession !== this.sessionId) {
        throw new SynthesisCancelledError();
      }

      if (!response || !response.ok) {
        if (response?.aborted) {
          throw new SynthesisCancelledError();
        }
        throw new Error(
          response?.error ?? "Local TTS server offline (127.0.0.1:8880)"
        );
      }

      const buffer = await this.audio.decodeBase64Wav(response.audioBase64);
      const entry: CachedSentenceEntry = {
        buffer,
        words: response.words,
      };
      this.setCachedEntry(cacheKey, entry);

      if (expectedSession !== this.sessionId) {
        throw new SynthesisCancelledError();
      }

      return entry;
    })();

    this.inFlight.set(cacheKey, { sessionId: expectedSession, promise });

    void promise
      .catch(() => {
        // Handled by foreground caller if applicable
      })
      .finally(() => {
        const current = this.inFlight.get(cacheKey);
        if (current && current.promise === promise) {
          this.inFlight.delete(cacheKey);
        }
      });

    return promise;
  }

  private setLoadingCurrent(loading: boolean): void {
    if (this.loadingCurrent !== loading) {
      this.loadingCurrent = loading;
      this.onLoadingChange(loading);
    }
  }

  private emitQueueSnapshot(): void {
    this.onQueueUpdate(this.getSnapshot());
  }
}
