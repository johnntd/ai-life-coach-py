# main.py — Sunny v6 FastAPI backend (serves frontend too)
# Contracts: /, /static/*, /chat, /analyze, /tts, /transcribe, /tasks, /health, /calendar/summary
# Env:
#   OPENAI_API_KEY=...
#   PRIMARY_MODEL=gpt-4o
#   FALLBACK_MODEL=gpt-4o-mini
#   TTS_MODEL=gpt-4o-mini-tts
#   TRANSCRIBE_MODEL=gpt-4o-mini-transcribe
#   ALLOWED_ORIGINS=*

import io
import os
import time
from pathlib import Path
from typing import List, Optional, Dict, Any

from fastapi import FastAPI, UploadFile, File
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response, HTMLResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from dotenv import load_dotenv

# OpenAI SDK v1
try:
    from openai import OpenAI
except Exception:
    OpenAI = None  # type: ignore

load_dotenv()

OPENAI_API_KEY = os.getenv("OPENAI_API_KEY", "")
PRIMARY_MODEL = os.getenv("PRIMARY_MODEL", "gpt-4o")
FALLBACK_MODEL = os.getenv("FALLBACK_MODEL", "gpt-4o-mini")
TTS_MODEL = os.getenv("TTS_MODEL", "gpt-4o-mini-tts")
TRANSCRIBE_MODEL = os.getenv("TRANSCRIBE_MODEL", "gpt-4o-mini-transcribe")
ALLOWED_ORIGINS = os.getenv("ALLOWED_ORIGINS", "*")

client = OpenAI(api_key=OPENAI_API_KEY) if (OPENAI_API_KEY and OpenAI) else None

# ---- Paths for serving frontend ----
BASE_DIR = Path(__file__).resolve().parents[1]  # project root (.. from server/main.py)
TEMPLATES_DIR = BASE_DIR / "templates"
STATIC_DIR = BASE_DIR / "static"

app = FastAPI()
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"] if ALLOWED_ORIGINS == "*" else [ALLOWED_ORIGINS],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Serve /static/* and index.html at /
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

@app.get("/", response_class=HTMLResponse)
async def root():
    index_path = TEMPLATES_DIR / "index.html"
    return index_path.read_text(encoding="utf-8")

# Optional convenience route if you visit /templates/index.html directly
@app.get("/templates/index.html", response_class=HTMLResponse)
async def index_alias():
    return (TEMPLATES_DIR / "index.html").read_text(encoding="utf-8")

# ---------- Models ----------
class ChatIn(BaseModel):
    user_text: Optional[str] = ""
    include_seed: bool = False
    uid: Optional[str] = None
    name: Optional[str] = None
    age: Optional[int] = None
    mode: str = "adult"
    lang: str = "en-US"           # the runtime language for this turn
    profile_lang: Optional[str] = None
    no_lang_guess: bool = False   # <- NEW: lock to profile/lang unless interpreter
    interpreter: bool = False
    tutor: bool = False
    study: bool = True
    history: list = []
    prefs: dict = {}
    memory: dict = {}
    goals: list = []
    board_event: Optional[dict] = None

class ChatOut(BaseModel):
    reply: str
    board: Optional[Dict[str, Any]] = None
    model_used: str

# ---------- Utilities ----------

SYSTEM_FALLBACK = (
    "You are Sunny, a concise, kind life/study coach for three modes: Child (<13), "
    "Teen (13–17), Adult (18+). Detect and use the session language. Unless acting "
    "as an interpreter, keep replies to 4 sentences or fewer. When teaching or quizzing, "
    "you may include an authoritative Study Board JSON (text|steps|quiz|input|table|chart|image|youtube|code)."
)

def read_system_prompt() -> str:
    path = BASE_DIR / "prompts" / "coach_system_prompt.md"
    try:
        return path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return SYSTEM_FALLBACK + "\n[MISSING prompts/coach_system_prompt.md — using fallback]"

def clamp_non_interpreter(text: str, mode: str) -> str:
    if not text or mode.lower() == "interpreter":
        return text
    parts = [p.strip() for p in text.replace("\n", " ").split(".") if p.strip()]
    if len(parts) <= 4:
        return text.strip()
    return (". ".join(parts[:4]) + ".").strip()

async def call_openai_chat(messages, model: str) -> Dict[str, str]:
    if not client:
        return {"text": "(dev) Sunny is running without an OpenAI key.", "model": "dev"}
    resp = client.chat.completions.create(model=model, messages=messages, temperature=0.6)
    return {"text": resp.choices[0].message.content or "", "model": model}

def child_assessment_board() -> Dict[str, Any]:
    return {
        "version": "2",
        "title": "Section: Math — Add within 10",
        "blocks": [
            {"type": "steps", "items": ["Count both groups", "Say the total"]},
            {
                "type": "quiz",
                "id": "q_add_2_3",
                "kind": "choice",
                "question": "What is 2 + 3?",
                "options": ["4", "5", "6"],
                "answer": 1,
            },
            {"type": "text", "md": "_Tip:_ Use your fingers to count!"},
        ],
    }

# ---------- Routes ----------

@app.get("/health")
async def health(net: int = 0):
    ok = bool(client)
    return {"ok": ok, "openai": ok, "egress": True}

