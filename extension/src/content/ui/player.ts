import type { PlaybackState, VisualizerLevels } from "../audio";
import { DomHighlighter } from "../highlighter";
import { SentencePlaybackQueue, type QueueSnapshot } from "../queue";
import {
  DEFAULT_SETTINGS,
  FALLBACK_VOICES,
  STORAGE_KEYS,
  formatSpeedLabel,
  isCodeBlockMode,
  isPlaybackSpeed,
  loadSettings,
  nextSpeedOption,
  normalizeServerUrl,
  saveSettings,
  type CodeBlockMode,
  type PlaybackSpeed,
  type VoicesRequestMessage,
  type VoicesResponse,
} from "../../types/messages";
import { ext } from "../../utils/ext";
import playerStyles from "./player.css";

const SVG_PREV = `
<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <polygon points="18 5 8.5 12 18 19 18 5"></polygon>
  <line x1="6" y1="5" x2="6" y2="19"></line>
</svg>`;

const SVG_NEXT = `
<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <polygon points="6 5 15.5 12 6 19 6 5"></polygon>
  <line x1="18" y1="5" x2="18" y2="19"></line>
</svg>`;

const SVG_PLAY = `
<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <polygon points="7 4.5 18.5 12 7 19.5 7 4.5"></polygon>
</svg>`;

const SVG_PAUSE = `
<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <line x1="8.5" y1="5" x2="8.5" y2="19"></line>
  <line x1="15.5" y1="5" x2="15.5" y2="19"></line>
</svg>`;

const SVG_SPINNER = `
<svg class="tuitts-spinner" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M12 3a9 9 0 1 0 9 9"></path>
</svg>`;

const SVG_CHEVRON = `
<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <polyline points="6 9 12 15 18 9"></polyline>
</svg>`;

const SVG_CLOSE = `
<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <line x1="6" y1="6" x2="18" y2="18"></line>
  <line x1="18" y1="6" x2="6" y2="18"></line>
</svg>`;

const VIEWPORT_MARGIN = 8;

export class FloatingPillPlayer {
  private readonly hostEl: HTMLElement;
  private readonly shadow: ShadowRoot;
  private readonly wrapperEl: HTMLDivElement;
  private readonly statusEl: HTMLDivElement;
  private readonly pillEl: HTMLDivElement;
  private readonly visualizerWrapEl: HTMLDivElement;
  private readonly barLines: SVGLineElement[] = [];
  private readonly prevBtn: HTMLButtonElement;
  private readonly playBtn: HTMLButtonElement;
  private readonly nextBtn: HTMLButtonElement;
  private readonly speedBtn: HTMLButtonElement;
  private readonly voiceSelect: HTMLSelectElement;
  private readonly closeBtn: HTMLButtonElement;

  private readonly queue: SentencePlaybackQueue;

  private currentVoice: string = DEFAULT_SETTINGS.voice;
  private currentSpeed: PlaybackSpeed = DEFAULT_SETTINGS.speed;
  private currentCodeBlockMode: CodeBlockMode = DEFAULT_SETTINGS.codeBlockMode;
  private currentServerUrl: string = DEFAULT_SETTINGS.serverUrl;
  private voices: string[] = [...FALLBACK_VOICES];

  private isVisible = false;
  private hasCustomPosition = false;
  private posX = 0;
  private posY = 0;

  private dragPointerId: number | null = null;
  private dragOffsetX = 0;
  private dragOffsetY = 0;
  private statusTimer: number | null = null;
  private readonly settingsReady: Promise<void>;

