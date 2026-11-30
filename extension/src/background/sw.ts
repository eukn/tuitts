import {
  DEFAULT_SERVER_URL,
  FALLBACK_VOICES,
  STORAGE_KEYS,
  isValidServerUrl,
  normalizeServerUrl,
  type AbortSynthesisMessage,
  type AbortSynthesisResponse,
  type ContextMenuReadMessage,
  type HealthCheckMessage,
  type HealthCheckResponse,
  type RuntimeRequestMessage,
  type SynthesizeMessage,
  type SynthesizeResponse,
  type VoicesRequestMessage,
  type VoicesResponse,
  type WordTiming,
} from "../types/messages";
import { addRuntimeMessageListener, ext } from "../utils/ext";

const CONTEXT_MENU_ID = "tuitts-read-selection";

// Active AbortControllers keyed by "<tabId>:<sessionId>" for instant prefetch cancellation
const sessionControllers = new Map<string, Set<AbortController>>();

let cachedServerUrl: string | null = null;

async function resolveServerUrl(overrideUrl?: string): Promise<string> {
  if (typeof overrideUrl === "string" && overrideUrl.trim().length > 0) {
    return normalizeServerUrl(overrideUrl);
  }
  if (cachedServerUrl !== null) {
    return cachedServerUrl;
  }
  try {
    const stored = await ext.storage.local.get([STORAGE_KEYS.SERVER_URL]);
    const raw = stored[STORAGE_KEYS.SERVER_URL];
    cachedServerUrl =
      typeof raw === "string" && raw.trim().length > 0
        ? normalizeServerUrl(raw)
        : DEFAULT_SERVER_URL;
    return cachedServerUrl;
  } catch {
    return DEFAULT_SERVER_URL;
  }
}

ext.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") {
    return;
  }
  const urlChange = changes[STORAGE_KEYS.SERVER_URL];
  if (urlChange) {
    cachedServerUrl =
      typeof urlChange.newValue === "string" && urlChange.newValue.trim().length > 0
        ? normalizeServerUrl(urlChange.newValue)
        : DEFAULT_SERVER_URL;
  }
});

function makeSessionKey(
  sender: chrome.runtime.MessageSender,
  sessionId: number
): string {
  const tabKey = sender.tab?.id !== undefined ? String(sender.tab.id) : "ext";
  return `${tabKey}:${sessionId}`;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  const parts: string[] = [];

  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    parts.push(String.fromCharCode(...slice));
  }

  return btoa(parts.join(""));
}

function parseWordTimings(raw: unknown): WordTiming[] {
  if (!Array.isArray(raw)) {
    return [];
  }

  const out: WordTiming[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const candidate = item as {
      word?: unknown;
      start?: unknown;
      end?: unknown;
    };
    if (
      typeof candidate.word === "string" &&
      candidate.word.length > 0 &&
      typeof candidate.start === "number" &&
      Number.isFinite(candidate.start) &&
      typeof candidate.end === "number" &&
      Number.isFinite(candidate.end)
    ) {
      out.push({
        word: candidate.word,
        start: candidate.start,
        end: candidate.end,
      });
    }
  }
  return out;
}

function registerContextMenu(): void {
  // Firefox for Android (IronFox) does not expose ext.contextMenus
  if (!ext.contextMenus) {
    return;
  }

  try {
    ext.contextMenus.removeAll(() => {
      void ext.runtime.lastError;
      ext.contextMenus.create(
        {
          id: CONTEXT_MENU_ID,
          title: "Read with TuiTTS",
          contexts: ["selection"],
        },
        () => {
          void ext.runtime.lastError;
        }
      );
    });
  } catch {
    // Ignore on platforms without contextMenus support
  }
}

ext.runtime.onInstalled.addListener(() => {
  registerContextMenu();
});

ext.runtime.onStartup.addListener(() => {
  registerContextMenu();
});

if (ext.contextMenus?.onClicked) {
  ext.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId !== CONTEXT_MENU_ID || !tab?.id) {
      return;
    }

    const selectedText = info.selectionText?.trim();
    if (!selectedText) {
      return;
    }

    const message: ContextMenuReadMessage = {
      type: "CONTEXT_MENU_READ",
      text: selectedText,
    };

    Promise.resolve(ext.tabs.sendMessage(tab.id, message)).catch(() => {
      // Ignore restricted pages where content scripts cannot run.
    });
  });
}

function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...init, signal: controller.signal }).finally(() => {
    globalThis.clearTimeout(timer);
  });
}

async function handleHealthCheck(
  msg: HealthCheckMessage
): Promise<HealthCheckResponse> {
  const baseUrl = await resolveServerUrl(msg.serverUrl);
  if (!isValidServerUrl(baseUrl)) {
    return {
      ok: false,
      error: "Invalid server URL",
      serverUrl: baseUrl,
    };
  }

  try {
    const response = await fetchWithTimeout(
      `${baseUrl}/health`,
      { method: "GET" },
      4000
    );

    if (!response.ok) {
      return {
        ok: false,
        error: `HTTP ${response.status}`,
        serverUrl: baseUrl,
      };
    }

    const data = (await response.json()) as {
      status?: unknown;
      model?: unknown;
      phonemizer?: unknown;
    };

    return {
      ok: true,
      status: typeof data.status === "string" ? data.status : "ok",
      model: typeof data.model === "string" ? data.model : "kokoro-82m",
      phonemizer:
        typeof data.phonemizer === "string" ? data.phonemizer : undefined,
      serverUrl: baseUrl,
    };
  } catch {
    return {
      ok: false,
      error: `Unreachable (${baseUrl})`,
      serverUrl: baseUrl,
    };
  }
}

