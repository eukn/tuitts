from __future__ import annotations

from collections import OrderedDict
from difflib import SequenceMatcher
import io
import logging
import os
import re
import threading
from pathlib import Path
from typing import Any, TypedDict

import numpy as np
import phonemizer
import soundfile as sf
from kokoro_onnx import Kokoro

try:
    from kokoro_onnx.tokenizer import _espeak_lock
except ImportError:
    _espeak_lock = threading.Lock()

logger = logging.getLogger("tuitts.engine")

SERVER_DIR = Path(__file__).resolve().parent
DEFAULT_ENV_PATH = SERVER_DIR / ".env"
DEFAULT_MODEL_PATH = SERVER_DIR / "models" / "kokoro-v1.0.onnx"
DEFAULT_VOICES_PATH = SERVER_DIR / "models" / "voices-v1.0.bin"
MAX_CACHE_ENTRIES = 64

VALID_PHONEMIZERS = {"auto", "misaki", "espeak"}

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
WORD_TOKEN_RE = re.compile(r"\S+")
STRIP_EDGE_PUNCT_RE = re.compile(r"^[^\w]+|[^\w]+$", re.UNICODE)
NON_SPOKEN_PHONEMES = frozenset(" .,!?;:—–-\"'“”‘’()[]{}…❓")


class WordTimingDict(TypedDict):
    word: str
    start: float
    end: float


def load_server_env(env_path: Path = DEFAULT_ENV_PATH) -> None:
    """Minimal stdlib .env loader; explicit environment variables take precedence."""
    if not env_path.is_file():
        return

    try:
        content = env_path.read_text(encoding="utf-8")
    except OSError as exc:
        logger.warning("Could not read %s: %s", env_path, exc)
        return

    for raw_line in content.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue

        key, raw_val = line.split("=", 1)
        key = key.strip()
        if not key:
            continue

        val = raw_val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        else:
            comment_idx = val.find("#")
            if comment_idx != -1:
                val = val[:comment_idx].strip()

        os.environ.setdefault(key, val)


def _extract_speakable_words(text: str) -> list[str]:
    words: list[str] = []
    for match in WORD_TOKEN_RE.finditer(text):
        raw = match.group(0)
        if not any(ch.isalnum() for ch in raw):
            continue
        cleaned = STRIP_EDGE_PUNCT_RE.sub("", raw) or raw
        words.append(cleaned)
    return words


def _interpolate_spans_to_timings(
    word_spans: list[tuple[str, int, int]],
    src_str: str,
    spoken_flat: list[Any],
    time_offset: float,
) -> list[WordTimingDict]:
    """Map word character spans in `src_str` onto `spoken_flat` Timing entries."""
    if not word_spans or not spoken_flat:
        return []

    tgt_str = "".join(t.phoneme for t in spoken_flat)
    if not tgt_str:
        return []

    n_tgt = len(spoken_flat)

    # Exact 1-to-1 phoneme character stream match
    if src_str == tgt_str:
        return [
            {
                "word": word,
                "start": round(float(spoken_flat[c0].start) + time_offset, 4),
                "end": round(float(spoken_flat[c1 - 1].end) + time_offset, 4),
            }
            for word, c0, c1 in word_spans
            if 0 <= c0 < c1 <= n_tgt
        ]

    blocks = SequenceMatcher(None, src_str, tgt_str, autojunk=False).get_matching_blocks()
    anchors: list[tuple[int, int]] = [(0, 0)]
    for a, b, size in blocks:
        if size > 0:
            if a > anchors[-1][0] or b > anchors[-1][1]:
                anchors.append((a, b))
            anchors.append((a + size, b + size))
    if anchors[-1] != (len(src_str), len(tgt_str)):
        anchors.append((len(src_str), len(tgt_str)))

    def map_pos(src_idx: int) -> int:
        for idx in range(len(anchors) - 1):
            s0, t0 = anchors[idx]
            s1, t1 = anchors[idx + 1]
            if s0 <= src_idx <= s1:
                if s1 == s0:
                    return t0
                ratio = (src_idx - s0) / (s1 - s0)
                return int(round(t0 + ratio * (t1 - t0)))
        return len(tgt_str)

    aligned: list[WordTimingDict] = []
    for word, c0, c1 in word_spans:
        t0 = min(max(0, map_pos(c0)), n_tgt - 1)
        t1 = min(max(t0 + 1, map_pos(c1)), n_tgt)
        aligned.append(
            {
                "word": word,
                "start": round(float(spoken_flat[t0].start) + time_offset, 4),
                "end": round(float(spoken_flat[t1 - 1].end) + time_offset, 4),
            }
        )
    return aligned