  constructor() {
    this.hostEl = document.createElement("div");
    this.hostEl.setAttribute("data-tuitts-host", "true");
    this.shadow = this.hostEl.attachShadow({ mode: "open" });

    const styleEl = document.createElement("style");
    styleEl.textContent = playerStyles;
    this.shadow.appendChild(styleEl);

    this.wrapperEl = document.createElement("div");
    this.wrapperEl.className = "tuitts-wrapper";
    this.wrapperEl.dataset.hidden = "true";

    this.statusEl = document.createElement("div");
    this.statusEl.className = "tuitts-status";
    this.statusEl.dataset.empty = "true";

    this.pillEl = document.createElement("div");
    this.pillEl.className = "tuitts-pill";
    this.pillEl.setAttribute("role", "region");
    this.pillEl.setAttribute("aria-label", "TuiTTS Mini Player");

    // 1. 5-bar SVG audio visualizer (stroke-width="1.75", fill="none")
    this.visualizerWrapEl = document.createElement("div");
    this.visualizerWrapEl.className = "tuitts-visualizer-wrap";
    this.visualizerWrapEl.title = "Drag mini-player";
    const visSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    visSvg.setAttribute("width", "24");
    visSvg.setAttribute("height", "20");
    visSvg.setAttribute("viewBox", "0 0 24 20");
    visSvg.setAttribute("fill", "none");
    visSvg.setAttribute("aria-hidden", "true");

    const xCoords = [3, 7.5, 12, 16.5, 21];
    for (const x of xCoords) {
      const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
      line.setAttribute("class", "tuitts-bar");
      line.setAttribute("x1", String(x));
      line.setAttribute("x2", String(x));
      line.setAttribute("y1", "8.2");
      line.setAttribute("y2", "11.8");
      line.setAttribute("stroke", "#7aa2f7");
      line.setAttribute("stroke-width", "1.75");
      line.setAttribute("stroke-linecap", "round");
      visSvg.appendChild(line);
      this.barLines.push(line);
    }
    this.visualizerWrapEl.appendChild(visSvg);

    const divider = document.createElement("div");
    divider.className = "tuitts-divider";

    // 2. Transport cluster: Previous Sentence, Play/Pause, Next Sentence
    const transportEl = document.createElement("div");
    transportEl.className = "tuitts-transport";

    this.prevBtn = document.createElement("button");
    this.prevBtn.type = "button";
    this.prevBtn.className = "tuitts-btn tuitts-btn-skip";
    this.prevBtn.title = "Previous sentence";
    this.prevBtn.setAttribute("aria-label", "Previous sentence");
    this.prevBtn.disabled = true;
    this.prevBtn.innerHTML = SVG_PREV;

    this.playBtn = document.createElement("button");
    this.playBtn.type = "button";
    this.playBtn.className = "tuitts-btn tuitts-btn-play";
    this.playBtn.title = "Play / Pause";
    this.playBtn.setAttribute("aria-label", "Play");
    this.playBtn.innerHTML = SVG_PLAY;

    this.nextBtn = document.createElement("button");
    this.nextBtn.type = "button";
    this.nextBtn.className = "tuitts-btn tuitts-btn-skip";
    this.nextBtn.title = "Next sentence";
    this.nextBtn.setAttribute("aria-label", "Next sentence");
    this.nextBtn.disabled = true;
    this.nextBtn.innerHTML = SVG_NEXT;

    transportEl.append(this.prevBtn, this.playBtn, this.nextBtn);

    // 3. Speed cycle button (1.0x, 1.25x, 1.5x, 2.0x)
    this.speedBtn = document.createElement("button");
    this.speedBtn.type = "button";
    this.speedBtn.className = "tuitts-btn tuitts-btn-speed";
    this.speedBtn.title = "Cycle playback speed";
    this.speedBtn.textContent = formatSpeedLabel(this.currentSpeed);

    // 4. Compact Voice selector dropdown
    const voiceWrap = document.createElement("div");
    voiceWrap.className = "tuitts-voice-wrap";

    this.voiceSelect = document.createElement("select");
    this.voiceSelect.className = "tuitts-voice-select";
    this.voiceSelect.title = "Select Kokoro voice";
    this.voiceSelect.setAttribute("aria-label", "Select voice");

    const chevronEl = document.createElement("span");
    chevronEl.className = "tuitts-chevron";
    chevronEl.innerHTML = SVG_CHEVRON;

    voiceWrap.append(this.voiceSelect, chevronEl);

    // 5. Close button
    this.closeBtn = document.createElement("button");
    this.closeBtn.type = "button";
    this.closeBtn.className = "tuitts-btn tuitts-btn-close";
    this.closeBtn.title = "Close TuiTTS";
    this.closeBtn.setAttribute("aria-label", "Close player");
    this.closeBtn.innerHTML = SVG_CLOSE;

    this.pillEl.append(
      this.visualizerWrapEl,
      divider,
      transportEl,
      this.speedBtn,
      voiceWrap,
      this.closeBtn
    );

    this.wrapperEl.append(this.statusEl, this.pillEl);
    this.shadow.appendChild(this.wrapperEl);

    this.queue = new SentencePlaybackQueue({
      onStateChange: (state) => this.syncPlayButtonUI(state),
      onLoadingChange: (loading) => this.syncLoadingUI(loading),
      onVisualizerUpdate: (levels) => this.renderVisualizerBars(levels),
      onQueueUpdate: (snapshot) => this.syncSkipButtonsUI(snapshot),
      onError: (msg) => this.showStatus(msg, "error"),
    });

    this.populateVoiceOptions(this.voices);
    this.bindEvents();
    this.settingsReady = this.initializeSettingsAndVoices();
  }

