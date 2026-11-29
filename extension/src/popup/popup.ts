import {
  FALLBACK_VOICES,
  SPEED_OPTIONS,
  formatSpeedLabel,
  loadSettings,
  saveSettings,
  type HealthCheckMessage,
  type HealthCheckResponse,
  type PlaybackSpeed,
  type VoicesRequestMessage,
  type VoicesResponse,
} from "../types/messages";

const statusBadge = document.getElementById("status-badge") as HTMLDivElement;
const statusLabel = document.getElementById("status-label") as HTMLSpanElement;
const endpointMeta = document.getElementById("endpoint-meta") as HTMLDivElement;
const refreshBtn = document.getElementById("refresh-btn") as HTMLButtonElement;
const voiceSelect = document.getElementById(
  "voice-select"
) as HTMLSelectElement;
const speedGrid = document.getElementById("speed-grid") as HTMLDivElement;

let selectedVoice = "af_heart";
let selectedSpeed: PlaybackSpeed = 1.0;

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

async function checkServerStatusAndVoices(): Promise<void> {
  statusBadge.dataset.status = "checking";
  statusLabel.textContent = "Checking";

  try {
    const healthReq: HealthCheckMessage = { type: "GET_HEALTH" };
    const healthRes = (await chrome.runtime.sendMessage(healthReq)) as
      | HealthCheckResponse
      | undefined;

    if (healthRes && healthRes.ok) {
      statusBadge.dataset.status = "online";
      statusLabel.textContent = "Online";
      endpointMeta.textContent = `127.0.0.1:8880 · ${healthRes.model}`;

      const voicesReq: VoicesRequestMessage = { type: "GET_VOICES" };
      const voicesRes = (await chrome.runtime.sendMessage(voicesReq)) as
        | VoicesResponse
        | undefined;
      if (voicesRes && Array.isArray(voicesRes.voices)) {
        renderVoices(voicesRes.voices);
      }
    } else {
      statusBadge.dataset.status = "offline";
      statusLabel.textContent = "Offline";
      endpointMeta.textContent = "127.0.0.1:8880 · unreachable";
    }
  } catch {
    statusBadge.dataset.status = "offline";
    statusLabel.textContent = "Offline";
    endpointMeta.textContent = "127.0.0.1:8880 · unreachable";
  }
}

async function initPopup(): Promise<void> {
  const settings = await loadSettings();
  selectedVoice = settings.voice;
  selectedSpeed = settings.speed;

  renderVoices(FALLBACK_VOICES);
  renderSpeedButtons();

  voiceSelect.addEventListener("change", () => {
    if (voiceSelect.value) {
      selectedVoice = voiceSelect.value;
      void saveSettings({ voice: selectedVoice });
    }
  });

  refreshBtn.addEventListener("click", () => {
    void checkServerStatusAndVoices();
  });

  await checkServerStatusAndVoices();
}

void initPopup();
