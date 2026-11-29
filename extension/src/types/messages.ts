export const SPEED_OPTIONS = [1.0, 1.25, 1.5, 2.0] as const;

export type PlaybackSpeed = (typeof SPEED_OPTIONS)[number];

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

export const STORAGE_KEYS = {
  VOICE: "tuitts_voice",
  SPEED: "tuitts_speed",
} as const;

export interface WordTiming {
  word: string;
  start: number;
  end: number;
}

export interface TuiTTSSettings {
  voice: string;
  speed: PlaybackSpeed;
}

export const DEFAULT_SETTINGS: TuiTTSSettings = {
  voice: "af_heart",
  speed: 1.0,
};

export function isPlaybackSpeed(value: unknown): value is PlaybackSpeed {
  return (
    typeof value === "number" &&
    (SPEED_OPTIONS as readonly number[]).includes(value)
  );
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
    const stored = await chrome.storage.local.get([
      STORAGE_KEYS.VOICE,
      STORAGE_KEYS.SPEED,
    ]);
    const rawVoice = stored[STORAGE_KEYS.VOICE];
    const rawSpeed = stored[STORAGE_KEYS.SPEED];

    return {
      voice:
        typeof rawVoice === "string" && rawVoice.trim().length > 0
          ? rawVoice.trim()
          : DEFAULT_SETTINGS.voice,
      speed: isPlaybackSpeed(rawSpeed) ? rawSpeed : DEFAULT_SETTINGS.speed,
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
  if (Object.keys(payload).length > 0) {
    await chrome.storage.local.set(payload);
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
}

export interface VoicesRequestMessage {
  type: "GET_VOICES";
}

export type RuntimeRequestMessage =
  | SynthesizeMessage
  | AbortSynthesisMessage
  | HealthCheckMessage
  | VoicesRequestMessage;

// Background Service Worker -> Content Script Messages
export interface ContextMenuReadMessage {
  type: "CONTEXT_MENU_READ";
  text: string;
}

export type TabMessage = ContextMenuReadMessage;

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
    }
  | {
      ok: false;
      error: string;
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