  public isEventInsidePlayer(event: Event): boolean {
    return event.composedPath().includes(this.hostEl);
  }

  public stageSelectedText(
    text: string,
    selectionRanges?: readonly Range[]
  ): void {
    const cleaned = text.trim();
    if (!cleaned) {
      return;
    }

    this.ensureMounted();

    if (cleaned !== this.queue.getRawText()) {
      this.clearStatus();
      this.queue.setSelectionSource({
        text: cleaned,
        selectionRanges,
        isWholePage: false,
      });
    }

    if (this.queue.hasContent()) {
      this.showPill();
    }
  }

  public async readTextImmediately(
    text: string,
    selectionRanges?: readonly Range[]
  ): Promise<boolean> {
    const cleaned = text.trim();
    if (!cleaned) {
      return false;
    }

    await this.settingsReady;
    this.ensureMounted();
    this.clearStatus();
    this.queue.setSelectionSource({
      text: cleaned,
      selectionRanges,
      isWholePage: false,
    });

    if (!this.queue.hasContent()) {
      this.showPill();
      this.showStatus("Selection contains only skipped code blocks", "info");
      return false;
    }

    this.showPill();
    void this.queue.playFromStart();
    return true;
  }

  public async readReadablePageImmediately(): Promise<boolean> {
    await this.settingsReady;
    const { text, ranges } = DomHighlighter.buildReadablePageRange();
    if (!text) {
      return false;
    }

    this.ensureMounted();
    this.clearStatus();
    this.queue.setSelectionSource({
      text,
      selectionRanges: ranges,
      isWholePage: true,
    });

    if (!this.queue.hasContent()) {
      return false;
    }

    this.showPill();
    void this.queue.playFromStart();
    return true;
  }

  private ensureMounted(): void {
    if (!this.hostEl.isConnected) {
      (document.documentElement || document.body).appendChild(this.hostEl);
    }
  }

  private showPill(): void {
    const wasHidden = !this.isVisible;
    this.isVisible = true;
    this.wrapperEl.dataset.hidden = "false";

    if (wasHidden) {
      void this.refreshVoicesFromServer();
      window.requestAnimationFrame(() => {
        if (!this.hasCustomPosition) {
          this.dockBottomCenter();
        } else {
          this.applyClampedPosition(this.posX, this.posY);
        }
      });
    }
  }