def _align_misaki_tokens_to_timings(
    mtokens: list[Any],
    phoneme_timings: list[Any],
    vocab: Any,
    time_offset: float = 0.0,
) -> list[WordTimingDict]:
    """
    Map misaki MToken(text, whitespace, phonemes) objects onto kokoro-onnx
    Timing(phoneme, start, end) entries, preserving original English word text.
    """
    if not mtokens or not phoneme_timings:
        return []

    spoken_flat = [t for t in phoneme_timings if t.phoneme not in NON_SPOKEN_PHONEMES]
    if not spoken_flat:
        return []

    # Group contiguous non-whitespace MTokens (e.g. "yesterday" + "." or "$" + "50")
    groups: list[list[Any]] = []
    current_group: list[Any] = []
    for tk in mtokens:
        current_group.append(tk)
        if getattr(tk, "whitespace", ""):
            groups.append(current_group)
            current_group = []
    if current_group:
        groups.append(current_group)

    src_parts: list[str] = []
    word_spans: list[tuple[str, int, int]] = []
    cursor = 0

    for grp in groups:
        raw_text = "".join(getattr(tk, "text", "") for tk in grp).strip()
        raw_ph = "".join((getattr(tk, "phonemes", None) or "") for tk in grp)
        spoken_chars = "".join(
            ch
            for ch in raw_ph
            if (not vocab or ch in vocab) and ch not in NON_SPOKEN_PHONEMES
        )

        if not spoken_chars:
            continue

        start_idx = cursor
        end_idx = cursor + len(spoken_chars)
        src_parts.append(spoken_chars)
        cursor = end_idx

        if any(ch.isalnum() for ch in raw_text):
            clean_word = STRIP_EDGE_PUNCT_RE.sub("", raw_text) or raw_text
            word_spans.append((clean_word, start_idx, end_idx))

    if not word_spans:
        return []

    return _interpolate_spans_to_timings(
        word_spans=word_spans,
        src_str="".join(src_parts),
        spoken_flat=spoken_flat,
        time_offset=time_offset,
    )


