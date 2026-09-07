"""
MedScribe — Live medical transcription + clinical summary
=========================================================
1. WebSocket receives PCM16 16 kHz mono from the browser
2. Energy VAD chunks speech vs silence
3. Groq Whisper transcribes each speech segment (async workers)
4. Transcript text is streamed back live
5. POST /api/summarize sends full transcript to an LLM for structured extraction

Run:  uvicorn main:app --reload --port 8000
Open: http://localhost:8000
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
from pathlib import Path

from dotenv import load_dotenv
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from audio_utils import pcm16_to_wav_bytes
from schema import (
    EMPTY_SUMMARY,
    SYSTEM_PROMPT,
    build_user_prompt,
    CLEANUP_SYSTEM_PROMPT,
    build_cleanup_prompt,
    LABEL_SYSTEM_PROMPT,
    build_label_prompt,
)
from vad import EnergyVAD

load_dotenv()
logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
log = logging.getLogger("medscribe")

GROQ_API_KEY = os.getenv("GROQ_API_KEY", "").strip()
WHISPER_MODEL = os.getenv("GROQ_WHISPER_MODEL", "whisper-large-v3")
LLM_MODEL = os.getenv("GROQ_LLM_MODEL", "openai/gpt-oss-20b")
WORKERS = max(1, int(os.getenv("TRANSCRIBE_WORKERS", "2")))

_client = None


def get_client():
    global _client
    if _client is None:
        if not GROQ_API_KEY:
            raise RuntimeError(
                "GROQ_API_KEY is not set. Copy .env.example to .env and add your key "
                "from https://console.groq.com/keys"
            )
        from groq import Groq
        _client = Groq(api_key=GROQ_API_KEY)
    return _client


app = FastAPI(title="MedScribe")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

FRONTEND = (Path(__file__).resolve().parent.parent / "frontend").resolve()


@app.get("/api/health")
def health():
    return {
        "status": "ok",
        "groq_configured": bool(GROQ_API_KEY),
        "whisper": WHISPER_MODEL,
        "llm": LLM_MODEL,
    }


def _whisper_sync(wav: bytes, idx: int, language: str | None = None) -> str:
    client = get_client()
    kwargs = {
        "model": WHISPER_MODEL,
        "file": (f"chunk_{idx}.wav", wav),
        "response_format": "text",
    }
    # Omit language for auto-detect; never pass the literal string "auto".
    if language:
        kwargs["language"] = language
    result = client.audio.transcriptions.create(**kwargs)
    text = result if isinstance(result, str) else getattr(result, "text", str(result))
    return (text or "").strip()



from order_buffer import OrderedEmitBuffer


@app.websocket("/ws/transcribe")
async def ws_transcribe(ws: WebSocket):
    await ws.accept()
    lang_param = (ws.query_params.get("lang") or "auto").strip().lower()
    whisper_lang = None if lang_param in ("", "auto") else lang_param
    vad = EnergyVAD()
    chunk_id = 0
    segment_q: asyncio.Queue = asyncio.Queue(maxsize=32)
    result_q: asyncio.Queue = asyncio.Queue()
    order_buf = OrderedEmitBuffer(start=1)
    send_lock = asyncio.Lock()
    workers: list[asyncio.Task] = []

    async def send(msg: dict):
        async with send_lock:
            try:
                await ws.send_text(json.dumps(msg))
            except Exception:
                pass

    async def emitter():
        while True:
            item = await result_q.get()
            try:
                if item is None:
                    for msg in order_buf.flush_remaining():
                        await send(msg)
                    return
                for msg in order_buf.accept(item):
                    await send(msg)
            finally:
                result_q.task_done()

    async def worker(_wid: int):
        while True:
            job = await segment_q.get()
            try:
                if job is None:
                    return
                cid, audio = job
                await send({"type": "transcribing", "chunk": cid})
                wav = pcm16_to_wav_bytes(audio)
                try:
                    text = await asyncio.to_thread(_whisper_sync, wav, cid, whisper_lang)
                except Exception as exc:
                    log.exception("whisper failed")
                    await result_q.put({"type": "error", "message": str(exc), "chunk": cid})
                    continue
                if text:
                    await result_q.put({"type": "transcript", "text": text, "chunk": cid})
                else:
                    await result_q.put({"type": "chunk_skipped", "chunk": cid})
            finally:
                segment_q.task_done()

    emit_task = asyncio.create_task(emitter())
    for i in range(WORKERS):
        workers.append(asyncio.create_task(worker(i)))

    log.info("client connected")
    try:
        while True:
            message = await ws.receive()
            if message.get("type") == "websocket.disconnect":
                break

            if message.get("bytes") is not None:
                for ev in vad.push_audio(message["bytes"]):
                    if ev.kind == "segment_ready":
                        chunk_id += 1
                        await segment_q.put((chunk_id, ev.audio))

            elif message.get("text") is not None:
                try:
                    payload = json.loads(message["text"])
                except ValueError:
                    continue
                if payload.get("type") == "end":
                    flushed = vad.flush()
                    if flushed is not None:
                        chunk_id += 1
                        await segment_q.put((chunk_id, flushed.audio))
                    await segment_q.join()
                    for _ in workers:
                        await segment_q.put(None)
                    await asyncio.gather(*workers, return_exceptions=True)
                    workers.clear()
                    await result_q.put(None)
                    await emit_task
                    await send({"type": "ended"})
                    break
    except WebSocketDisconnect:
        log.info("client disconnected")
    except Exception:
        log.exception("ws crash")
    finally:
        for _ in workers:
            try:
                segment_q.put_nowait(None)
            except Exception:
                pass
        if workers:
            await asyncio.gather(*workers, return_exceptions=True)
        try:
            await result_q.put(None)
            await asyncio.wait_for(emit_task, timeout=2)
        except Exception:
            emit_task.cancel()
        try:
            await ws.close()
        except Exception:
            pass


class SummarizeRequest(BaseModel):
    transcript: str
    summary_language: str = "en"


@app.post("/api/summarize")
async def summarize(req: SummarizeRequest):
    transcript = (req.transcript or "").strip()
    if not transcript:
        return JSONResponse(status_code=400, content={"error": "Transcript is empty."})
    summary_language = (req.summary_language or "en").strip().lower() or "en"

    def call_llm() -> dict:
        client = get_client()
        completion = client.chat.completions.create(
            model=LLM_MODEL,
            temperature=0.2,
            response_format={"type": "json_object"},
            messages=[
                {"role": "system", "content": SYSTEM_PROMPT},
                {
                    "role": "user",
                    "content": build_user_prompt(transcript, summary_language=summary_language),
                },
            ],
        )
        return json.loads(completion.choices[0].message.content)

    try:
        data = await asyncio.to_thread(call_llm)
    except RuntimeError as exc:
        return JSONResponse(status_code=500, content={"error": str(exc)})
    except json.JSONDecodeError:
        return JSONResponse(status_code=502, content={"error": "Could not parse AI response."})
    except Exception as exc:
        log.exception("summarize failed")
        return JSONResponse(status_code=502, content={"error": str(exc)})

    merged = json.loads(json.dumps(EMPTY_SUMMARY))

    def deep_merge(base, incoming):
        for k, v in incoming.items():
            if k in base and isinstance(base[k], dict) and isinstance(v, dict):
                deep_merge(base[k], v)
            else:
                base[k] = v

    deep_merge(merged, data)
    return merged



class TextRequest(BaseModel):
    transcript: str
    summary_language: str = "en"


def _chat_text(system: str, user: str) -> str:
    client = get_client()
    completion = client.chat.completions.create(
        model=LLM_MODEL,
        temperature=0.1,
        messages=[
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ],
    )
    return (completion.choices[0].message.content or "").strip()


@app.post("/api/cleanup")
async def cleanup_transcript(req: TextRequest):
    """ASR clean-up pass — fix obvious recognition errors, no new clinical facts."""
    transcript = (req.transcript or "").strip()
    if not transcript:
        return JSONResponse(status_code=400, content={"error": "Transcript is empty."})
    try:
        cleaned = await asyncio.to_thread(
            _chat_text, CLEANUP_SYSTEM_PROMPT, build_cleanup_prompt(transcript)
        )
    except RuntimeError as exc:
        return JSONResponse(status_code=500, content={"error": str(exc)})
    except Exception as exc:
        log.exception("cleanup failed")
        return JSONResponse(status_code=502, content={"error": str(exc)})
    return {"transcript": cleaned}


@app.post("/api/label-speakers")
async def label_speakers(req: TextRequest):
    """Add [Doctor] / [Patient] labels to transcript turns."""
    transcript = (req.transcript or "").strip()
    if not transcript:
        return JSONResponse(status_code=400, content={"error": "Transcript is empty."})
    try:
        labeled = await asyncio.to_thread(
            _chat_text, LABEL_SYSTEM_PROMPT, build_label_prompt(transcript)
        )
    except RuntimeError as exc:
        return JSONResponse(status_code=500, content={"error": str(exc)})
    except Exception as exc:
        log.exception("label-speakers failed")
        return JSONResponse(status_code=502, content={"error": str(exc)})
    return {"transcript": labeled}


app.mount("/static", StaticFiles(directory=str(FRONTEND)), name="static")


@app.get("/")
def index():
    return FileResponse(str(FRONTEND / "index.html"))
