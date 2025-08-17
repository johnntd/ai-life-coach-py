"""
Sunny backend – FastAPI
"""

# =========================
# Standard & third-party
# =========================
import os
import base64
import mimetypes
from io import BytesIO
from pathlib import Path

from dotenv import load_dotenv
from fastapi import FastAPI, Request, UploadFile, File, Form, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import (
    JSONResponse, StreamingResponse, HTMLResponse, PlainTextResponse, FileResponse, Response
)
from fastapi.staticfiles import StaticFiles
import httpx

try:
    from PyPDF2 import PdfReader
    HAVE_PDF = True
except Exception:
    HAVE_PDF = False

try:
    from PIL import Image  # noqa: F401  (kept for future use)
    HAVE_PIL = True
except Exception:
    HAVE_PIL = False

from openai import OpenAI
import asyncio

# =========================
# Bootstrap / Config
# =========================
load_dotenv()

PRIMARY_MODEL    = os.getenv("PRIMARY_MODEL", "gpt-5-2025-08-07")
FALLBACK_MODEL   = os.getenv("FALLBACK_MODEL", "gpt-4o")
TTS_MODEL        = os.getenv("TTS_MODEL", "gpt-4o-mini-tts")
TTS_VOICE        = os.getenv("TTS_VOICE", "alloy")
TRANSCRIBE_MODEL = os.getenv("TRANSCRIBE_MODEL", "gpt-4o-mini-transcribe")
CORS_ALLOWED     = os.getenv("ALLOWED_ORIGINS", "*").split(",")

BASE_DIR     = Path(__file__).resolve().parents[1]
STATIC_DIR   = BASE_DIR / "static"
TEMPLATE_DIR = BASE_DIR / "templates"
INDEX_FILE   = TEMPLATE_DIR / "index.html"

print(f"[boot] INDEX_FILE: {INDEX_FILE} exists={INDEX_FILE.exists()}")
print(f"[boot] STATIC_DIR: {STATIC_DIR} exists={STATIC_DIR.exists()}")

