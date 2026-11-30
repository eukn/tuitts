# TuiTTS

A lightweight, clean-room local Text-to-Speech (TTS) browser extension for **Chrome**, **Firefox Desktop**, and **Firefox for Android (Iceraven / IronFox)**, backed by **Kokoro-82M** (`kokoro-onnx`) and **Misaki G2P** on a local Python FastAPI server.

All speech synthesis runs 100% on your own hardware with zero cloud APIs or external telemetry.

---

## Features

- **100% Local Neural TTS + Misaki G2P**: Powered by Kokoro-82M (`kokoro-onnx >= 0.6.0`) with local `misaki` English G2P (`en_core_web_sm` POS tagging for accurate heteronym pronunciation such as *"read"* present vs. past tense, US/UK voice auto-selection, and automatic `espeak-ng` fallback).
- **Real-Time Word-by-Word Highlighting**: 60fps audio-synced sentence and word highlights built on the native CSS Custom Highlight API (`CSS.highlights` + `Range`)—never wrapping or mutating host-page DOM nodes—with per-sentence cursor resets and self-healing bounded lookahead.
- **Instant Sentence Queue & Prefetching**: Splits long selections into concise sentences (`Intl.Segmenter` + regex fallback) so playback starts in `< 500ms`, prefetches 2 sentences ahead in the background, and caches synthesized audio in 64-entry server and client LRU caches.
- **Natural Pacing & Speed Calibration**: Server-side `TUITTS_SPEED_SCALE` (default `0.88`) tunes `1.0x` to a comfortable reading cadence alongside cancellable, speed-scaled inter-sentence breath pauses and Previous/Next sentence controls.
- **Smart Code-Block & Gibberish Handling**: Configurable **Code Blocks** behavior (`Announce "Code snippet."`, `Skip silently`, or `Read code normally`) across `<pre>`, `.hljs`, `.prism`, `.CodeMirror`, and `.monaco-editor`, plus symbol-density (`> 0.28`) gibberish filtering.
- **Desktop + Mobile (Tailscale / LAN) Ready**: Per-device `storage.local` **Server Address (IP/URL)** setting lets Desktop use `http://127.0.0.1:8880` while Firefox Android (Iceraven / IronFox) connects to your desktop over Tailscale (`http://100.x.y.z:8880`), complete with responsive touch controls and 1-tap **Read Selection** / **Read Page** actions.
- **Flat Tokyo Night Aesthetic & Zero Bloat**: Isolated Shadow DOM Floating Pill Mini-Player (`#1a1b26` / `#24283b` / `#292e42` / `#c0caf5` / `#7aa2f7` / `#bb9af7`) bundled in milliseconds with strict TypeScript + `esbuild`.

---

## Architecture

```text
[Webpage Selection / Context Menu / Popup "Read Page"]
        │
        ▼
[Content Script (TS)]
  ├── Extracts prose & code blocks (seenCodeBlocks + symbol-density filter)
  ├── Maps non-destructive DOM Ranges for CSS.highlights
  └── Queues sentences + prefetches 2 sentences ahead
        │
        │ ext.runtime.sendMessage({ type: "SYNTHESIZE", text, voice, speed, sessionId })
        ▼
[Background Worker (sw.ts)] ──► Proxies HTTP fetch to configured per-device Server URL
        │
        │ POST <serverUrl>/tts/timed
        ▼
[Local FastAPI Server + Misaki G2P + kokoro-onnx]
  └── Returns Base64 16-bit PCM WAV + word-level timestamps [{"word", "start", "end"}]
        │
        ▼
[Content Script: Web Audio API (60fps RAF)]
  └── Plays AudioBuffer + drives 5-bar AnalyserNode + syncs ::highlight(tuitts-word)
```

---

## Project Structure

```text
tuitts/
├── server/
│   ├── main.py                # FastAPI server (/health, /voices, /tts, /tts/timed)
│   ├── tts_engine.py          # Singleton Kokoro-82M engine, Misaki G2P, & timed word aligner
│   ├── .env.example           # Host, port, speed calibration, and phonemizer configuration
│   ├── requirements.txt       # Python backend dependencies
│   └── models/                # Place kokoro-v1.0.onnx (v1.1) and voices-v1.0.bin here
└── extension/
    ├── manifest.chrome.json   # Chrome / Chromium Manifest V3
    ├── manifest.firefox.json  # Firefox Desktop & Android Manifest V3 (gecko + gecko_android)
    ├── build.mjs              # Multi-target esbuild bundler & zero-dependency PKZIP packager
    ├── icons/                 # Generated Tokyo Night extension icons
    └── src/
        ├── utils/ext.ts       # Cross-browser browser/chrome WebExtension API shim
        ├── types/messages.ts  # Strict TypeScript messaging, URL normalizer, & storage helpers
        ├── background/sw.ts   # Context menu, per-session AbortController, & fetch proxy
        ├── content/
        │   ├── audio.ts       # Web Audio API playback, pause/resume, & 5-band spectrum sampler
        │   ├── splitter.ts    # Intl.Segmenter sentence chunker & gibberish heuristic
        │   ├── highlighter.ts # CSS Custom Highlight API mapper & self-healing word aligner
        │   ├── queue.ts       # Lookahead prefetch queue, LRU cache, & inter-sentence pacing
        │   ├── index.ts       # Selection/touch listeners & tab action handlers
        │   └── ui/            # Isolated Shadow DOM Tokyo Night Floating Pill Mini-Player
        └── popup/             # Server URL config, Read Selection/Page, voice/speed/code settings
```