  public close(): void {
    this.queue.stopAndCancelSession();
    this.clearStatus();
    this.isVisible = false;
    this.hasCustomPosition = false;
    this.wrapperEl.dataset.hidden = "true";
    this.syncLoadingUI(false);
    this.syncPlayButtonUI("idle");
  }

  private dockBottomCenter(): void {
    const rect = this.wrapperEl.getBoundingClientRect();
    const width = rect.width || Math.min(360, window.innerWidth - 16);
    const height = rect.height || 42;
    const x = Math.round((window.innerWidth - width) / 2);
    const y = Math.round(window.innerHeight - height - 20);
    this.applyClampedPosition(x, y);
  }

  private applyClampedPosition(x: number, y: number): void {
    const rect = this.wrapperEl.getBoundingClientRect();
    const width = rect.width || Math.min(360, window.innerWidth - 16);
    const height = rect.height || 42;

    const maxX = Math.max(
      VIEWPORT_MARGIN,
      window.innerWidth - width - VIEWPORT_MARGIN
    );
    const maxY = Math.max(
      VIEWPORT_MARGIN,
      window.innerHeight - height - VIEWPORT_MARGIN
    );

    this.posX = Math.min(Math.max(VIEWPORT_MARGIN, x), maxX);
    this.posY = Math.min(Math.max(VIEWPORT_MARGIN, y), maxY);

    this.wrapperEl.style.left = `${this.posX}px`;
    this.wrapperEl.style.top = `${this.posY}px`;
  }

  private async initializeSettingsAndVoices(): Promise<void> {
    const settings = await loadSettings();
    this.currentVoice = settings.voice;
    this.currentSpeed = settings.speed;
    this.currentCodeBlockMode = settings.codeBlockMode;
    this.currentServerUrl = settings.serverUrl;
    this.speedBtn.textContent = formatSpeedLabel(this.currentSpeed);
    this.queue.updateSettings(
      {
        voice: this.currentVoice,
        speed: this.currentSpeed,
        codeBlockMode: this.currentCodeBlockMode,
        serverUrl: this.currentServerUrl,
      },
      false
    );
    this.populateVoiceOptions(this.voices);
    void this.refreshVoicesFromServer();
  }

  private async refreshVoicesFromServer(): Promise<void> {
    try {
      const req: VoicesRequestMessage = { type: "GET_VOICES" };
      const res = (await ext.runtime.sendMessage(req)) as
        | VoicesResponse
        | undefined;
      if (res && Array.isArray(res.voices) && res.voices.length > 0) {
        this.voices = res.voices;
        this.populateVoiceOptions(this.voices);
      }
    } catch {
      // Keep fallback voices when server is temporarily unreachable
    }
  }

  private populateVoiceOptions(voiceIds: readonly string[]): void {
    const unique = Array.from(new Set(voiceIds));
    if (this.currentVoice && !unique.includes(this.currentVoice)) {
      unique.unshift(this.currentVoice);
    }

    this.voiceSelect.textContent = "";
    for (const voiceId of unique) {
      const opt = document.createElement("option");
      opt.value = voiceId;
      opt.textContent = voiceId;
      opt.selected = voiceId === this.currentVoice;
      this.voiceSelect.appendChild(opt);
    }
  }

