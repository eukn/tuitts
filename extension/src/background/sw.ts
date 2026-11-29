import {
  FALLBACK_VOICES,
  type AbortSynthesisMessage,
  type AbortSynthesisResponse,
  type ContextMenuReadMessage,
  type HealthCheckResponse,
  type RuntimeRequestMessage,
  type SynthesizeMessage,
  type SynthesizeResponse,
  type VoicesResponse,
  type WordTiming,
} from "../types/messages";

const SERVER_BASE_URL = "http://127.0.0.1:8880";
const CONTEXT_MENU_ID = "tuitts-read-selection";

// Active AbortControllers keyed by "<tabId>:<sessionId>" for instant prefetch cancellation
const sessionControllers = new Map<string, Set<AbortController>>();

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
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    chrome.contextMenus.create(
      {
        id: CONTEXT_MENU_ID,
        title: "Read with TuiTTS",
        contexts: ["selection"],
      },
      () => {
        void chrome.runtime.lastError;
      }
    );
  });
}

chrome.runtime.onInstalled.addListener(() => {
  registerContextMenu();
});

chrome.runtime.onStartup.addListener(() => {
  registerContextMenu();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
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

  chrome.tabs.sendMessage(tab.id, message).catch(() => {
    // Ignore restricted pages where content scripts cannot run.
  });
});

async function handleHealthCheck(): Promise<HealthCheckResponse> {
  try {
    const response = await fetch(`${SERVER_BASE_URL}/health`, {
      method: "GET",
      signal: AbortSignal.timeout(2500),
    });

    if (!response.ok) {
      return {
        ok: false,
        error: `Server responded with HTTP ${response.status}`,
      };
    }

    const data = (await response.json()) as {
      status?: unknown;
      model?: unknown;
    };

    return {
      ok: true,
      status: typeof data.status === "string" ? data.status : "ok",
      model: typeof data.model === "string" ? data.model : "kokoro-82m",
    };
  } catch {
    return {
      ok: false,
      error: "Local server unreachable at 127.0.0.1:8880",
    };
  }
}

async function handleGetVoices(): Promise<VoicesResponse> {
  try {
    const response = await fetch(`${SERVER_BASE_URL}/voices`, {
      method: "GET",
      signal: AbortSignal.timeout(3000),
    });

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
    const response = await fetch(`${SERVER_BASE_URL}/tts/timed`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: requestBody,
      signal: controller.signal,
    });

    // Graceful fallback if connected to an older server lacking /tts/timed
    if (response.status === 404) {
      const legacyRes = await fetch(`${SERVER_BASE_URL}/tts`, {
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
      error: "Cannot reach TuiTTS server (127.0.0.1:8880)",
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

chrome.runtime.onMessage.addListener(
  (
    message: RuntimeRequestMessage,
    sender: chrome.runtime.MessageSender,
    sendResponse: (
      response:
        | HealthCheckResponse
        | VoicesResponse
        | SynthesizeResponse
        | AbortSynthesisResponse
    ) => void
  ) => {
    if (!message || typeof message !== "object" || !("type" in message)) {
      return false;
    }

    switch (message.type) {
      case "GET_HEALTH":
        void handleHealthCheck().then(sendResponse);
        return true;

      case "GET_VOICES":
        void handleGetVoices().then(sendResponse);
        return true;

      case "SYNTHESIZE":
        void handleSynthesize(message, sender).then(sendResponse);
        return true;

      case "ABORT_SYNTHESIS":
        sendResponse(handleAbortSession(message, sender));
        return false;

      default:
        return false;
    }
  }
);
