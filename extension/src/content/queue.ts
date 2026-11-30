import {
  DEFAULT_SETTINGS,
  type AbortSynthesisMessage,
  type CodeBlockMode,
  type PlaybackSpeed,
  type SynthesizeMessage,
  type SynthesizeResponse,
  type WordTiming,
} from "../types/messages";
import { ext } from "../utils/ext";
import {
  WebAudioPlayer,
  type PlaybackState,
  type VisualizerLevels,
} from "./audio";
import {
  DomHighlighter,
  alignSentenceWordsSelfHealing,
  buildQueueItemsFromDom,
  type QueueItem,
  type TimedWordSlot,
} from "./highlighter";

const PREFETCH_AHEAD_COUNT = 2;
const MAX_AUDIO_BUFFER_CACHE = 64;
const WORD_GAP_HOLD_SEC = 0.06;
const BASE_INTER_SENTENCE_PAUSE_MS = 220;
const RESTING_LEVELS: VisualizerLevels = [0.18, 0.18, 0.18, 0.18, 0.18];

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
  private sourceRanges: Range[] = [];
  private isWholePageSource = false;
  private items: QueueItem[] = [];
  private currentIndex = 0;

  private voice: string = DEFAULT_SETTINGS.voice;
  private speed: PlaybackSpeed = DEFAULT_SETTINGS.speed;
  private codeBlockMode: CodeBlockMode = DEFAULT_SETTINGS.codeBlockMode;
  private serverUrl: string = DEFAULT_SETTINGS.serverUrl;

  private activeIsSynthetic = false;
  private activeTimedSlots: TimedWordSlot[] = [];
  private wordCursorHint = 0;
  private clearedNativeSelectionForSession = false;

  private effectiveState: PlaybackState = "idle";
  private interSentenceTimer: number | null = null;
  private interSentenceAbort: AbortController | null = null;
  private isInInterSentenceGap = false;
  private pausedBetweenSentences = false;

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
      onStateChange: (rawState) => this.handleUnderlyingAudioState(rawState),
      onVisualizerUpdate: (levels) => this.onVisualizerUpdate(levels),
      onPlaybackTick: (elapsed) => this.syncWordHighlightAtTime(elapsed),
    });
  }

  private handleUnderlyingAudioState(rawState: PlaybackState): void {
    if (rawState === "idle" && this.isInInterSentenceGap) {
      return;
    }
    if (rawState === "idle" && this.pausedBetweenSentences) {
      return;
    }
    this.setEffectiveState(rawState);
  }

  private setEffectiveState(next: PlaybackState): void {
    if (this.effectiveState !== next) {
      this.effectiveState = next;
      this.onStateChange(next);
    }
  }

  private cancelInterSentencePause(): void {
    if (this.interSentenceTimer !== null) {
      window.clearTimeout(this.interSentenceTimer);
      this.interSentenceTimer = null;
    }
    if (this.interSentenceAbort !== null) {
      this.interSentenceAbort.abort();
      this.interSentenceAbort = null;
    }
    this.isInInterSentenceGap = false;
  }

  public getRawText(): string {
    return this.rawText;
  }

  public hasContent(): boolean {
    return this.items.length > 0;
  }

  public getPlaybackState(): PlaybackState {
    return this.effectiveState;
  }

  public isLoadingCurrentSentence(): boolean {
    return this.loadingCurrent;
  }

  public getSnapshot(): QueueSnapshot {
    const total = this.items.length;
    return {
      index: this.currentIndex,
      total,
      canPrev: total > 1 && this.currentIndex > 0,
      canNext: total > 1 && this.currentIndex < total - 1,
    };
  }

  /**
   * Loads new selection or page ranges into the queue, applying `codeBlockMode`
   * and immediately clearing any previous highlights, timers, and prefetches.
   */
  public setSelectionSource(options: {
    text: string;
    selectionRanges?: readonly Range[];
    isWholePage?: boolean;
  }): void {
    const cleaned = options.text.trim();
    this.cancelSessionOnly(true);
    this.rawText = cleaned;
    this.isWholePageSource = Boolean(options.isWholePage);
    this.sourceRanges =
      options.selectionRanges && options.selectionRanges.length > 0
        ? [...options.selectionRanges]
        : DomHighlighter.cloneLiveSelectionRanges();

    this.items = buildQueueItemsFromDom({
      fallbackText: cleaned,
      selectionRanges: this.sourceRanges,
      codeBlockMode: this.codeBlockMode,
      isWholePage: this.isWholePageSource,
    });
    this.currentIndex = 0;
    this.clearedNativeSelectionForSession = false;
    this.emitQueueSnapshot();
  }

  /**
   * Updates voice, speed, codeBlockMode, or serverUrl cleanly.
   */
  public updateSettings(
    next: {
      voice?: string;
      speed?: PlaybackSpeed;
      codeBlockMode?: CodeBlockMode;
      serverUrl?: string;
    },
    resumeIfPlaying: boolean
  ): void {
    const nextVoice = next.voice ?? this.voice;
    const nextSpeed = next.speed ?? this.speed;
    const nextCodeMode = next.codeBlockMode ?? this.codeBlockMode;
    const nextServerUrl = next.serverUrl ?? this.serverUrl;

    const audioParamsChanged =
      nextVoice !== this.voice ||
      nextSpeed !== this.speed ||
      nextServerUrl !== this.serverUrl;
    const codeModeChanged = nextCodeMode !== this.codeBlockMode;

    if (!audioParamsChanged && !codeModeChanged) {
      return;
    }

    const wasActive =
      resumeIfPlaying &&
      (this.effectiveState === "playing" || this.loadingCurrent);

    if (nextServerUrl !== this.serverUrl) {
      this.audioCache.clear();
    }

    this.voice = nextVoice;
    this.speed = nextSpeed;
    this.codeBlockMode = nextCodeMode;
    this.serverUrl = nextServerUrl;

    this.cancelSessionOnly(!wasActive);

    if (codeModeChanged && (this.rawText || this.sourceRanges.length > 0)) {
      this.items = buildQueueItemsFromDom({
        fallbackText: this.rawText,
        selectionRanges: this.sourceRanges,
        codeBlockMode: this.codeBlockMode,
        isWholePage: this.isWholePageSource,
      });
      this.currentIndex = Math.min(
        this.currentIndex,
        Math.max(0, this.items.length - 1)
      );
      this.emitQueueSnapshot();
    }

    if (wasActive && this.items.length > 0) {
      void this.playSentenceAt(this.currentIndex);
    }
  }

  public stopAndCancelSession(): void {
    this.cancelSessionOnly(true);
    this.currentIndex = 0;
    this.emitQueueSnapshot();
  }

  public async togglePlayPause(): Promise<void> {
    if (this.loadingCurrent) {
      this.cancelInterSentencePause();
      this.pausedBetweenSentences = false;
      this.navId++;
      this.setLoadingCurrent(false);
      this.audio.stop();
      this.setEffectiveState("idle");
      this.clearActiveHighlights();
      return;
    }

    if (this.effectiveState === "playing") {
      this.navId++;
      if (this.isInInterSentenceGap) {
        // User clicked Pause during the inter-sentence pause: cancel timer instantly
        this.cancelInterSentencePause();
        this.pausedBetweenSentences = true;
        this.stagePreviewHighlight(this.currentIndex);
        this.onVisualizerUpdate([...RESTING_LEVELS] as VisualizerLevels);
        this.setEffectiveState("paused");
        return;
      }
      this.audio.pause();
      return;
    }

    if (this.effectiveState === "paused") {
      if (this.pausedBetweenSentences) {
        this.pausedBetweenSentences = false;
        await this.playSentenceAt(this.currentIndex);
        return;
      }
      await this.audio.resume();
      void this.prefetchLookahead(this.currentIndex, this.sessionId);
      return;
    }

    if (this.items.length === 0) {
      return;
    }

    await this.playSentenceAt(this.currentIndex);
  }

  public async playFromStart(): Promise<void> {
    this.cancelInterSentencePause();
    this.pausedBetweenSentences = false;
    if (this.items.length === 0) {
      return;
    }
    this.currentIndex = 0;
    this.emitQueueSnapshot();
    await this.playSentenceAt(0);
  }

  public async skipPrevious(): Promise<void> {
    this.cancelInterSentencePause();
    this.pausedBetweenSentences = false;
    if (this.currentIndex <= 0 || this.items.length === 0) {
      return;
    }
    await this.playSentenceAt(this.currentIndex - 1);
  }

  public async skipNext(): Promise<void> {
    this.cancelInterSentencePause();
    this.pausedBetweenSentences = false;
    if (
      this.items.length === 0 ||
      this.currentIndex >= this.items.length - 1
    ) {
      return;
    }
    await this.playSentenceAt(this.currentIndex + 1);
  }

  private cancelSessionOnly(clearHighlights: boolean): void {
    this.cancelInterSentencePause();
    this.pausedBetweenSentences = false;
    const previousSessionId = this.sessionId;
    this.sessionId++;
    this.navId++;
    this.setLoadingCurrent(false);
    this.audio.stop();
    this.setEffectiveState("idle");
    this.activeIsSynthetic = false;
    this.activeTimedSlots = [];
    this.wordCursorHint = 0;
    if (clearHighlights) {
      this.highlighter.clear();
    } else {
      this.highlighter.setActiveWord(null);
      this.highlighter.setActiveCodeBlock(null);
    }
    this.abortBackgroundSession(previousSessionId);
  }

  private clearActiveHighlights(): void {
    this.activeIsSynthetic = false;
    this.activeTimedSlots = [];
    this.wordCursorHint = 0;
    this.highlighter.clear();
  }

  private stagePreviewHighlight(index: number): void {
    const item = this.items[index];
    if (!item) {
      return;
    }
    this.activeTimedSlots = [];
    this.highlighter.setActiveWord(null);
    if (item.isSynthetic) {
      this.activeIsSynthetic = true;
      this.highlighter.setActiveSentence(null);
      this.highlighter.setActiveCodeBlock(item.element ?? null);
    } else {
      this.activeIsSynthetic = false;
      this.highlighter.setActiveCodeBlock(null);
      this.highlighter.setActiveSentence(item.sentenceRange ?? null);
    }
  }

  private activateItemHighlights(
    index: number,
    words: readonly WordTiming[]
  ): void {
    if (!this.clearedNativeSelectionForSession && !this.isWholePageSource) {
      this.clearedNativeSelectionForSession = true;
      try {
        window.getSelection()?.removeAllRanges();
      } catch {
        // Ignore if selection cannot be modified
      }
    }

    const item = this.items[index];
    if (!item) {
      return;
    }

    if (item.isSynthetic) {
      this.activeIsSynthetic = true;
      this.activeTimedSlots = [];
      this.wordCursorHint = 0;
      this.highlighter.setActiveSentence(null);
      this.highlighter.setActiveWord(null);
      this.highlighter.setActiveCodeBlock(item.element ?? null);
      return;
    }

    this.activeIsSynthetic = false;
    this.highlighter.setActiveCodeBlock(null);
    this.highlighter.setActiveSentence(item.sentenceRange ?? null);
    this.activeTimedSlots = alignSentenceWordsSelfHealing(
      item.domWords ?? [],
      words
    );
    this.wordCursorHint = 0;
    this.syncWordHighlightAtTime(0);
  }

  private syncWordHighlightAtTime(elapsed: number): void {
    if (this.activeIsSynthetic) {
      return;
    }

    const list = this.activeTimedSlots;
    if (list.length === 0) {
      this.highlighter.setActiveWord(null);
      return;
    }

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

    let lo = 0;
    let hi = list.length - 1;
    let foundIdx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const slot = list[mid]!;
      const nextStart = list[mid + 1]?.start ?? Infinity;
      const holdEnd = Math.min(nextStart, slot.end + WORD_GAP_HOLD_SEC);

      if (elapsed < slot.start) {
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
    Promise.resolve(ext.runtime.sendMessage(msg)).catch(() => {
      // Ignore if background worker is inactive
    });
  }

  private makeCacheKey(
    sentence: string,
    voice: string,
    speed: PlaybackSpeed
  ): string {
    return `${this.serverUrl}\u0000${voice}\u0000${speed}\u0000${sentence}`;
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
    this.cancelInterSentencePause();
    this.pausedBetweenSentences = false;

    const item = this.items[index];
    if (!item) {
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
    const cacheKey = this.makeCacheKey(item.text, activeVoice, activeSpeed);

    const cached = this.getCachedEntry(cacheKey);
    if (cached) {
      this.setLoadingCurrent(false);
      this.activateItemHighlights(index, cached.words);
      await this.audio.playBuffer(cached.buffer, () =>
        this.handleSentenceEnded(index, activeSession)
      );
      if (activeSession === this.sessionId && activeNav === this.navId) {
        void this.prefetchLookahead(index, activeSession);
      }
      return;
    }

    this.audio.stop();
    this.stagePreviewHighlight(index);
    this.setLoadingCurrent(true);

    try {
      const entry = await this.fetchAndDecodeSentence(
        item.text,
        activeVoice,
        activeSpeed,
        activeSession
      );

      if (activeSession !== this.sessionId || activeNav !== this.navId) {
        return;
      }

      this.setLoadingCurrent(false);
      this.activateItemHighlights(index, entry.words);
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
      this.setEffectiveState("idle");
      this.clearActiveHighlights();
      if (err instanceof SynthesisCancelledError) {
        return;
      }
      const message =
        err instanceof Error ? err.message : "TTS server unreachable";
      this.onError(message);
    }
  }

  /**
   * Invoked when a queued sentence finishes playing naturally.
   * Applies a cancellable, speed-scaled inter-sentence pause before advancing
   * (never added before sentence 0 or after the final sentence).
   */
  private handleSentenceEnded(
    finishedIndex: number,
    expectedSession: number
  ): boolean {
    if (expectedSession !== this.sessionId) {
      return false;
    }

    const nextIndex = finishedIndex + 1;
    // No trailing pause after the final sentence
    if (nextIndex >= this.items.length) {
      this.cancelInterSentencePause();
      this.pausedBetweenSentences = false;
      this.currentIndex = 0;
      this.clearActiveHighlights();
      this.emitQueueSnapshot();
      return false;
    }

    const nextItem = this.items[nextIndex];
    if (!nextItem) {
      this.clearActiveHighlights();
      return false;
    }

    this.cancelInterSentencePause();
    this.currentIndex = nextIndex;
    this.emitQueueSnapshot();

    // Clear the completed sentence's active word highlight during the breath
    this.highlighter.setActiveWord(null);
    this.onVisualizerUpdate([...RESTING_LEVELS] as VisualizerLevels);

    // Start prefetching ahead immediately while the inter-sentence pause runs
    void this.prefetchLookahead(nextIndex, expectedSession);

    const currentSpeed = this.speed;
    const pauseMs = Math.round(
      BASE_INTER_SENTENCE_PAUSE_MS / Math.max(0.5, currentSpeed)
    );

    const abortCtrl = new AbortController();
    this.interSentenceAbort = abortCtrl;
    this.isInInterSentenceGap = true;
    this.setEffectiveState("playing");

    const scheduledNav = ++this.navId;

    this.interSentenceTimer = window.setTimeout(() => {
      if (
        abortCtrl.signal.aborted ||
        expectedSession !== this.sessionId ||
        scheduledNav !== this.navId
      ) {
        return;
      }

      this.cancelInterSentencePause();

      const key = this.makeCacheKey(nextItem.text, this.voice, this.speed);
      const prefetched = this.getCachedEntry(key);

      if (prefetched && this.audio.isContextRunning()) {
        this.activateItemHighlights(nextIndex, prefetched.words);
        this.audio.playBufferImmediate(prefetched.buffer, () =>
          this.handleSentenceEnded(nextIndex, expectedSession)
        );
        return;
      }

      void this.playSentenceAt(nextIndex);
    }, pauseMs);

    return true;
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
      const targetItem = this.items[targetIdx];
      if (!targetItem) {
        return;
      }

      const cacheKey = this.makeCacheKey(targetItem.text, voice, speed);
      if (this.audioCache.has(cacheKey)) {
        continue;
      }

      try {
        await this.fetchAndDecodeSentence(
          targetItem.text,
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
        response = (await ext.runtime.sendMessage(req)) as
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
        throw new Error(response?.error ?? "TTS server unreachable");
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