  private bindEvents(): void {
    this.wrapperEl.addEventListener("mousedown", (e) => {
      e.stopPropagation();
    });
    this.wrapperEl.addEventListener("mouseup", (e) => {
      e.stopPropagation();
    });
    this.wrapperEl.addEventListener("touchstart", (e) => {
      e.stopPropagation();
    }, { passive: true });
    this.wrapperEl.addEventListener("touchend", (e) => {
      e.stopPropagation();
    }, { passive: true });

    this.prevBtn.addEventListener("click", () => {
      this.clearStatus();
      void this.queue.skipPrevious();
    });

    this.playBtn.addEventListener("click", () => {
      void this.handlePlayPauseClick();
    });

    this.nextBtn.addEventListener("click", () => {
      this.clearStatus();
      void this.queue.skipNext();
    });

    this.speedBtn.addEventListener("click", () => {
      this.currentSpeed = nextSpeedOption(this.currentSpeed);
      this.speedBtn.textContent = formatSpeedLabel(this.currentSpeed);
      void saveSettings({ speed: this.currentSpeed });
      this.queue.updateSettings({ speed: this.currentSpeed }, true);
    });

    this.voiceSelect.addEventListener("change", () => {
      const nextVoice = this.voiceSelect.value;
      if (!nextVoice || nextVoice === this.currentVoice) {
        return;
      }
      this.currentVoice = nextVoice;
      void saveSettings({ voice: this.currentVoice });
      this.queue.updateSettings({ voice: this.currentVoice }, true);
    });

    this.closeBtn.addEventListener("click", () => {
      this.close();
    });

    // Draggable pill handling (mouse & touch)
    this.pillEl.addEventListener("pointerdown", (e: PointerEvent) => {
      if (e.button !== 0 && e.pointerType === "mouse") {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target?.closest("button, select")) {
        return;
      }

      this.dragPointerId = e.pointerId;
      this.pillEl.setPointerCapture(e.pointerId);
      this.pillEl.dataset.dragging = "true";

      const rect = this.wrapperEl.getBoundingClientRect();
      this.dragOffsetX = e.clientX - rect.left;
      this.dragOffsetY = e.clientY - rect.top;
      e.preventDefault();
    });

    this.pillEl.addEventListener("pointermove", (e: PointerEvent) => {
      if (this.dragPointerId !== e.pointerId) {
        return;
      }
      this.hasCustomPosition = true;
      this.applyClampedPosition(
        e.clientX - this.dragOffsetX,
        e.clientY - this.dragOffsetY
      );
    });

    const endDrag = (e: PointerEvent): void => {
      if (this.dragPointerId !== e.pointerId) {
        return;
      }
      this.dragPointerId = null;
      this.pillEl.dataset.dragging = "false";
      if (this.pillEl.hasPointerCapture(e.pointerId)) {
        this.pillEl.releasePointerCapture(e.pointerId);
      }
    };

    this.pillEl.addEventListener("pointerup", endDrag);
    this.pillEl.addEventListener("pointercancel", endDrag);

    window.addEventListener("resize", () => {
      if (!this.isVisible) {
        return;
      }
      if (!this.hasCustomPosition) {
        this.dockBottomCenter();
      } else {
        this.applyClampedPosition(this.posX, this.posY);
      }
    });

    ext.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") {
        return;
      }

      let updated = false;
      const voiceChange = changes[STORAGE_KEYS.VOICE];
      if (
        voiceChange &&
        typeof voiceChange.newValue === "string" &&
        voiceChange.newValue !== this.currentVoice
      ) {
        this.currentVoice = voiceChange.newValue;
        this.populateVoiceOptions(this.voices);
        updated = true;
      }

      const speedChange = changes[STORAGE_KEYS.SPEED];
      if (
        speedChange &&
        isPlaybackSpeed(speedChange.newValue) &&
        speedChange.newValue !== this.currentSpeed
      ) {
        this.currentSpeed = speedChange.newValue;
        this.speedBtn.textContent = formatSpeedLabel(this.currentSpeed);
        updated = true;
      }

      const codeModeChange = changes[STORAGE_KEYS.CODE_BLOCK_MODE];
      if (
        codeModeChange &&
        isCodeBlockMode(codeModeChange.newValue) &&
        codeModeChange.newValue !== this.currentCodeBlockMode
      ) {
        this.currentCodeBlockMode = codeModeChange.newValue;
        updated = true;
      }

      const serverUrlChange = changes[STORAGE_KEYS.SERVER_URL];
      if (serverUrlChange && typeof serverUrlChange.newValue === "string") {
        const normalized = normalizeServerUrl(serverUrlChange.newValue);
        if (normalized !== this.currentServerUrl) {
          this.currentServerUrl = normalized;
          updated = true;
          void this.refreshVoicesFromServer();
        }
      }

