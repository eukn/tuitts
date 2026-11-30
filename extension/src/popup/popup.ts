import {
  DEFAULT_SERVER_URL,
  FALLBACK_VOICES,
  SPEED_OPTIONS,
  formatSpeedLabel,
  isCodeBlockMode,
  loadSettings,
  normalizeServerUrl,
  saveSettings,
  type CodeBlockMode,
  type HealthCheckMessage,
  type HealthCheckResponse,
  type PlaybackSpeed,
  type TabActionResponse,
  type TabMessage,
  type VoicesRequestMessage,
  type VoicesResponse,
} from "../types/messages";
import { ext } from "../utils/ext";

const statusBadge = document.getElementById("status-badge") as HTMLDivElement;
const statusLabel = document.getElementById("status-label") as HTMLSpanElement;
const endpointMeta = document.getElementById("endpoint-meta") as HTMLDivElement;
const refreshBtn = document.getElementById("refresh-btn") as HTMLButtonElement;
const readSelectionBtn = document.getElementById(
  "read-selection-btn"
) as HTMLButtonElement;
const readPageBtn = document.getElementById(
  "read-page-btn"
) as HTMLButtonElement;
const actionFeedback = document.getElementById(
  "action-feedback"
) as HTMLDivElement;
const serverUrlInput = document.getElementById(
  "server-url-input"
) as HTMLInputElement;
const saveServerBtn = document.getElementById(
  "save-server-btn"
) as HTMLButtonElement;
const voiceSelect = document.getElementById(
  "voice-select"
) as HTMLSelectElement;
const speedGrid = document.getElementById("speed-grid") as HTMLDivElement;
const codeModeSelect = document.getElementById(
  "code-mode-select"
) as HTMLSelectElement;

let selectedVoice = "af_heart";
let selectedSpeed: PlaybackSpeed = 1.0;
let selectedCodeMode: CodeBlockMode = "announce";
let currentServerUrl = DEFAULT_SERVER_URL;

function showActionFeedback(message: string): void {
  actionFeedback.textContent = message;
  actionFeedback.dataset.visible = message.length > 0 ? "true" : "false";
}

function renderVoices(voices: readonly string[]): void {
  const list = Array.from(new Set(voices));
  if (selectedVoice && !list.includes(selectedVoice)) {
    list.unshift(selectedVoice);
  }

  voiceSelect.textContent = "";
  for (const voice of list) {
    const option = document.createElement("option");
    option.value = voice;
    option.textContent = voice;
    option.selected = voice === selectedVoice;
    voiceSelect.appendChild(option);
  }
}

function renderSpeedButtons(): void {
  speedGrid.textContent = "";
  for (const speed of SPEED_OPTIONS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "speed-option";
    btn.textContent = formatSpeedLabel(speed);
    btn.dataset.active = String(speed === selectedSpeed);
    btn.addEventListener("click", () => {
      selectedSpeed = speed;
      renderSpeedButtons();
      void saveSettings({ speed: selectedSpeed });
    });
    speedGrid.appendChild(btn);
  }
}

async function checkServerStatusAndVoices(
  targetUrl: string,
  explicitTest = false
): Promise<void> {
  statusBadge.dataset.status = "checking";
  statusLabel.textContent = "Testing";
  endpointMeta.textContent = targetUrl;

  try {
    const healthReq: HealthCheckMessage = {
      type: "GET_HEALTH",
      serverUrl: targetUrl,
    };
    const healthRes = (await ext.runtime.sendMessage(healthReq)) as
      | HealthCheckResponse
      | undefined;

    if (healthRes && healthRes.ok) {
      statusBadge.dataset.status = "online";
      statusLabel.textContent = explicitTest ? "Connected" : "Online";
      const g2pLabel = healthRes.phonemizer ? ` · ${healthRes.phonemizer}` : "";
      endpointMeta.textContent = `${healthRes.serverUrl} · ${healthRes.model}${g2pLabel}`;

      const voicesReq: VoicesRequestMessage = {
        type: "GET_VOICES",
        serverUrl: healthRes.serverUrl,
      };
      const voicesRes = (await ext.runtime.sendMessage(voicesReq)) as
        | VoicesResponse
        | undefined;
      if (voicesRes && Array.isArray(voicesRes.voices)) {
        renderVoices(voicesRes.voices);
      }
    } else {
      statusBadge.dataset.status = "offline";
      statusLabel.textContent = explicitTest ? "Failed" : "Offline";
      endpointMeta.textContent = `${targetUrl} · ${healthRes?.error ?? "unreachable"}`;
    }
  } catch {
    statusBadge.dataset.status = "offline";
    statusLabel.textContent = explicitTest ? "Failed" : "Offline";
    endpointMeta.textContent = `${targetUrl} · unreachable`;
  }
}

