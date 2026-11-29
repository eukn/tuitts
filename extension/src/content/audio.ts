export type PlaybackState = "idle" | "playing" | "paused";

export type VisualizerLevels = [number, number, number, number, number];

const IDLE_LEVELS: VisualizerLevels = [0.18, 0.18, 0.18, 0.18, 0.18];

// Speech-band bin ranges for fftSize=128 (64 frequency bins)
const SPEECH_BAND_RANGES: readonly [number, number][] = [
  [1, 3],
  [3, 6],
  [6, 10],
  [10, 16],
  [16, 25],
];

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const length = binary.length;
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export class WebAudioPlayer {
  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private sourceNode: AudioBufferSourceNode | null = null;
  private currentBuffer: AudioBuffer | null = null;
  private freqBins: Uint8Array<ArrayBuffer> | null = null;

  private state: PlaybackState = "idle";
  private startedAt = 0;
  private pausedOffset = 0;
  private rafId: number | null = null;

  private readonly onStateChange: (state: PlaybackState) => void;
  private readonly onVisualizerUpdate: (levels: VisualizerLevels) => void;

  constructor(options: {
    onStateChange: (state: PlaybackState) => void;
    onVisualizerUpdate: (levels: VisualizerLevels) => void;
  }) {
    this.onStateChange = options.onStateChange;
    this.onVisualizerUpdate = options.onVisualizerUpdate;
  }

  public getState(): PlaybackState {
    return this.state;
  }

  public hasCachedBuffer(): boolean {
    return this.currentBuffer !== null;
  }

  public invalidateBuffer(): void {
    this.currentBuffer = null;
    this.pausedOffset = 0;
  }

  private ensureContext(): { ctx: AudioContext; analyser: AnalyserNode } {
    if (!this.audioCtx || this.audioCtx.state === "closed") {
      this.audioCtx = new AudioContext();
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 128;
      this.analyser.smoothingTimeConstant = 0.72;
      this.analyser.connect(this.audioCtx.destination);
      this.freqBins = new Uint8Array(new ArrayBuffer(this.analyser.frequencyBinCount));
    }

    return {
      ctx: this.audioCtx,
      analyser: this.analyser!,
    };
  }

  public async playBase64Wav(base64Audio: string): Promise<void> {
    this.stopSourceOnly();
    const { ctx } = this.ensureContext();

    if (ctx.state === "suspended") {
      await ctx.resume();
    }

    const rawBuffer = base64ToArrayBuffer(base64Audio);
    const decoded = await ctx.decodeAudioData(rawBuffer.slice(0));
    this.currentBuffer = decoded;
    this.pausedOffset = 0;
    this.startPlaybackFromOffset(0);
  }

  public async replayCached(): Promise<boolean> {
    if (!this.currentBuffer) {
      return false;
    }

    const { ctx } = this.ensureContext();
    if (ctx.state === "suspended") {
      await ctx.resume();
    }

    this.stopSourceOnly();
    this.pausedOffset = 0;
    this.startPlaybackFromOffset(0);
    return true;
  }

  public pause(): void {
    if (this.state !== "playing" || !this.audioCtx || !this.currentBuffer) {
      return;
    }

    const elapsed = this.audioCtx.currentTime - this.startedAt;
    this.pausedOffset = Math.max(
      0,
      Math.min(elapsed, this.currentBuffer.duration)
    );
    this.stopSourceOnly();
    this.setState("paused");
    this.stopVisualizerLoop();
  }

  public async resume(): Promise<void> {
    if (this.state !== "paused" || !this.currentBuffer) {
      return;
    }

    const { ctx } = this.ensureContext();
    if (ctx.state === "suspended") {
      await ctx.resume();
    }

    if (this.pausedOffset >= this.currentBuffer.duration - 0.02) {
      this.pausedOffset = 0;
    }

    this.startPlaybackFromOffset(this.pausedOffset);
  }

  public stop(): void {
    this.stopSourceOnly();
    this.pausedOffset = 0;
    this.setState("idle");
    this.stopVisualizerLoop();
  }

  private startPlaybackFromOffset(offsetSeconds: number): void {
    if (!this.currentBuffer) {
      return;
    }

    const { ctx, analyser } = this.ensureContext();
    const source = ctx.createBufferSource();
    source.buffer = this.currentBuffer;
    source.connect(analyser);

    source.onended = () => {
      if (this.sourceNode === source) {
        this.sourceNode = null;
        this.pausedOffset = 0;
        this.setState("idle");
        this.stopVisualizerLoop();
      }
    };

    this.sourceNode = source;
    this.startedAt = ctx.currentTime - offsetSeconds;
    source.start(0, offsetSeconds);
    this.setState("playing");
    this.startVisualizerLoop();
  }

  private stopSourceOnly(): void {
    if (this.sourceNode) {
      const node = this.sourceNode;
      this.sourceNode = null;
      node.onended = null;
      try {
        node.stop();
      } catch {
        // Source may have already finished
      }
      try {
        node.disconnect();
      } catch {
        // Ignore disconnect error
      }
    }
  }

  private setState(next: PlaybackState): void {
    if (this.state !== next) {
      this.state = next;
      this.onStateChange(next);
    }
  }

  private startVisualizerLoop(): void {
    this.cancelRaf();

    const tick = (): void => {
      if (this.state !== "playing" || !this.analyser || !this.freqBins) {
        this.onVisualizerUpdate([...IDLE_LEVELS] as VisualizerLevels);
        return;
      }

      this.analyser.getByteFrequencyData(this.freqBins);

      const levels: number[] = [];
      for (const [startBin, endBin] of SPEECH_BAND_RANGES) {
        let sum = 0;
        let count = 0;
        const limit = Math.min(endBin, this.freqBins.length);
        for (let b = startBin; b < limit; b++) {
          sum += this.freqBins[b] ?? 0;
          count++;
        }
        const avg = count > 0 ? sum / count / 255 : 0;
        const shaped = Math.pow(avg, 0.78);
        levels.push(Math.max(0.18, Math.min(1.0, shaped)));
      }

      this.onVisualizerUpdate([
        levels[0] ?? 0.18,
        levels[1] ?? 0.18,
        levels[2] ?? 0.18,
        levels[3] ?? 0.18,
        levels[4] ?? 0.18,
      ]);

      this.rafId = window.requestAnimationFrame(tick);
    };

    this.rafId = window.requestAnimationFrame(tick);
  }

  private stopVisualizerLoop(): void {
    this.cancelRaf();
    this.onVisualizerUpdate([...IDLE_LEVELS] as VisualizerLevels);
  }

  private cancelRaf(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }
}