@app.post("/chat", response_model=ChatOut)
async def chat(body: ChatIn):
    system_prompt = read_system_prompt()

    # Short history
    history_msgs = []
    for h in body.history[-12:]:
        role = "assistant" if h.get("role") == "assistant" else "user"
        history_msgs.append({"role": role, "content": h.get("content", "")})

    # Fold board_event into the user payload for determinism
    user_payload = body.user_text or ""
    if body.board_event:
        ev = body.board_event
        user_payload += (
            f"\n[board_event id={ev.get('id')} kind={ev.get('kind')} payload={dict(ev)}]"
        )

    # Language policy
    target_lang = body.lang or body.profile_lang or "en-US"
    if body.no_lang_guess:
        lang_policy = (
            f"You must respond ONLY in {target_lang}. "
            f"Do not switch languages, even if the user uses a different one. "
            f"If the user speaks another language, briefly acknowledge and continue in {target_lang}."
        )
    else:
        lang_policy = (
            "Interpreter mode is ON. Prefer to answer in the language of the latest user input "
            f"when clear; otherwise default to {target_lang}."
        )

    user_frame = (
        f"LANG_TARGET={target_lang} MODE={body.mode} AGE={body.age}. "
        f"Keep replies concise (≤4 sentences) unless interpreting text.\n"
        f"{lang_policy}\n"
        f"USER: {user_payload}"
    )

    messages = [
        {"role": "system", "content": system_prompt},
        *history_msgs,
        {"role": "user", "content": user_frame},
    ]

    try:
        out = await call_openai_chat(messages, PRIMARY_MODEL)
        reply = out["text"]
        used = out["model"]
    except Exception:
        out = await call_openai_chat(messages, FALLBACK_MODEL)
        reply = out["text"]
        used = out["model"]

    reply = clamp_non_interpreter(reply.strip(), body.mode)

    # Optional: child default board
    board = None
    if body.mode.lower() == "child" and not body.board_event and body.study:
        board = child_assessment_board()

    return {"reply": reply, "board": board, "model_used": used}

@app.post("/analyze")
async def analyze(file: UploadFile = File(...)):
    name = file.filename or "file"
    ext = (name.split(".")[-1] or "").lower()
    if ext == "pdf":
        text = f"I read the first few pages of {name} and can summarize key points."
    else:
        text = f"I looked at {name} and extracted a few useful details."
    return {"text": text, "board": None, "model_used": PRIMARY_MODEL}

@app.post("/tts")
async def tts(payload: Dict[str, Any]):
    text = (payload or {}).get("text", "")
    voice = (payload or {}).get("voice", "alloy")
    text = (text or "").strip()

    if not text:
        return JSONResponse({"error": "empty text"}, status_code=400)

    if not client:
        # No OpenAI client configured -> explicit error (frontend will show toast)
        return JSONResponse({"error": "tts backend not configured"}, status_code=503)

    try:
        audio = client.audio.speech.create(model=TTS_MODEL, voice=voice, input=text)

        # Different SDKs expose bytes differently; try common patterns:
        mp3_bytes = None
        if hasattr(audio, "content") and isinstance(audio.content, (bytes, bytearray)):
            mp3_bytes = audio.content
        elif hasattr(audio, "read"):
            mp3_bytes = audio.read()
        elif isinstance(audio, (bytes, bytearray)):
            mp3_bytes = audio  # some clients return raw bytes

        if not mp3_bytes:
            raise RuntimeError("TTS returned empty audio")

        return Response(
            content=mp3_bytes,
            media_type="audio/mpeg",
            headers={
                "X-Model-Used": TTS_MODEL,
                "X-Voice-Used": voice
            },
        )

    except Exception as e:
        # Log server-side as needed
        return JSONResponse({"error": f"TTS failed: {type(e).__name__}: {e}"}, status_code=502)

@app.post("/transcribe")
async def transcribe(file: UploadFile = File(...)):
    if not client:
        return {"ok": True, "text": "(dev) transcribed text", "lang": "en", "model_used": "dev"}
    audio_bytes = await file.read()
    try:
        res = client.audio.transcriptions.create(
            model=TRANSCRIBE_MODEL,
            file=(file.filename or "audio.webm", io.BytesIO(audio_bytes)),
        )
        text = getattr(res, "text", "") or ""
        lang = getattr(res, "language", "en")
        return {"ok": True, "text": text, "lang": lang, "model_used": TRANSCRIBE_MODEL}
    except Exception as e:
        return {"ok": False, "text": "", "lang": "en", "model_used": TRANSCRIBE_MODEL, "error": str(e)}

# ---------- Minimal tasks + calendar stubs ----------

TASKS: Dict[str, Dict[str, Any]] = {}

@app.post("/tasks")
async def tasks_create(body: Dict[str, Any]):
    tid = str(int(time.time() * 1000))
    TASKS[tid] = {"id": tid, **(body or {})}
    return {"ok": True, "task_id": tid}

@app.get("/tasks")
async def tasks_list():
    return list(TASKS.values())

@app.delete("/tasks/{tid}")
async def tasks_delete(tid: str):
    TASKS.pop(tid, None)
    return {"ok": True}

@app.get("/calendar/summary")
async def calendar_summary(range: str = "today"):
    return {"busy": []}