def _align_espeak_timings_to_words(
    text: str,
    phoneme_timings: list[Any],
    tokenizer: Any,
    lang: str,
    time_offset: float = 0.0,
) -> list[WordTimingDict]:
    """
    Align kokoro-onnx espeak phoneme-level Timing(phoneme, start, end) entries
    to orthographic words in `text`.
    """
    if not phoneme_timings:
        return []

    words = _extract_speakable_words(text)
    if not words:
        return []

    runs: list[list[Any]] = []
    current_run: list[Any] = []
    for item in phoneme_timings:
        ph = item.phoneme
        if ph == " ":
            if current_run:
                runs.append(current_run)
                current_run = []
        elif ph not in NON_SPOKEN_PHONEMES:
            current_run.append(item)
    if current_run:
        runs.append(current_run)

    if not runs:
        return []

    has_digits = any(any(ch.isdigit() for ch in w) for w in words)
    if len(runs) == len(words) and not has_digits:
        return [
            {
                "word": word,
                "start": round(float(run[0].start) + time_offset, 4),
                "end": round(float(run[-1].end) + time_offset, 4),
            }
            for word, run in zip(words, runs)
        ]

    spoken_flat = [t for run in runs for t in run]
    if not spoken_flat:
        return []

    with _espeak_lock:
        try:
            batch_ph = phonemizer.phonemize(
                words,
                language=lang,
                preserve_punctuation=False,
                with_stress=True,
            )
        except Exception:
            batch_ph = phonemizer.phonemize(
                words,
                language="en-us",
                preserve_punctuation=False,
                with_stress=True,
            )

    if isinstance(batch_ph, str):
        batch_ph = [batch_ph]

    vocab = getattr(tokenizer, "vocab", {})
    src_parts: list[str] = []
    word_spans: list[tuple[str, int, int]] = []
    cursor = 0

    for word, wp in zip(words, batch_ph):
        filtered = "".join(
            ch
            for ch in wp
            if (not vocab or ch in vocab) and ch not in NON_SPOKEN_PHONEMES
        )
        if not filtered:
            filtered = "?"
        word_spans.append((word, cursor, cursor + len(filtered)))
        src_parts.append(filtered)
        cursor += len(filtered)

    return _interpolate_spans_to_timings(
        word_spans=word_spans,
        src_str="".join(src_parts),
        spoken_flat=spoken_flat,
        time_offset=time_offset,
    )


class MisakiEnglishAdapter:
    """Thread-safe wrapper around misaki.en.G2P (US & GB) with EspeakFallback."""

    def __init__(self) -> None:
        import spacy
        from misaki import en as misaki_en

        if not spacy.util.is_package("en_core_web_sm"):
            raise RuntimeError(
                "spaCy model 'en_core_web_sm' is not installed in the Python environment."
            )

        self._misaki_en = misaki_en
        self._espeak_fallback_cls: Any = None
        try:
            from misaki import espeak as misaki_espeak

            self._espeak_fallback_cls = getattr(misaki_espeak, "EspeakFallback", None)
        except Exception as exc:
            logger.warning("misaki.espeak.EspeakFallback unavailable (%s); continuing without OOV espeak fallback.", exc)

        self._g2p_lock = threading.Lock()
        with self._g2p_lock, _espeak_lock:
            self._instances: dict[bool, Any] = {
                False: self._build_g2p_unlocked(british=False),
            }

    def _build_g2p_unlocked(self, british: bool) -> Any:
        fallback_fn: Any = None
        if self._espeak_fallback_cls is not None:
            try:
                fallback_fn = self._espeak_fallback_cls(british=british)
            except Exception as exc:
                logger.warning(
                    "Failed to initialize EspeakFallback(british=%s): %s",
                    british,
                    exc,
                )

        # Avoid triggering FallbackNetwork HuggingFace BART downloads when offline
        if fallback_fn is None:
            fallback_fn = lambda _token: (None, None)

        return self._misaki_en.G2P(
            trf=False,
            british=british,
            fallback=fallback_fn,
        )

    def _get_g2p_unlocked(self, british: bool) -> Any:
        inst = self._instances.get(british)
        if inst is None:
            inst = self._build_g2p_unlocked(british=british)
            self._instances[british] = inst
        return inst

    def phonemize(self, text: str, british: bool = False) -> tuple[str, list[Any]]:
        with self._g2p_lock, _espeak_lock:
            g2p = self._get_g2p_unlocked(british=british)
            phonemes_str, tokens = g2p(text)
            return phonemes_str, list(tokens)


