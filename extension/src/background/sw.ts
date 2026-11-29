import {
  FALLBACK_VOICES,
  type ContextMenuReadMessage,
  type HealthCheckResponse,
  type RuntimeRequestMessage,
  type SynthesizeMessage,
  type SynthesizeResponse,
  type VoicesResponse,
} from "../types/messages";

const SERVER_BASE_URL = "http://127.0.0.1:8880";
const CONTEXT_MENU_ID = "tuitts-read-selection";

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
    // Ignore restricted pages (e.g., chrome:// or Chrome Web Store) where content scripts cannot run.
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

async function handleSynthesize(
  msg: SynthesizeMessage
): Promise<SynthesizeResponse> {
  try {
    const response = await fetch(`${SERVER_BASE_URL}/tts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text: msg.text,
        voice: msg.voice,
        speed: msg.speed,
      }),
    });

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

    const wavBuffer = await response.arrayBuffer();
    if (wavBuffer.byteLength === 0) {
      return { ok: false, error: "Received empty audio payload from server." };
    }

    return {
      ok: true,
      audioBase64: arrayBufferToBase64(wavBuffer),
      mimeType: "audio/wav",
    };
  } catch {
    return {
      ok: false,
      error: "Cannot reach TuiTTS server (127.0.0.1:8880)",
    };
  }
}

chrome.runtime.onMessage.addListener(
  (
    message: RuntimeRequestMessage,
    _sender: chrome.runtime.MessageSender,
    sendResponse: (
      response: HealthCheckResponse | VoicesResponse | SynthesizeResponse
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
        void handleSynthesize(message).then(sendResponse);
        return true;

      default:
        return false;
    }
  }
);