# =========================
# App (single instance)
# =========================
app = FastAPI(title="Sunny Backend", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ALLOWED,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

# OpenAI client (env-based)
oai = OpenAI(timeout=30.0)

# =========================
# Health / Diagnostics
# =========================
@app.get("/health")
async def health(net: int = 0):
    """
    Basic health check. Add ?net=1 to test outbound internet/OpenAI.
    """
    info = {"ok": True, "status": "healthy"}
    if net:
        info["net"] = {"env_key_present": bool(os.getenv("OPENAI_API_KEY"))}
        try:
            async with httpx.AsyncClient(timeout=5) as client:
                r1 = await client.get("https://example.com")
            info["net"]["example.com"] = r1.status_code
        except Exception as e:
            info["net"]["example.com"] = f"error: {type(e).__name__}: {e}"

        try:
            headers = {"Authorization": f"Bearer {os.getenv('OPENAI_API_KEY','')}"}
            async with httpx.AsyncClient(timeout=8) as client:
                r2 = await client.get("https://api.openai.com/v1/models", headers=headers)
            info["net"]["openai_models"] = {"status": r2.status_code, "ok": r2.status_code < 400}
        except Exception as e:
            info["net"]["openai_models"] = f"error: {type(e).__name__}: {e}"
    return JSONResponse(info)

# =========================
# Root (serves your SPA)
# =========================
@app.get("/", response_class=HTMLResponse)
def root_page():
    if INDEX_FILE.exists():
        return FileResponse(str(INDEX_FILE))
    return HTMLResponse("<!doctype html><h1>Sunny backend is running.</h1>")

# =========================
# Prompts
# =========================
APP_DIR = Path(__file__).resolve().parent
PROMPTS_DIR = (APP_DIR / ".." / "prompts").resolve()
DEFAULT_PROMPT_FILE = (PROMPTS_DIR / "coach_system_prompt.md").resolve()

_prompt_cache = {"text": None, "mtime": None, "path": None}

def _resolve_prompt_path() -> Path:
    env_path = os.getenv("PROMPT_PATH")
    if env_path:
        return Path(env_path).resolve()
    ver = os.getenv("PROMPT_VERSION")
    if ver:
        return (PROMPTS_DIR / f"coach_system_prompt.v{ver}.md").resolve()
    return DEFAULT_PROMPT_FILE

def load_system_prompt() -> str:
    path = _resolve_prompt_path()
    try:
        st = path.stat()
    except FileNotFoundError:
        return ("You are Sunny, a warm, encouraging life coach and tutor. "
                "Be concise (1–3 sentences) and use Camera/Upload when helpful.")
    if (_prompt_cache["text"] is None
        or _prompt_cache["mtime"] != st.st_mtime
        or _prompt_cache["path"] != str(path)):
        text = path.read_text(encoding="utf-8")
        # strip optional front-matter
        if text.startswith("---"):
            end = text.find("\n---", 3)
            if end != -1:
                text = text[end+4:].lstrip()
        _prompt_cache.update({"text": text, "mtime": st.st_mtime, "path": str(path)})
        print(f"[prompt] Loaded: {path}")
    return _prompt_cache["text"]

def _first_name(name: str) -> str:
    """Return first token of a name, handling 'Last, First' too."""
    s = (name or "").strip()
    if not s:
        return "Friend"
    if "," in s:
        parts = [p.strip() for p in s.split(",") if p.strip()]
        if len(parts) >= 2:
            s = parts[1]  # 'Last, First' -> First
        else:
            s = parts[0]
    return s.split()[0]

# --- VI helpers ---
_VI_DIAC = "ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽềểễệọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ"

def detect_lang_from_text(text: str, session_lang: str = "en-US") -> str:
    t = (text or "").lower()
    if any(ch in t for ch in _VI_DIAC):
        return "vi-VN"
    for kw in ("chào", "em", "anh", "chị", "cảm ơn", "vui lòng"):
        if kw in t:
            return "vi-VN"
    return session_lang if session_lang in ("vi-VN", "en-US") else "en-US"

# =========================
# Seed greeting helpers (en/vi)
# =========================
def _vn_addr(age: int, sex: str) -> str:
    sex = (sex or "").lower().strip()
    if age is not None and age < 18:
        return "em"
    if sex == "m":
        return "anh"
    if sex == "f":
        return "chị"
    return "bạn"

def default_seed_line(name: str, age: int, mode: str, lang: str, sex: str = "unknown") -> str:
    """Two very short sentences, tutor-y for kids/teens, coach-y for adults. Uses first name only."""
    first = _first_name(name)
    lang = (lang or "en-US").lower()

    if lang == "vi-vn":
        you = _vn_addr(age or 0, sex)
        if (age or 0) < 13:
            return f"Chào {you} {first}! Mình cùng làm một trò học nhanh nhé? Em đang học gì để Sunny giúp."
        if (age or 0) < 18:
            return f"Chào {you} {first}! Mình kiểm tra nhanh rồi lập kế hoạch học ngắn nhé? Em muốn bắt đầu môn nào trước?"
        return f"Chào {you} {first}, mình là Sunny. Bạn muốn cải thiện điều gì nhất lúc này?"
    else:
        if (age or 0) < 13:
            return f"Hi, {first}! Want to try a quick learning game together? Tell me what you’re working on and I’ll help."
        if (age or 0) < 18:
            return f"Hey {first}, ready for a fast check-in and a mini study plan? Which class or topic first?"
        return f"Hi {first}, I’m Sunny. What’s one area you’d like to improve or feel stuck in right now?"

# =========================
# Prompt builder (with memory) def build_session_prompt
# =========================
def build_session_prompt(payload: dict) -> str:
    """Master prompt + per-session context."""
    base = load_system_prompt()
    bits = []
    if payload.get("name"): bits.append(f"User: {payload['name']}")
    if payload.get("age") is not None: bits.append(f"Age: {payload['age']}")
    if payload.get("mode"): bits.append(f"Mode: {payload['mode']}")
    if payload.get("objective"): bits.append(f"Objective: {payload['objective']}")
    if payload.get("lang"): bits.append(f"Preferred language: {payload['lang']}")
    if payload.get("sex"): bits.append(f"Sex: {payload['sex']}")  # m/f/unknown
    if payload.get("study"): bits.append("StudyMode: ON")
    if payload.get("interpreter"): bits.append("InterpreterMode: ON")
    if payload.get("tutor"): bits.append("TutorMode: ON")

    # Lightweight memory injection (client-provided)
    mem_summary = (payload.get("memory") or "").strip()
    goals = payload.get("goals") or []
    prefs = payload.get("prefs") or {}
    if mem_summary:
        bits.append("UserMemory: " + mem_summary[:1000])
    if goals:
        bits.append("UserGoals: " + "; ".join(map(str, goals))[:400])
    if prefs:
        kv = ", ".join(f"{k}:{str(v)}" for k, v in list(prefs.items())[:12])
        bits.append("UserPrefs: " + kv[:400])

    # Enforce first-name addressing explicitly
    first = _first_name(payload.get("name") or "Friend")
    bits.append(f"GreetingName: {first}")
    bits.append("Always greet and address the user by first name only, not the full name.")

    return f"{base}\n\n---\nSESSION CONTEXT\n" + "\n".join(bits) if bits else base
# =========================
# Utilities
# =========================
def clamp_two_sentences(text: str, max_chars: int = 240) -> str:
    """
    Keep at most two sentences and hard-cap characters to avoid long TTS/cost.
    """
    import re
    s = (text or "").strip()
    if not s:
        return s
    parts = re.split(r'(?<=[.!?])\s+', s)
    out = " ".join(parts[:2]).strip()
    if len(out) > max_chars:
        # cut on a word boundary if possible
        cut = out[:max_chars].rstrip()
        if " " in cut:
            cut = cut.rsplit(" ", 1)[0]
        out = cut + "…"
    return out


def compose_messages(payload: dict) -> list:
    """
    Build messages with:
      - concise bias,
      - history capped to last 8 turns (no history in interpreter mode),
      - ultra-short 'nudge' responses,
      - safe length cap on user_text.
    """
    sys = build_session_prompt(payload)

    messages = [
        {"role": "system", "content": sys},
        {"role": "system", "content": "Keep replies very concise: at most two short sentences, TTS-friendly."}
    ]

    # Strict interpreter mode: translate only the latest utterance, no history
    if payload.get("interpreter"):
        messages.append({
            "role": "system",
            "content": (
                "You are a LIVE English↔Vietnamese interpreter.\n"
                "Translate ONLY the user's most recent utterance.\n"
                "No preface, no emojis, no extra commentary. Preserve names/numbers."
            )
        })
    else:
        # Cap history to last 8 turns to control cost
        history_list = (payload.get("history") or [])[-8:]
        for turn in history_list:
            role = turn.get("sender")
            txt  = (turn.get("text") or "").strip()
            if not txt:
                continue
            messages.append({
                "role": "assistant" if role in ("coach", "assistant") else "user",
                "content": txt
            })

    # Gather input controls
    user_text    = (payload.get("user_text") or "").strip()
    if len(user_text) > 1200:  # safety cap on very long pastes
        user_text = user_text[:1200]

    include_seed = bool(payload.get("include_seed") or False)
    no_reply     = bool(payload.get("no_reply") or False)

    # Seed greeting (skip in interpreter mode)
    if include_seed and not payload.get("interpreter"):
        name_full = (payload.get("name") or "Friend").strip()
        first     = _first_name(name_full)
        age       = int(payload.get("age") or 18)
        lang      = (payload.get("lang") or "en-US")
        you       = _vn_addr(age, payload.get("sex") or "unknown")

        if lang.lower() == "vi-vn":
            style = "gia sư" if age < 18 else "huấn luyện"
            seed = (
                f"Mở đầu thật ngắn bằng “Chào {you} {first}!”. "
                f"Giữ {style}, 1–2 câu ngắn, tự nhiên, dễ đọc TTS. "
                f"Hỏi đúng 1 câu ngắn để bắt đầu. Không nhắc đến tuổi."
            )
        else:
            stance = "tutor-y" if age < 18 else "coach-y"
            seed = (
                f"Start with a brief 'Hi, {first}!'. "
                f"Keep it {stance}, 1–2 short sentences, TTS-friendly. "
                f"Ask exactly one short question. Do not mention age."
            )
        messages.append({"role": "user", "content": seed})

    # Ultra-compact nudge (skip in interpreter mode)
    elif no_reply and not user_text and not payload.get("interpreter"):
        messages.append({
            "role": "system",
            "content": "Nudge mode: respond with exactly ONE short sentence (≤15 words), no emojis, no list."
        })
        messages.append({
            "role": "user",
            "content": "The learner is quiet. Gently ask a single, specific next-step question."
        })

    # Normal turn: latest user text
    elif user_text:
        messages.append({"role": "user", "content": user_text})

    return messages

# =========================
# TTS – text-to-speech
# =========================
@app.post("/tts")
async def tts(request: Request):
    try:
        data = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON body")

    text = (data.get("text") or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="No text provided")

    # allow per-call voice override; default to env
    voice = (data.get("voice") or TTS_VOICE or "alloy").strip() or "alloy"

    # simple exponential backoff for transient network hiccups
    last_exc = None
    for attempt in range(3):  # 1 try + 2 retries
        try:
            with oai.audio.speech.with_streaming_response.create(
                model=TTS_MODEL,
                voice=voice,
                input=text,
            ) as resp:
                audio_bytes = resp.read()
            return Response(
    		content=audio_bytes,
    		media_type="audio/mpeg",
    		headers={"Cache-Control": "no-store"}
	    )
        except Exception as e:
            last_exc = e
            msg = str(e).lower()
            transient = any(k in msg for k in ("timeout", "connection", "temporar"))
            if attempt < 2 and transient:
                await asyncio.sleep(0.5 * (2 ** attempt))
                continue
            break

    print("TTS error:", repr(last_exc))
    return PlainTextResponse(f"TTS failed: {type(last_exc).__name__}: {last_exc}", status_code=500)

# =========================
# /chat – main conversation
# =========================
@app.post("/chat")
async def chat(request: Request):
    body = await request.json()
    name  = (body.get("name") or "Friend").strip()
    age   = int(body.get("age") or 18)
    mode  = body.get("mode") or ("child" if age < 13 else "teen" if age < 18 else "adult")
    session_lang = body.get("lang") or "en-US"
    sex   = (body.get("sex") or "").strip() or "unknown"
    study = bool(body.get("study") or False)
    interpreter = bool(body.get("interpreter") or False)
    tutor = bool(body.get("tutor") or False)

    # Carry client-provided memory (cheap: no server reads)
    memory_summary = (body.get("memory") or "").strip()
    goals = body.get("goals") or []
    prefs = body.get("prefs") or {}

    session_payload = {
        "name": name,
        "age": age,
        "mode": mode,
        "objective": body.get("objective") or "gentle warm-up assessment",
        "lang": session_lang,
        "sex": sex,
        "study": study,
        "interpreter": interpreter,
        "tutor": tutor,
        "history": body.get("history") or [],
        "user_text": body.get("user_text") or "",
        "include_seed": bool(body.get("include_seed") or False),
        "no_reply": bool(body.get("no_reply") or False),

        # memory blob (sent by client)
        "memory": memory_summary,
        "goals": goals,
        "prefs": prefs,
    }

    messages = compose_messages(session_payload)

    text = ""
    model_used = PRIMARY_MODEL

    try:
        resp = oai.chat.completions.create(
            model=PRIMARY_MODEL,
            messages=messages,
	    temperature=0.2 if interpreter else 1.0,
            max_tokens=220,
        )
        text = (resp.choices[0].message.content or "").strip()
    except Exception as e:
        print("[chat] primary failed; falling back:", repr(e))
        model_used = FALLBACK_MODEL
        try:
            resp = oai.chat.completions.create(
                model=FALLBACK_MODEL,
                messages=messages,
                max_tokens=220,
                temperature=0.2 if interpreter else 0.6
            )
            text = (resp.choices[0].message.content or "").strip()
        except Exception as e2:
            print("[chat] fallback failed:", repr(e2))
            text = ""

    if not text:
        text = default_seed_line(name=name, age=age, mode=mode, lang=session_lang, sex=sex)

    if not interpreter:
       text = clamp_two_sentences(text)
    lang = detect_lang_from_text(text, session_lang=session_lang)

    # ---- Heuristic memory extraction (cheap + simple) ----
    def extract_memory(user_text: str, reply_text: str):
        import re
        memo = {}
        s = " ".join([(user_text or ""), (reply_text or "")]).strip()

        # Name preference
        m = re.search(r'\b(call me|my name is)\s+([A-Za-z][A-Za-z\-]*)\b', s, re.I)
        if m: memo.setdefault("prefs", {})["name_pref"] = m.group(2)

        # Goals
        g = re.findall(r'\b(my goal(?:s)? (?:is|are)\s+[^.?!]+|I want to\s+[^.?!]+)', s, re.I)
        if g: memo["goals_add"] = [x.strip() for x in g][:3]

        # Language / Voice prefs
        if re.search(r'\b(vietnamese|vi\-vn)\b', s, re.I): memo.setdefault("prefs", {})["lang"] = "vi-VN"
        if re.search(r'\benglish|en\-us\b', s, re.I):      memo.setdefault("prefs", {})["lang"] = "en-US"
        if re.search(r'\b(no voice|text only|mute)\b', s, re.I): memo.setdefault("prefs", {})["voice"] = "off"
        if re.search(r'\bvoice on|read it|speak it\b', s, re.I): memo.setdefault("prefs", {})["voice"] = "on"

        # Subjects/interests
        subj = re.findall(r'\b(math|algebra|reading|writing|esl|english|history|physics|chemistry|coding|python)\b', s, re.I)
        if subj: memo.setdefault("prefs", {})["subjects"] = sorted(set(map(str.lower, subj)))[:6]

        # Very small rolling summary (concatenate & trim)
        summary_seed = (memory_summary or "").strip()
        if summary_seed or g or m or subj:
            combined = " ".join(filter(None, [
                summary_seed,
                "; ".join(memo.get("goals_add", []))
            ])).strip()
            if combined:
                memo["memory_summary"] = (combined[:1000])

        return memo

    user_text_raw = (body.get("user_text") or "").strip()
    memory_update = {}
    if user_text_raw:
        memory_update = extract_memory(user_text_raw, text)

    return JSONResponse({
        "text": text,
        "lang": lang,
        "profile": { "name": name, "age": age, "mode": mode },
        "model_used": model_used,
        "memory_update": memory_update or None
    })
# =========================
# /analyze – images/PDFs for tutoring
# =========================
@app.post("/analyze")
async def analyze_file(
    file: UploadFile = File(...),
    uid: str  = Form(""),
    name: str = Form("Friend"),
    age: int  = Form(18),
    mode: str = Form("adult"),
    prompt: str = Form("Please help me with this."),
    lang: str = Form("en-US"),
):
    mime = file.content_type or mimetypes.guess_type(file.filename)[0] or "application/octet-stream"
    data = await file.read()

    def sys_prompt(objective: str):
        return build_session_prompt({
            "name": name, "age": age, "mode": mode,
            "objective": objective, "lang": lang
        })

    def clamp2(s: str) -> str:
        return clamp_two_sentences(s or "")

    try:
        if mime.startswith("image/"):
            b64 = base64.b64encode(data).decode("ascii")
            data_url = f"data:{mime};base64,{b64}"
            messages = [
                {"role": "system", "content": sys_prompt("image/file tutoring")},
                {"role": "user", "content": [
                    {"type": "text", "text": prompt},
                    {"type": "image_url", "image_url": {"url": data_url}},
                ]},
            ]
            resp = oai.chat.completions.create(
                model=FALLBACK_MODEL,
                messages=messages,
                max_tokens=200,
                temperature=0.5,
            )
            text = (resp.choices[0].message.content or "").strip()
            return JSONResponse({"text": clamp2(text)})

        if mime == "application/pdf":
            if not HAVE_PDF:
                return JSONResponse({"text": "PDF reading isn’t available on this server. Please send a screenshot instead."})
            reader = PdfReader(BytesIO(data))
            pages = []
            for i, page in enumerate(reader.pages[:3]):
                try:
                    pages.append(page.extract_text() or "")
                except Exception:
                    pages.append("")
            excerpt = "\n\n---\n\n".join(pages).strip()[:6000]
            if not excerpt:
                return JSONResponse({"text": "I received the PDF but couldn’t read its text. Please send a screenshot of the page."})
            messages = [
                {"role": "system", "content": sys_prompt("document tutoring")},
                {"role": "user", "content": f"{prompt}\n\nDocument excerpt:\n{excerpt}"},
            ]
            resp = oai.chat.completions.create(
                model=FALLBACK_MODEL,
                messages=messages,
                max_tokens=220,
                temperature=0.5,
            )
            text = (resp.choices[0].message.content or "").strip()
            return JSONResponse({"text": clamp2(text)})

        return JSONResponse({"text": "I got the file. For best results, send an image (jpg/png) or a PDF."})

    except Exception as e:
        print("Analyze error:", e)
        return JSONResponse({"text": "I had trouble analyzing that. Can you try another photo or PDF?"})
