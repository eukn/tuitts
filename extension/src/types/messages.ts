import { ext } from "../utils/ext";

export const SPEED_OPTIONS = [1.0, 1.25, 1.5, 2.0] as const;

export type PlaybackSpeed = (typeof SPEED_OPTIONS)[number];

export const CODE_BLOCK_MODES = ["announce", "skip", "read"] as const;

export type CodeBlockMode = (typeof CODE_BLOCK_MODES)[number];

export const DEFAULT_SERVER_URL = "http://127.0.0.1:8880";

export const FALLBACK_VOICES: readonly string[] = [
  "af_heart",
  "af_bella",
  "af_nicole",
  "af_sarah",
  "af_sky",
  "am_adam",
  "am_michael",
  "bf_emma",
  "bf_isabella",
  "bm_george",
  "bm_lewis",
];

// Stored strictly in storage.local (NEVER storage.sync) so Desktop and Mobile keep independent server URLs
export const STORAGE_KEYS = {
  VOICE: "tuitts_voice",
  SPEED: "tuitts_speed",
  CODE_BLOCK_MODE: "tuitts_code_block_mode",
  SERVER_URL: "tuitts_server_url",
} as const;

export interface WordTiming {
  word: string;
  start: number;
  end: number;
}

export interface TuiTTSSettings {
  voice: string;
  speed: PlaybackSpeed;
  codeBlockMode: CodeBlockMode;
  serverUrl: string;
}

export const DEFAULT_SETTINGS: TuiTTSSettings = {
  voice: "af_heart",
  speed: 1.0,
  codeBlockMode: "announce",
  serverUrl: DEFAULT_SERVER_URL,
};

export function isPlaybackSpeed(value: unknown): value is PlaybackSpeed {
  return (
    typeof value === "number" &&
    (SPEED_OPTIONS as readonly number[]).includes(value)
  );
}

export function isCodeBlockMode(value: unknown): value is CodeBlockMode {
  return (
    typeof value === "string" &&
    (CODE_BLOCK_MODES as readonly string[]).includes(value)
  );
}

/**
 * Normalizes user-entered server addresses:
 * - Trims whitespace
 * - Defaults empty string to http://127.0.0.1:8880
 * - Prepends http:// when scheme is omitted (e.g. "100.64.0.8:8880" -> "http://100.64.0.8:8880")
 * - Strips trailing slashes and accidental endpoint suffixes
 */
export function normalizeServerUrl(raw: unknown): string {
  if (typeof raw !== "string") {
    return DEFAULT_SERVER_URL;
  }

  let candidate = raw.trim();
  if (!candidate) {
    return DEFAULT_SERVER_URL;
  }

  if (!/^https?:\/\//i.test(candidate)) {
    candidate = `http://${candidate}`;
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return DEFAULT_SERVER_URL;
    }
    let cleanPath = parsed.pathname.replace(/\/+$/, "");
    cleanPath = cleanPath.replace(/\/(health|voices|tts\/timed|tts)$/i, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return candidate.replace(/\/+$/, "");
  }
}

export function isValidServerUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

export function formatSpeedLabel(speed: PlaybackSpeed): string {
  if (speed === 1.25) {
    return "1.25x";
  }
  return `${speed.toFixed(1)}x`;
}

export function nextSpeedOption(current: PlaybackSpeed): PlaybackSpeed {
  const idx = SPEED_OPTIONS.indexOf(current);
  const nextIdx = idx === -1 ? 0 : (idx + 1) % SPEED_OPTIONS.length;
  return SPEED_OPTIONS[nextIdx] ?? 1.0;
}

export async function loadSettings(): Promise<TuiTTSSettings> {
  try {
    const stored = await ext.storage.local.get([
      STORAGE_KEYS.VOICE,
      STORAGE_KEYS.SPEED,
      STORAGE_KEYS.CODE_BLOCK_MODE,
      STORAGE_KEYS.SERVER_URL,
    ]);
    const rawVoice = stored[STORAGE_KEYS.VOICE];
    const rawSpeed = stored[STORAGE_KEYS.SPEED];
    const rawCodeMode = stored[STORAGE_KEYS.CODE_BLOCK_MODE];
    const rawServerUrl = stored[STORAGE_KEYS.SERVER_URL];

    return {
      voice:
        typeof rawVoice === "string" && rawVoice.trim().length > 0
          ? rawVoice.trim()
          : DEFAULT_SETTINGS.voice,
      speed: isPlaybackSpeed(rawSpeed) ? rawSpeed : DEFAULT_SETTINGS.speed,
      codeBlockMode: isCodeBlockMode(rawCodeMode)
        ? rawCodeMode
        : DEFAULT_SETTINGS.codeBlockMode,
      serverUrl:
        typeof rawServerUrl === "string" && rawServerUrl.trim().length > 0
          ? normalizeServerUrl(rawServerUrl)
          : DEFAULT_SETTINGS.serverUrl,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(
  partial: Partial<TuiTTSSettings>
): Promise<void> {
  const payload: Record<string, unknown> = {};
  if (partial.voice !== undefined) {
    payload[STORAGE_KEYS.VOICE] = partial.voice;
  }
  if (partial.speed !== undefined) {
    payload[STORAGE_KEYS.SPEED] = partial.speed;
  }
  if (partial.codeBlockMode !== undefined) {
    payload[STORAGE_KEYS.CODE_BLOCK_MODE] = partial.codeBlockMode;
  }
  if (partial.serverUrl !== undefined) {
    payload[STORAGE_KEYS.SERVER_URL] = normalizeServerUrl(partial.serverUrl);
  }
  if (Object.keys(payload).length > 0) {
    await ext.storage.local.set(payload);
  }
}

// Content / Popup -> Background Service Worker Messages
export interface SynthesizeMessage {
  type: "SYNTHESIZE";
  text: string;
  voice: string;
  speed: PlaybackSpeed;
  sessionId?: number;
}

export interface AbortSynthesisMessage {
  type: "ABORT_SYNTHESIS";
  sessionId: number;
}

export interface HealthCheckMessage {
  type: "GET_HEALTH";
  serverUrl?: string;
}

export interface VoicesRequestMessage {
  type: "GET_VOICES";
  serverUrl?: string;
}

export type RuntimeRequestMessage =
  | SynthesizeMessage
  | AbortSynthesisMessage
  | HealthCheckMessage
  | VoicesRequestMessage;

// Background / Popup -> Content Script Messages
export interface ContextMenuReadMessage {
  type: "CONTEXT_MENU_READ";
  text: string;
}

export interface PopupReadSelectionMessage {
  type: "POPUP_READ_SELECTION";
}

export interface PopupReadPageMessage {
  type: "POPUP_READ_PAGE";
}

export type TabMessage =
  | ContextMenuReadMessage
  | PopupReadSelectionMessage
  | PopupReadPageMessage;

export type TabActionResponse =
  | { ok: true }
  | { ok: false; error: string };

// Background Service Worker Responses
export type SynthesizeResponse =
  | {
      ok: true;
      audioBase64: string;
      words: WordTiming[];
      mimeType: "audio/wav";
    }
  | {
      ok: false;
      error: string;
      aborted?: boolean;
    };

export interface AbortSynthesisResponse {
  ok: true;
  abortedCount: number;
}

export type HealthCheckResponse =
  | {
      ok: true;
      status: string;
      model: string;
      phonemizer?: string;
      serverUrl: string;
    }
  | {
      ok: false;
      error: string;
      serverUrl: string;
    };

export type VoicesResponse =
  | {
      ok: true;
      voices: string[];
    }
  | {
      ok: false;
      voices: string[];
      error: string;
    };
