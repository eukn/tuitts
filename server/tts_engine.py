from __future__ import annotations

from collections import OrderedDict
import io
import logging
import re
import threading
from pathlib import Path

import numpy as np
import soundfile as sf
from kokoro_onnx import Kokoro

logger = logging.getLogger("tuitts.engine")

SERVER_DIR = Path(__file__).resolve().parent
DEFAULT_MODEL_PATH = SERVER_DIR / "models" / "kokoro-v1.0.onnx"
DEFAULT_VOICES_PATH = SERVER_DIR / "models" / "voices-v1.0.bin"
MAX_WAV_CACHE_ENTRIES = 64

VOICE_PREFIX_TO_LANG: dict[str, str] = {
    "a": "en-us",
    "b": "en-gb",
    "e": "es",
    "f": "fr-fr",
    "h": "hi",
    "i": "it",
    "j": "ja",
    "p": "pt-br",
    "z": "cmn",
}

SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?।！？;:])\s+|\n+")
WHITESPACE_RE = re.compile(r"\s+")


class TTSEngine:
    """Singleton wrapper around Kokoro-82M ONNX runtime."""

    def __init__(
        self,
        model_path: Path = DEFAULT_MODEL_PATH,
        voices_path: Path = DEFAULT_VOICES_PATH,
        max_cache_size: int = MAX_WAV_CACHE_ENTRIES,
    ) -> None:
        if not model_path.is_file():
            raise FileNotFoundError(
                f"Kokoro ONNX model not found at '{model_path}'. "
                "Download kokoro-v1.0.onnx into ./server/models/ before starting the server."
            )
        if not voices_path.is_file():
            raise FileNotFoundError(
                f"Kokoro voices file not found at '{voices_path}'. "
                "Download voices-v1.0.bin into ./server/models/ before starting the server."
            )

        logger.info("Loading Kokoro-82M model from %s", model_path)
        self._kokoro = Kokoro(str(model_path), str(voices_path))
        self._voices: list[str] = sorted(self._kokoro.get_voices())
        self._lock = threading.Lock()
        self._max_cache_size = max(0, max_cache_size)
        self._wav_cache: OrderedDict[tuple[str, str, float], bytes] = OrderedDict()
        self._cache_lock = threading.Lock()
        logger.info("Loaded Kokoro-82M with %d voices", len(self._voices))

    def get_voices(self) -> list[str]:
        return list(self._voices)

    def default_voice(self) -> str:
        for candidate in ("af_heart", "af_bella", "af_sarah"):
            if candidate in self._voices:
                return candidate
        return self._voices[0] if self._voices else "af_heart"

    @staticmethod
    def _resolve_lang(voice: str) -> str:
        prefix = voice[:1].lower() if voice else "a"
        return VOICE_PREFIX_TO_LANG.get(prefix, "en-us")

    @staticmethod
    def _split_text(text: str, max_chars: int = 360) -> list[str]:
        """Split text into sentence-aligned chunks safely under Kokoro's 510-phoneme limit."""
        raw_segments = [
            WHITESPACE_RE.sub(" ", seg).strip()
            for seg in SENTENCE_SPLIT_RE.split(text.strip())
        ]
        segments = [seg for seg in raw_segments if seg]

        chunks: list[str] = []
        current = ""

        for seg in segments:
            if len(seg) > max_chars:
                if current:
                    chunks.append(current)
                    current = ""
                words = seg.split(" ")
                sub = ""
                for word in words:
                    if not word:
                        continue
                    if len(word) > max_chars:
                        if sub:
                            chunks.append(sub)
                            sub = ""
                        for idx in range(0, len(word), max_chars):
                            chunks.append(word[idx : idx + max_chars])
                    elif not sub:
                        sub = word
                    elif len(sub) + 1 + len(word) <= max_chars:
                        sub = f"{sub} {word}"
                    else:
                        chunks.append(sub)
                        sub = word
                if sub:
                    current = sub
            elif not current:
                current = seg
            elif len(current) + 1 + len(seg) <= max_chars:
                current = f"{current} {seg}"
            else:
                chunks.append(current)
                current = seg

        if current:
            chunks.append(current)

        return chunks

    def synthesize(self, text: str, voice: str = "", speed: float = 1.0) -> io.BytesIO:
        """Synthesize text into an in-memory WAV io.BytesIO buffer."""
        cleaned = text.strip()
        if not cleaned:
            raise ValueError("Input text must not be empty.")

        if not (0.25 <= speed <= 4.0):
            raise ValueError("Speed must be between 0.25 and 4.0.")

        selected_voice = voice.strip() if voice else self.default_voice()
        if selected_voice not in self._voices:
            raise ValueError(
                f"Unknown voice '{selected_voice}'. Query GET /voices for valid IDs."
            )

        normalized_speed = round(float(speed), 3)
        cache_key = (cleaned, selected_voice, normalized_speed)

        if self._max_cache_size > 0:
            with self._cache_lock:
                cached_wav = self._wav_cache.get(cache_key)
                if cached_wav is not None:
                    self._wav_cache.move_to_end(cache_key)
                    return io.BytesIO(cached_wav)

        lang = self._resolve_lang(selected_voice)
        chunks = self._split_text(cleaned)
        if not chunks:
            raise ValueError("Input text contains no speakable content.")

        audio_parts: list[np.ndarray] = []
        sample_rate = 24000

        with self._lock:
            for chunk in chunks:
                try:
                    samples, sample_rate = self._kokoro.create(
                        text=chunk,
                        voice=selected_voice,
                        speed=normalized_speed,
                        lang=lang,
                    )
                except Exception:
                    if lang != "en-us":
                        samples, sample_rate = self._kokoro.create(
                            text=chunk,
                            voice=selected_voice,
                            speed=normalized_speed,
                            lang="en-us",
                        )
                    else:
                        raise

                if samples is not None and len(samples) > 0:
                    audio_parts.append(np.asarray(samples, dtype=np.float32))

        if not audio_parts:
            raise RuntimeError("TTS synthesis produced no audio samples.")

        if len(audio_parts) == 1:
            combined = audio_parts[0]
        else:
            pause = np.zeros(int(sample_rate * 0.06), dtype=np.float32)
            interleaved: list[np.ndarray] = []
            for idx, part in enumerate(audio_parts):
                if idx > 0:
                    interleaved.append(pause)
                interleaved.append(part)
            combined = np.concatenate(interleaved)

        wav_buffer = io.BytesIO()
        sf.write(wav_buffer, combined, sample_rate, format="WAV", subtype="PCM_16")
        wav_bytes = wav_buffer.getvalue()

        if self._max_cache_size > 0:
            with self._cache_lock:
                self._wav_cache[cache_key] = wav_bytes
                self._wav_cache.move_to_end(cache_key)
                while len(self._wav_cache) > self._max_cache_size:
                    self._wav_cache.popitem(last=False)

        return io.BytesIO(wav_bytes)


_engine_singleton: TTSEngine | None = None
_singleton_lock = threading.Lock()


def get_tts_engine() -> TTSEngine:
    """Return the process-wide TTSEngine singleton, initializing it once."""
    global _engine_singleton
    if _engine_singleton is None:
        with _singleton_lock:
            if _engine_singleton is None:
                _engine_singleton = TTSEngine()
    return _engine_singleton