class TTSEngine:
    """Singleton wrapper around Kokoro-82M ONNX runtime with misaki / espeak G2P."""

    def __init__(
        self,
        model_path: Path = DEFAULT_MODEL_PATH,
        voices_path: Path = DEFAULT_VOICES_PATH,
        max_cache_size: int = MAX_CACHE_ENTRIES,
        phonemizer_mode: str | None = None,
    ) -> None:
        load_server_env()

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

        # Separate LRU caches for timed and untimed synthesis, keyed with active phonemizer
        self._timed_cache: OrderedDict[
            tuple[str, str, float, str], tuple[bytes, list[WordTimingDict]]
        ] = OrderedDict()
        self._wav_cache: OrderedDict[tuple[str, str, float, str], bytes] = OrderedDict()
        self._cache_lock = threading.Lock()

        self._misaki: MisakiEnglishAdapter | None = None
        self.phonemizer: str = self._init_phonemizer(phonemizer_mode)

        logger.info(
            "Loaded Kokoro-82M (%d voices, has_timings=%s, phonemizer=%s)",
            len(self._voices),
            getattr(self._kokoro, "has_timings", False),
            self.phonemizer,
        )

    def _init_phonemizer(self, override_mode: str | None) -> str:
        raw_pref = (
            override_mode
            if override_mode is not None
            else os.getenv("TUITTS_PHONEMIZER", "auto")
        )
        pref = raw_pref.strip().lower() or "auto"
        if pref not in VALID_PHONEMIZERS:
            logger.warning(
                "Unsupported TUITTS_PHONEMIZER='%s' (options: auto, misaki, espeak). Defaulting to 'auto'.",
                pref,
            )
            pref = "auto"

        if pref == "espeak":
            logger.info("Using built-in espeak phonemizer (TUITTS_PHONEMIZER=espeak)")
            return "espeak"

        try:
            self._misaki = MisakiEnglishAdapter()
            logger.info("Initialized local misaki English G2P phonemizer")
            return "misaki"
        except Exception as exc:
            logger.warning(
                "misaki phonemizer unavailable (%s); falling back cleanly to espeak.",
                exc,
            )
            self._misaki = None
            return "espeak"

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

    def _should_use_misaki(self, voice: str) -> bool:
        prefix = voice[:1].lower() if voice else "a"
        return self.phonemizer == "misaki" and self._misaki is not None and prefix in ("a", "b")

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

    def _validate_request(self, text: str, voice: str, speed: float) -> tuple[str, str, float]:
        cleaned = text.strip()
        if not cleaned:
            raise ValueError("Input text must not be empty.")

        if not (0.5 <= speed <= 2.0):
            if not (0.25 <= speed <= 4.0):
                raise ValueError("Speed must be between 0.25 and 4.0.")
            speed = min(2.0, max(0.5, speed))

        selected_voice = voice.strip() if voice else self.default_voice()
        if selected_voice not in self._voices:
            raise ValueError(
                f"Unknown voice '{selected_voice}'. Query GET /voices for valid IDs."
            )

        return cleaned, selected_voice, round(float(speed), 3)

    def synthesize_timed(
        self,
        text: str,
        voice: str = "",
        speed: float = 1.0,
    ) -> tuple[bytes, list[WordTimingDict]]:
        """
        Synthesize speech with word-level timestamps using Kokoro.create_timed().
        Supports both misaki (mapping MTokens back to English words) and espeak.
        """
        cleaned, selected_voice, normalized_speed = self._validate_request(
            text, voice, speed
        )
        use_misaki = self._should_use_misaki(selected_voice)
        effective_phonemizer = "misaki" if use_misaki else "espeak"
        cache_key = (cleaned, selected_voice, normalized_speed, effective_phonemizer)

        if self._max_cache_size > 0:
            with self._cache_lock:
                cached_entry = self._timed_cache.get(cache_key)
                if cached_entry is not None:
                    self._timed_cache.move_to_end(cache_key)
                    cached_wav, cached_words = cached_entry
                    return cached_wav, [dict(w) for w in cached_words]  # type: ignore[misc]

        lang = self._resolve_lang(selected_voice)
        british = selected_voice[:1].lower() == "b"
        chunks = self._split_text(cleaned)
        if not chunks:
            raise ValueError("Input text contains no speakable content.")

        supports_timed = bool(
            hasattr(self._kokoro, "create_timed")
            and getattr(self._kokoro, "has_timings", False)
        )
        vocab = getattr(getattr(self._kokoro, "tokenizer", None), "vocab", {})

        audio_parts: list[np.ndarray] = []
        word_timings: list[WordTimingDict] = []
        sample_rate = 24000
        cumulative_samples = 0
        pause_seconds = 0.06
        timings_failed = False

        with self._lock:
            for idx, chunk in enumerate(chunks):
                if idx > 0 and audio_parts:
                    pause_samples = int(sample_rate * pause_seconds)
                    audio_parts.append(np.zeros(pause_samples, dtype=np.float32))
                    cumulative_samples += pause_samples

                chunk_timings: list[Any] = []
                mtokens: list[Any] | None = None
                chunk_used_misaki = False

                if use_misaki and self._misaki is not None:
                    try:
                        misaki_ph, mtokens = self._misaki.phonemize(
                            chunk, british=british
                        )
                        known_ph = "".join(c for c in misaki_ph if not vocab or c in vocab).strip()
                        if known_ph:
                            chunk_used_misaki = True
                    except Exception as exc:
                        logger.warning(
                            "misaki phonemization failed for chunk (%s); falling back to espeak.",
                            exc,
                        )
                        chunk_used_misaki = False

                if chunk_used_misaki:
                    if supports_timed and not timings_failed:
                        try:
                            samples, sample_rate, chunk_timings = (
                                self._kokoro.create_timed(
                                    misaki_ph,
                                    voice=selected_voice,
                                    speed=normalized_speed,
                                    lang=lang,
                                    is_phonemes=True,
                                )
                            )
                        except Exception:
                            timings_failed = True
                            word_timings.clear()
                            samples, sample_rate = self._kokoro.create(
                                misaki_ph,
                                voice=selected_voice,
                                speed=normalized_speed,
                                lang=lang,
                                is_phonemes=True,
                            )
                    else:
                        samples, sample_rate = self._kokoro.create(
                            misaki_ph,
                            voice=selected_voice,
                            speed=normalized_speed,
                            lang=lang,
                            is_phonemes=True,
                        )
                else:
                    effective_lang = lang
                    if supports_timed and not timings_failed:
                        try:
                            samples, sample_rate, chunk_timings = (
                                self._kokoro.create_timed(
                                    text=chunk,
                                    voice=selected_voice,
                                    speed=normalized_speed,
                                    lang=effective_lang,
                                )
                            )
                        except Exception:
                            if effective_lang != "en-us":
                                try:
                                    effective_lang = "en-us"
                                    samples, sample_rate, chunk_timings = (
                                        self._kokoro.create_timed(
                                            text=chunk,
                                            voice=selected_voice,
                                            speed=normalized_speed,
                                            lang="en-us",
                                        )
                                    )
                                except Exception:
                                    timings_failed = True
                                    word_timings.clear()
                                    samples, sample_rate = self._kokoro.create(
                                        text=chunk,
                                        voice=selected_voice,
                                        speed=normalized_speed,
                                        lang="en-us",
                                    )
                            else:
                                timings_failed = True
                                word_timings.clear()
                                samples, sample_rate = self._kokoro.create(
                                    text=chunk,
                                    voice=selected_voice,
                                    speed=normalized_speed,
                                    lang=effective_lang,
                                )
                    else:
                        try:
                            samples, sample_rate = self._kokoro.create(
                                text=chunk,
                                voice=selected_voice,
                                speed=normalized_speed,
                                lang=effective_lang,
                            )
                        except Exception:
                            if effective_lang != "en-us":
                                effective_lang = "en-us"
                                samples, sample_rate = self._kokoro.create(
                                    text=chunk,
                                    voice=selected_voice,
                                    speed=normalized_speed,
                                    lang="en-us",
                                )
                            else:
                                raise

                if samples is not None and len(samples) > 0:
                    arr = np.asarray(samples, dtype=np.float32)
                    if supports_timed and not timings_failed and chunk_timings:
                        offset_sec = cumulative_samples / float(sample_rate)
                        if chunk_used_misaki and mtokens is not None:
                            word_timings.extend(
                                _align_misaki_tokens_to_timings(
                                    mtokens=mtokens,
                                    phoneme_timings=chunk_timings,
                                    vocab=vocab,
                                    time_offset=offset_sec,
                                )
                            )
                        else:
                            word_timings.extend(
                                _align_espeak_timings_to_words(
                                    text=chunk,
                                    phoneme_timings=chunk_timings,
                                    tokenizer=getattr(self._kokoro, "tokenizer", None),
                                    lang=lang,
                                    time_offset=offset_sec,
                                )
                            )
                    audio_parts.append(arr)
                    cumulative_samples += len(arr)

        if not audio_parts:
            raise RuntimeError("TTS synthesis produced no audio samples.")

        combined = (
            audio_parts[0]
            if len(audio_parts) == 1
            else np.concatenate(audio_parts)
        )

        wav_buffer = io.BytesIO()
        sf.write(wav_buffer, combined, sample_rate, format="WAV", subtype="PCM_16")
        wav_bytes = wav_buffer.getvalue()

        if self._max_cache_size > 0:
            with self._cache_lock:
                self._timed_cache[cache_key] = (wav_bytes, list(word_timings))
                self._timed_cache.move_to_end(cache_key)
                while len(self._timed_cache) > self._max_cache_size:
                    self._timed_cache.popitem(last=False)

                self._wav_cache[cache_key] = wav_bytes
                self._wav_cache.move_to_end(cache_key)
                while len(self._wav_cache) > self._max_cache_size:
                    self._wav_cache.popitem(last=False)

        return wav_bytes, word_timings

    def synthesize(self, text: str, voice: str = "", speed: float = 1.0) -> io.BytesIO:
        """
        Synthesize text into an in-memory WAV io.BytesIO buffer.
        Uses misaki -> kokoro.create(phonemes, ..., is_phonemes=True) when active.
        """
        cleaned, selected_voice, normalized_speed = self._validate_request(
            text, voice, speed
        )
        use_misaki = self._should_use_misaki(selected_voice)
        effective_phonemizer = "misaki" if use_misaki else "espeak"
        cache_key = (cleaned, selected_voice, normalized_speed, effective_phonemizer)

        if self._max_cache_size > 0:
            with self._cache_lock:
                cached_wav = self._wav_cache.get(cache_key)
                if cached_wav is not None:
                    self._wav_cache.move_to_end(cache_key)
                    return io.BytesIO(cached_wav)

        lang = self._resolve_lang(selected_voice)
        british = selected_voice[:1].lower() == "b"
        chunks = self._split_text(cleaned)
        if not chunks:
            raise ValueError("Input text contains no speakable content.")

        vocab = getattr(getattr(self._kokoro, "tokenizer", None), "vocab", {})
        audio_parts: list[np.ndarray] = []
        sample_rate = 24000

        with self._lock:
            for chunk in chunks:
                chunk_used_misaki = False
                misaki_ph = ""
                if use_misaki and self._misaki is not None:
                    try:
                        misaki_ph, _ = self._misaki.phonemize(chunk, british=british)
                        if "".join(c for c in misaki_ph if not vocab or c in vocab).strip():
                            chunk_used_misaki = True
                    except Exception as exc:
                        logger.warning(
                            "misaki phonemization failed (%s); falling back to espeak.",
                            exc,
                        )

                if chunk_used_misaki:
                    samples, sample_rate = self._kokoro.create(
                        misaki_ph,
                        voice=selected_voice,
                        speed=normalized_speed,
                        lang=lang,
                        is_phonemes=True,
                    )
                else:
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
