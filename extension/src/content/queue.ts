import {
  DEFAULT_SETTINGS,
  type AbortSynthesisMessage,
  type PlaybackSpeed,
  type SynthesizeMessage,
  type SynthesizeResponse,
} from "../types/messages";
import {
  WebAudioPlayer,
  type PlaybackState,
  type VisualizerLevels,
} from "./audio";
import { splitTextIntoQueueChunks } from "./splitter";

const PREFETCH_AHEAD_COUNT = 2;
const MAX_AUDIO_BUFFER_CACHE = 64;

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
  private readonly audioCache = new Map<string, AudioBuffer>();
  private readonly inFlight = new Map<
    string,
    { sessionId: number; promise: Promise<AudioBuffer> }
  >();

  private rawText = "";
  private sentences: string[] = [];
  private currentIndex = 0;
  private voice: string = DEFAULT_SETTINGS.voice;
  private speed: PlaybackSpeed = DEFAULT_SETTINGS.speed;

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
   * Loads new text into the sentence queue, cancelling any active session
   * and resetting the cursor to sentence 0.
   */
  public setSelectionText(text: string): void {
    const cleaned = text.trim();
    this.cancelSessionOnly();
    this.rawText = cleaned;
    this.sentences = splitTextIntoQueueChunks(cleaned);
    this.currentIndex = 0;
    this.emitQueueSnapshot();
  }

  /**
   * Updates voice and/or speed. Immediately cancels in-flight prefetches for the
   * old session; if currently active, seamlessly re-synthesizes from currentIndex.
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
    this.cancelSessionOnly();

    if (wasActive && this.sentences.length > 0) {
      void this.playSentenceAt(this.currentIndex);
    }
  }

  /**
   * Cancels all playback and aborts any in-flight foreground/prefetch requests.
   */
  public stopAndCancelSession(): void {
    this.cancelSessionOnly();
    this.currentIndex = 0;
    this.emitQueueSnapshot();
  }

  public async togglePlayPause(): Promise<void> {
    if (this.loadingCurrent) {
      this.navId++;
      this.setLoadingCurrent(false);
      this.audio.stop();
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

  private cancelSessionOnly(): void {
    const previousSessionId = this.sessionId;
    this.sessionId++;
    this.navId++;
    this.setLoadingCurrent(false);
    this.audio.stop();
    this.abortBackgroundSession(previousSessionId);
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

  private getCachedBuffer(key: string): AudioBuffer | undefined {
    const hit = this.audioCache.get(key);
    if (hit !== undefined) {
      // Refresh LRU position
      this.audioCache.delete(key);
      this.audioCache.set(key, hit);
    }
    return hit;
  }

  private setCachedBuffer(key: string, buffer: AudioBuffer): void {
    if (this.audioCache.has(key)) {
      this.audioCache.delete(key);
    }
    this.audioCache.set(key, buffer);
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

    const cached = this.getCachedBuffer(cacheKey);
    if (cached) {
      this.setLoadingCurrent(false);
      await this.audio.playBuffer(cached, () =>
        this.handleSentenceEnded(index, activeSession)
      );
      if (activeSession === this.sessionId && activeNav === this.navId) {
        void this.prefetchLookahead(index, activeSession);
      }
      return;
    }

    this.audio.stop();
    this.setLoadingCurrent(true);

    try {
      const decoded = await this.fetchAndDecodeSentence(
        sentence,
        activeVoice,
        activeSpeed,
        activeSession
      );

      if (activeSession !== this.sessionId || activeNav !== this.navId) {
        return;
      }

      this.setLoadingCurrent(false);
      await this.audio.playBuffer(decoded, () =>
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
   * Returns true if the next sentence was already prefetched in memory and
   * started gaplessly without dropping out of the "playing" state.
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
      this.emitQueueSnapshot();
      return false;
    }

    const nextSentence = this.sentences[nextIndex];
    if (!nextSentence) {
      return false;
    }

    const key = this.makeCacheKey(nextSentence, this.voice, this.speed);
    const prefetchedBuffer = this.getCachedBuffer(key);

    if (prefetchedBuffer && this.audio.isContextRunning()) {
      this.currentIndex = nextIndex;
      this.navId++;
      this.emitQueueSnapshot();
      this.audio.playBufferImmediate(prefetchedBuffer, () =>
        this.handleSentenceEnded(nextIndex, expectedSession)
      );
      void this.prefetchLookahead(nextIndex, expectedSession);
      return true;
    }

    void this.playSentenceAt(nextIndex);
    return false;
  }

  /**
   * Sequentially prefetches N+1 then N+2 in the background so N+1 is always
   * prioritized first without contending with foreground synthesis.
   */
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
        // Background prefetch errors/cancellations remain silent unless sentence becomes current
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
  ): Promise<AudioBuffer> {
    if (expectedSession !== this.sessionId) {
      return Promise.reject(new SynthesisCancelledError());
    }

    const cacheKey = this.makeCacheKey(sentence, voice, speed);
    const cached = this.getCachedBuffer(cacheKey);
    if (cached) {
      return Promise.resolve(cached);
    }

    const existing = this.inFlight.get(cacheKey);
    if (existing && existing.sessionId === expectedSession) {
      return existing.promise;
    }

    const promise = (async (): Promise<AudioBuffer> => {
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
      this.setCachedBuffer(cacheKey, buffer);

      if (expectedSession !== this.sessionId) {
        throw new SynthesisCancelledError();
      }

      return buffer;
    })();

    this.inFlight.set(cacheKey, { sessionId: expectedSession, promise });

    void promise
      .catch(() => {
        // Handled by caller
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
