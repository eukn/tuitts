from __future__ import annotations

import base64
from contextlib import asynccontextmanager
import os
from typing import Any, AsyncIterator

import uvicorn
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from tts_engine import get_tts_engine, load_server_env

load_server_env()

DEFAULT_SPEED_SCALE = 0.88


def resolve_effective_speed(requested_speed: float) -> float:
    raw_scale = os.getenv("TUITTS_SPEED_SCALE", str(DEFAULT_SPEED_SCALE)).strip()
    try:
        scale = float(raw_scale)
        if scale <= 0:
            scale = DEFAULT_SPEED_SCALE
    except ValueError:
        scale = DEFAULT_SPEED_SCALE
    return max(0.5, min(2.0, requested_speed * scale))


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    # Eagerly initialize the singleton Kokoro-82M engine once at startup.
    get_tts_engine()
    yield


app = FastAPI(
    title="TuiTTS Local Server",
    description="Local Kokoro-82M ONNX Text-to-Speech backend for the TuiTTS Browser Extension.",
    version="1.1.3",
    lifespan=lifespan,
)

# Allow Chrome (chrome-extension://*), Firefox Desktop & Android (moz-extension://*), and direct HTTP(S) clients
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_origin_regex=r"^(chrome-extension|moz-extension|https?)://.*",
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)


@app.middleware("http")
async def allow_private_network_access(request: Request, call_next: Any) -> Response:
    response: Response = await call_next(request)
    if request.headers.get("access-control-request-private-network") == "true":
        response.headers["Access-Control-Allow-Private-Network"] = "true"
    return response


class TTSRequest(BaseModel):
    text: str = Field(..., min_length=1, description="Text to synthesize into speech.")
    voice: str = Field(default="af_heart", description="Kokoro voice identifier.")
    speed: float = Field(default=1.0, ge=0.25, le=4.0, description="Playback speed multiplier.")


@app.get("/health")
def health() -> dict[str, str]:
    engine = get_tts_engine()
    return {
        "status": "ok",
        "model": "kokoro-82m",
        "phonemizer": engine.phonemizer,
    }


@app.get("/voices")
def list_voices() -> list[str]:
    engine = get_tts_engine()
    return engine.get_voices()


@app.post("/tts")
def synthesize_speech(payload: TTSRequest) -> Response:
    engine = get_tts_engine()
    effective_speed = resolve_effective_speed(payload.speed)
    try:
        wav_buffer = engine.synthesize(
            text=payload.text,
            voice=payload.voice,
            speed=effective_speed,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=500,
            detail=f"Speech synthesis failed: {exc}",
        ) from exc

    return Response(
        content=wav_buffer.getvalue(),
        media_type="audio/wav",
        headers={
            "Cache-Control": "no-store",
            "Content-Disposition": 'inline; filename="tuitts.wav"',
        },
    )


@app.post("/tts/timed")
def synthesize_speech_timed(payload: TTSRequest) -> dict[str, Any]:
    engine = get_tts_engine()
    effective_speed = resolve_effective_speed(payload.speed)
    try:
        wav_bytes, words = engine.synthesize_timed(
            text=payload.text,
            voice=payload.voice,
            speed=effective_speed,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=500,
            detail=f"Timed speech synthesis failed: {exc}",
        ) from exc

    return {
        "audio_b64": base64.b64encode(wav_bytes).decode("ascii"),
        "words": words,
    }


if __name__ == "__main__":
    load_server_env()
    bind_host = os.getenv("TUITTS_HOST", "127.0.0.1").strip() or "127.0.0.1"
    raw_port = os.getenv("TUITTS_PORT", "8880").strip()
    try:
        bind_port = int(raw_port)
    except ValueError:
        bind_port = 8880
    uvicorn.run("main:app", host=bind_host, port=bind_port, reload=False)