      if (updated) {
        this.queue.updateSettings(
          {
            voice: this.currentVoice,
            speed: this.currentSpeed,
            codeBlockMode: this.currentCodeBlockMode,
            serverUrl: this.currentServerUrl,
          },
          true
        );
      }
    });
  }

  private async handlePlayPauseClick(): Promise<void> {
    if (
      this.queue.getPlaybackState() === "idle" &&
      !this.queue.isLoadingCurrentSentence()
    ) {
      const liveSelection = window.getSelection()?.toString().trim();
      if (liveSelection && liveSelection !== this.queue.getRawText()) {
        const liveRanges = DomHighlighter.cloneLiveSelectionRanges();
        this.queue.setSelectionSource({
          text: liveSelection,
          selectionRanges: liveRanges,
          isWholePage: false,
        });
      }

      if (!this.queue.hasContent()) {
        this.showStatus("Select text on the page first", "info");
        return;
      }
    }

    this.clearStatus();
    await this.queue.togglePlayPause();
  }

  private syncLoadingUI(loading: boolean): void {
    this.visualizerWrapEl.dataset.loading = String(loading);
    if (loading) {
      this.playBtn.innerHTML = SVG_SPINNER;
      this.playBtn.dataset.playing = "true";
      this.playBtn.setAttribute("aria-label", "Cancel current sentence");
    } else {
      this.syncPlayButtonUI(this.queue.getPlaybackState());
    }
  }

  private syncPlayButtonUI(state: PlaybackState): void {
    if (this.queue.isLoadingCurrentSentence()) {
      return;
    }

    if (state === "playing") {
      this.playBtn.innerHTML = SVG_PAUSE;
      this.playBtn.dataset.playing = "true";
      this.playBtn.setAttribute("aria-label", "Pause");
    } else {
      this.playBtn.innerHTML = SVG_PLAY;
      this.playBtn.dataset.playing = "false";
      this.playBtn.setAttribute("aria-label", "Play");
    }
  }

  private syncSkipButtonsUI(snapshot: QueueSnapshot): void {
    this.prevBtn.disabled = !snapshot.canPrev;
    this.nextBtn.disabled = !snapshot.canNext;

    if (snapshot.total > 1) {
      const posLabel = `(${snapshot.index + 1}/${snapshot.total})`;
      this.prevBtn.title = `Previous sentence ${posLabel}`;
      this.nextBtn.title = `Next sentence ${posLabel}`;
    } else {
      this.prevBtn.title = "Previous sentence";
      this.nextBtn.title = "Next sentence";
    }
  }

  private renderVisualizerBars(levels: VisualizerLevels): void {
    for (let i = 0; i < this.barLines.length; i++) {
      const bar = this.barLines[i];
      if (!bar) {
        continue;
      }
      const level = levels[i] ?? 0.18;
      const halfHeight = 1.6 + level * 6.8;
      bar.setAttribute("y1", (10 - halfHeight).toFixed(2));
      bar.setAttribute("y2", (10 + halfHeight).toFixed(2));
      bar.setAttribute("stroke", level > 0.68 ? "#bb9af7" : "#7aa2f7");
    }
  }

  private showStatus(text: string, kind: "info" | "error"): void {
    if (this.statusTimer !== null) {
      window.clearTimeout(this.statusTimer);
    }
    this.statusEl.textContent = text;
    this.statusEl.dataset.kind = kind;
    this.statusEl.dataset.empty = "false";

    this.statusTimer = window.setTimeout(() => {
      this.clearStatus();
    }, 3600);
  }

  private clearStatus(): void {
    if (this.statusTimer !== null) {
      window.clearTimeout(this.statusTimer);
      this.statusTimer = null;
    }
    this.statusEl.textContent = "";
    this.statusEl.dataset.empty = "true";
  }
}
