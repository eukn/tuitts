from __future__ import annotations

from contextlib import asynccontextmanager
from typing import AsyncIterator

import uvicorn
from fastapi import FastAPI, HTTPException, Response
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from tts_engine import get_tts_engine


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    # Eagerly initialize the singleton Kokoro-82M engine once at startup.
    get_tts_engine()
    yield


app = FastAPI(
    title="TuiTTS Local Server",
    description="Local Kokoro-82M ONNX Text-to-Speech backend for the TuiTTS Chrome Extension.",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)


class TTSRequest(BaseModel):
    text: str = Field(..., min_length=1, description="Text to synthesize into speech.")
    voice: str = Field(default="af_heart", description="Kokoro voice identifier.")
    speed: float = Field(default=1.0, ge=0.25, le=4.0, description="Playback speed multiplier.")


@app.get("/health")
def health() -> dict[str, str]:
    get_tts_engine()
    return {"status": "ok", "model": "kokoro-82m"}


@app.get("/voices")
def list_voices() -> list[str]:
    engine = get_tts_engine()
    return engine.get_voices()


@app.post("/tts")
def synthesize_speech(payload: TTSRequest) -> Response:
    engine = get_tts_engine()
    try:
        wav_buffer = engine.synthesize(
            text=payload.text,
            voice=payload.voice,
            speed=payload.speed,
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


if __name__ == "__main__":
    uvicorn.run("main:app", host="127.0.0.1", port=8880, reload=False)