---

## Quick Start

### 1. Download Kokoro-82M ONNX Model Weights (`model-files-v1.1`)

Download `kokoro-v1.0.onnx` from `model-files-v1.1` (which includes the `duration` output required for real-time word timestamps) and `voices-v1.0.bin` into `./server/models/`:

```bash
mkdir -p server/models

curl -L -o server/models/kokoro-v1.0.onnx \
  https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1/kokoro-v1.0.onnx

curl -L -o server/models/voices-v1.0.bin \
  https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1/voices-v1.0.bin
```

> **Note:** On Linux, ensure `espeak-ng` is installed (`sudo dnf install espeak-ng` or `sudo apt install espeak-ng`) for OOV fallback and non-English voices.

### 2. Configure & Start the Python TTS Server

```bash
cd server
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

# Optional: Install Misaki English G2P + spaCy model for heteronym disambiguation
pip install addict num2words "spacy>=3.8,<3.9" torch transformers misaki
python -m spacy download en_core_web_sm

# Optional: Customize bind host/port or speed calibration
cp -n .env.example .env

python main.py
```

#### Server Environment Variables (`server/.env`)

| Variable | Default | Description |
| :--- | :--- | :--- |
| `TUITTS_HOST` | `127.0.0.1` | Bind address (`127.0.0.1` for local desktop, or `0.0.0.0` / Tailscale `100.x.y.z` for mobile access). |
| `TUITTS_PORT` | `8880` | HTTP listen port. |
| `TUITTS_SPEED_SCALE` | `0.88` | Multiplies requested UI speed (`1.0x` → `0.88x` Kokoro speed, clamped to `[0.5, 2.0]`) for natural pacing. |
| `TUITTS_PHONEMIZER` | `auto` | `auto` (uses `misaki` if available, else `espeak`), `misaki`, or `espeak`. |

Verify the server is running:

```bash
curl http://127.0.0.1:8880/health
# {"status":"ok","model":"kokoro-82m","phonemizer":"misaki"}
```

---

### 3. Build & Load the Browser Extension

```bash
cd extension
npm install
npm run build             # Builds both dist/chrome/ and dist/firefox/
npm run package:firefox   # Packages dist/tuitts-firefox.zip for Firefox Android
```

#### Google Chrome / Chromium
1. Navigate to `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `extension/dist/chrome`.

#### Firefox Desktop (`140+`)
1. Navigate to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and select `extension/dist/firefox/manifest.json`.

#### Firefox for Android (`Iceraven` / `IronFox`)
1. On your server machine, set `TUITTS_HOST=0.0.0.0` (or your Tailscale IP) in `server/.env` and allow `tailscale0` through your firewall if needed (`sudo firewall-cmd --zone=trusted --add-interface=tailscale0`).
2. Copy `extension/dist/tuitts-firefox.zip` to your Android phone.
3. In **Iceraven** / **IronFox**:
   - Open `about:config` and set `xpinstall.signatures.required` to `false`.
   - Go to **Settings → About** and tap the browser logo **5 times** to unlock debug options.
   - Return to **Settings → Install extension from file** and select `tuitts-firefox.zip`.
4. Open **Extensions → TuiTTS**, enter your desktop's Tailscale address in **Server Address (IP/URL)** (e.g. `http://100.x.y.z:8880`), and tap **Save & Test** until the badge shows **Connected**.

---

## Usage

- **Selection Pill**: Highlight text on any desktop or mobile webpage to dock the Floating Pill Mini-Player near the bottom-center of the screen, then click/tap **Play**.
- **Popup Quick Actions**: Open the **TuiTTS** popup and tap **Read Selection** or **Read Page** (extracts the page's `<article>` / `<main>` content automatically).
- **Context Menu (Desktop)**: Highlight text, right-click, and select **Read with TuiTTS** for instant playback.
- **Mini-Player Controls**: Previous Sentence, Play/Pause, Next Sentence, Speed cycle (`1.0x`, `1.25x`, `1.5x`, `2.0x`), Voice selector, and Close.

---

## Local API Reference

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/health` | Returns `{"status": "ok", "model": "kokoro-82m", "phonemizer": "misaki" \| "espeak"}`. |
| `GET` | `/voices` | Returns a sorted JSON array of available Kokoro voice IDs. |
| `POST` | `/tts` | Accepts `{"text": str, "voice": str, "speed": float}` and returns raw `audio/wav` bytes. |
| `POST` | `/tts/timed` | Accepts `{"text": str, "voice": str, "speed": float}` and returns `{"audio_b64": str, "words": [{"word": str, "start": float, "end": float}, ...]}`. |

---

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