async function saveAndTestServerUrl(): Promise<void> {
  const normalized = normalizeServerUrl(serverUrlInput.value);
  currentServerUrl = normalized;
  serverUrlInput.value = normalized;
  await saveSettings({ serverUrl: normalized });
  await checkServerStatusAndVoices(normalized, true);
}

function isWebpageTab(tab: chrome.tabs.Tab): boolean {
  const url = tab.url ?? "";
  if (!url) {
    // With activeTab permission only, tab.url may be undefined on normal web tabs
    return true;
  }
  return /^https?:\/\//i.test(url) || /^file:\/\//i.test(url);
}

async function resolveTargetWebTab(): Promise<chrome.tabs.Tab | undefined> {
  const currentWinTabs = await ext.tabs.query({
    active: true,
    currentWindow: true,
  });
  const direct = currentWinTabs.find(
    (t) => t.id !== undefined && isWebpageTab(t)
  );
  if (direct) {
    return direct;
  }

  // Fallback on Firefox Android when popup/options runs in a separate view/tab
  const activeAcrossWindows = await ext.tabs.query({ active: true });
  const fallbackActive = activeAcrossWindows.find(
    (t) => t.id !== undefined && isWebpageTab(t)
  );
  if (fallbackActive) {
    return fallbackActive;
  }

  const allTabs = await ext.tabs.query({});
  const webTabs = allTabs.filter((t) => t.id !== undefined && isWebpageTab(t));
  webTabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  return webTabs[0];
}

async function triggerTabAction(message: TabMessage): Promise<void> {
  showActionFeedback("");
  try {
    const activeTab = await resolveTargetWebTab();
    if (!activeTab?.id) {
      showActionFeedback("No active webpage tab found.");
      return;
    }

    const res = (await ext.tabs.sendMessage(activeTab.id, message)) as
      | TabActionResponse
      | undefined;
    if (res && !res.ok) {
      showActionFeedback(res.error);
      return;
    }

    try {
      window.close();
    } catch {
      // Ignore on mobile sheets where window.close() is a no-op
    }
  } catch {
    showActionFeedback(
      "Reload the webpage tab once after installing TuiTTS, or open a regular http/https page."
    );
  }
}

function bindListenersImmediately(): void {
  renderVoices(FALLBACK_VOICES);
  renderSpeedButtons();

  saveServerBtn.addEventListener("click", () => {
    void saveAndTestServerUrl();
  });

  serverUrlInput.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void saveAndTestServerUrl();
    }
  });

  voiceSelect.addEventListener("change", () => {
    if (voiceSelect.value) {
      selectedVoice = voiceSelect.value;
      void saveSettings({ voice: selectedVoice });
    }
  });

  codeModeSelect.addEventListener("change", () => {
    if (isCodeBlockMode(codeModeSelect.value)) {
      selectedCodeMode = codeModeSelect.value;
      void saveSettings({ codeBlockMode: selectedCodeMode });
    }
  });

  refreshBtn.addEventListener("click", () => {
    void checkServerStatusAndVoices(currentServerUrl, false);
  });

  readSelectionBtn.addEventListener("click", () => {
    void triggerTabAction({ type: "POPUP_READ_SELECTION" });
  });

  readPageBtn.addEventListener("click", () => {
    void triggerTabAction({ type: "POPUP_READ_PAGE" });
  });
}

async function initPopup(): Promise<void> {
  bindListenersImmediately();

  try {
    const settings = await loadSettings();
    selectedVoice = settings.voice;
    selectedSpeed = settings.speed;
    selectedCodeMode = settings.codeBlockMode;
    currentServerUrl = settings.serverUrl;

    serverUrlInput.value = currentServerUrl;
    codeModeSelect.value = selectedCodeMode;
    renderVoices(FALLBACK_VOICES);
    renderSpeedButtons();
  } catch {
    serverUrlInput.value = DEFAULT_SERVER_URL;
  }

  await checkServerStatusAndVoices(currentServerUrl, false);
}

void initPopup();