async function handleGetVoices(
  msg: VoicesRequestMessage
): Promise<VoicesResponse> {
  const baseUrl = await resolveServerUrl(msg.serverUrl);
  if (!isValidServerUrl(baseUrl)) {
    return {
      ok: false,
      voices: [...FALLBACK_VOICES],
      error: "Invalid server URL",
    };
  }

  try {
    const response = await fetchWithTimeout(
      `${baseUrl}/voices`,
      { method: "GET" },
      4000
    );

    if (!response.ok) {
      return {
        ok: false,
        voices: [...FALLBACK_VOICES],
        error: `HTTP ${response.status}`,
      };
    }

    const raw = (await response.json()) as unknown;
    if (Array.isArray(raw)) {
      const voices = raw.filter(
        (item): item is string => typeof item === "string" && item.length > 0
      );
      if (voices.length > 0) {
        return { ok: true, voices };
      }
    }

    return {
      ok: true,
      voices: [...FALLBACK_VOICES],
    };
  } catch {
    return {
      ok: false,
      voices: [...FALLBACK_VOICES],
      error: "Server offline",
    };
  }
}

function handleAbortSession(
  msg: AbortSynthesisMessage,
  sender: chrome.runtime.MessageSender
): AbortSynthesisResponse {
  const key = makeSessionKey(sender, msg.sessionId);
  const controllers = sessionControllers.get(key);
  if (!controllers) {
    return { ok: true, abortedCount: 0 };
  }

  let abortedCount = 0;
  for (const controller of controllers) {
    controller.abort();
    abortedCount++;
  }
  sessionControllers.delete(key);
  return { ok: true, abortedCount };
}

async function handleSynthesize(
  msg: SynthesizeMessage,
  sender: chrome.runtime.MessageSender
): Promise<SynthesizeResponse> {
  const baseUrl = await resolveServerUrl();
  if (!isValidServerUrl(baseUrl)) {
    return {
      ok: false,
      error: `Invalid server URL: ${baseUrl}`,
    };
  }

  const controller = new AbortController();
  const sessionKey =
    msg.sessionId !== undefined
      ? makeSessionKey(sender, msg.sessionId)
      : null;

  if (sessionKey !== null) {
    let set = sessionControllers.get(sessionKey);
    if (!set) {
      set = new Set<AbortController>();
      sessionControllers.set(sessionKey, set);
    }
    set.add(controller);
  }

  const requestBody = JSON.stringify({
    text: msg.text,
    voice: msg.voice,
    speed: msg.speed,
  });

  try {
    const response = await fetch(`${baseUrl}/tts/timed`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: requestBody,
      signal: controller.signal,
    });

    // Graceful fallback if connected to an older server lacking /tts/timed
    if (response.status === 404) {
      const legacyRes = await fetch(`${baseUrl}/tts`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: requestBody,
        signal: controller.signal,
      });

      if (!legacyRes.ok) {
        return {
          ok: false,
          error: `TTS server error (HTTP ${legacyRes.status})`,
        };
      }

      const wavBuffer = await legacyRes.arrayBuffer();
      if (wavBuffer.byteLength === 0) {
        return { ok: false, error: "Received empty audio payload from server." };
      }

      return {
        ok: true,
        audioBase64: arrayBufferToBase64(wavBuffer),
        words: [],
        mimeType: "audio/wav",
      };
    }

    if (!response.ok) {
      let detail = `TTS server error (HTTP ${response.status})`;
      try {
        const errBody = (await response.json()) as { detail?: unknown };
        if (typeof errBody.detail === "string" && errBody.detail.length > 0) {
          detail = errBody.detail;
        }
      } catch {
        // Fallback to HTTP status message
      }
      return { ok: false, error: detail };
    }

    const payload = (await response.json()) as {
      audio_b64?: unknown;
      words?: unknown;
    };

    if (typeof payload.audio_b64 !== "string" || payload.audio_b64.length === 0) {
      return { ok: false, error: "Received empty audio payload from server." };
    }

    return {
      ok: true,
      audioBase64: payload.audio_b64,
      words: parseWordTimings(payload.words),
      mimeType: "audio/wav",
    };
  } catch (err: unknown) {
    if (
      controller.signal.aborted ||
      (err instanceof DOMException && err.name === "AbortError")
    ) {
      return {
        ok: false,
        error: "Synthesis cancelled",
        aborted: true,
      };
    }
    return {
      ok: false,
      error: `Cannot reach TuiTTS server (${baseUrl})`,
    };
  } finally {
    if (sessionKey !== null) {
      const set = sessionControllers.get(sessionKey);
      if (set) {
        set.delete(controller);
        if (set.size === 0) {
          sessionControllers.delete(sessionKey);
        }
      }
    }
  }
}

addRuntimeMessageListener<
  RuntimeRequestMessage,
  | HealthCheckResponse
  | VoicesResponse
  | SynthesizeResponse
  | AbortSynthesisResponse
>((message, sender) => {
  if (!message || typeof message !== "object" || !("type" in message)) {
    return undefined;
  }

  switch (message.type) {
    case "GET_HEALTH":
      return handleHealthCheck(message);

    case "GET_VOICES":
      return handleGetVoices(message);

    case "SYNTHESIZE":
      return handleSynthesize(message, sender);

    case "ABORT_SYNTHESIS":
      return handleAbortSession(message, sender);

    default:
      return undefined;
  }
});
