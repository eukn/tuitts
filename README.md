# TuiTTS

A lightweight, clean-room local Text-to-Speech (TTS) Chrome Manifest V3 extension powered by **Kokoro-82M** (`kokoro-onnx`) running on a local Python FastAPI server.

All speech synthesis runs 100% locally on `127.0.0.1:8880` with zero cloud APIs or external telemetry.

---

## Features

- **100% Offline Neural TTS**: Backed by Kokoro-82M via ONNX Runtime, supporting multi-accent voices (`en-us`, `en-gb`, etc.) and sentence-chunked synthesis for long passages.
- **Shadow DOM Floating Pill Mini-Player**: Docked near the bottom-center of the viewport, fully draggable, and isolated inside a Shadow DOM so host webpage styles never leak.
- **Flat Tokyo Night Aesthetic**: Minimalist dark UI (`#1a1b26` / `#24283b` / `#292e42` / `#c0caf5` / `#7aa2f7` / `#bb9af7`) with hand-crafted inline SVGs.
- **Real-Time Web Audio Visualizer**: 5-bar frequency spectrum visualizer driven at 60fps by `AudioContext` + `AnalyserNode`, with instant pause, resume, speed cycling (`1.0x`, `1.25x`, `1.5x`, `2.0x`), and voice switching.
- **Zero Frontend Bloat**: Built in strict TypeScript with `esbuild` in milliseconds—no React, Tailwind, or Webpack.

---

## Architecture

```text
[Webpage: Selected Text / Context Menu]
        │
        ▼
[Content Script (TS)] ──► Isolated Shadow DOM Floating Pill UI
        │
        │ chrome.runtime.sendMessage({ type: "SYNTHESIZE", text, voice, speed })
        ▼
[Background Service Worker (TS)] ──► Proxies local HTTP fetch (avoids page CORS/CSP)
        │
        │ POST http://127.0.0.1:8880/tts
        ▼
[Local FastAPI Server + kokoro-onnx] ──► Generates 16-bit PCM WAV bytes in memory
        │
        ▼
[Content Script: Web Audio API] ──► Decodes & plays audio + drives 5-bar AnalyserNode
```

---

## Project Structure

```text
tuitts/
├── server/
│   ├── main.py              # FastAPI server on 127.0.0.1:8880 (/health, /voices, /tts)
│   ├── tts_engine.py        # Singleton Kokoro-82M ONNX engine & text chunker
│   ├── requirements.txt     # Python backend dependencies
│   └── models/              # Place kokoro-v1.0.onnx and voices-v1.0.bin here
└── extension/
    ├── manifest.json        # Chrome Manifest V3 configuration
    ├── build.mjs            # Fast esbuild bundler -> ./extension/dist/
    ├── icons/               # Generated Tokyo Night extension icons
    └── src/
        ├── types/           # Strict TypeScript messaging & storage contracts
        ├── background/      # Service worker context menu & fetch proxy
        ├── content/         # Web Audio player & Shadow DOM Floating Pill UI
        └── popup/           # Server health monitor & default voice/speed popup
```

---

## Quick Start

### 1. Download Kokoro-82M ONNX Model Weights

Download `kokoro-v1.0.onnx` and `voices-v1.0.bin` into `./server/models/`:

```bash
mkdir -p server/models

curl -L -o server/models/kokoro-v1.0.onnx \
  https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx

curl -L -o server/models/voices-v1.0.bin \
  https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin
```

> **Note:** On Linux, ensure `espeak-ng` is installed on your system (`sudo dnf install espeak-ng` or `sudo apt install espeak-ng`) for phoneme conversion.

### 2. Start the Local Python TTS Server

```bash
cd server
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

uvicorn main:app --host 127.0.0.1 --port 8880
```

Verify the server is running:

```bash
curl http://127.0.0.1:8880/health
# {"status":"ok","model":"kokoro-82m"}
```

### 3. Build & Load the Chrome Extension

```bash
cd extension
npm install
npm run build
```

1. Open `chrome://extensions` in Google Chrome or Chromium.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the `extension/dist` directory.

---

## Usage

- **Text Selection**: Highlight text on any webpage to dock the Floating Pill Mini-Player at the bottom-center of the screen, then click **Play**.
- **Context Menu**: Highlight text, right-click, and select **Read with TuiTTS** to launch the mini-player and begin playback immediately.
- **Toolbar Popup**: Click the **TuiTTS** extension icon to check live server status (**Online** / **Offline**) and set your default voice and playback speed.

---

## Local API Reference

| Method | Endpoint  | Description |
| :----- | :-------- | :---------- |
| `GET`  | `/health` | Returns `{"status": "ok", "model": "kokoro-82m"}` when the model singleton is ready. |
| `GET`  | `/voices` | Returns a sorted JSON array of available Kokoro voice IDs (e.g., `["af_bella", "af_heart", ...]`). |
| `POST` | `/tts`    | Accepts `{"text": str, "voice": str, "speed": float}` and returns `audio/wav` bytes. |

---

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
