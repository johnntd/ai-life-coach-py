# server/main.py — Sunny app with detailed logging & diagnostics
import os, io, re, json, random, base64, time, logging, hashlib, unicodedata, tempfile, subprocess, shutil
import urllib.request, urllib.error
from typing import Any, Dict, List, Optional, Tuple, DefaultDict
from collections import defaultdict
from pathlib import Path
from string import Template
from datetime import datetime, timezone

from fastapi import FastAPI, UploadFile, File, Request, Form
from fastapi.responses import FileResponse, Response, JSONResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from fastapi import HTTPException
import requests  # ← needed for /rt/ephemeral
# ---------- Logging setup ----------
LOG_LEVEL = os.getenv("LOG_LEVEL", "INFO").upper()
logging.basicConfig(
    level=LOG_LEVEL,
    format="%(asctime)s | %(levelname)-8s | %(name)s | %(message)s",
)
log = logging.getLogger("sunny")

# add right after imports
try:
    from dotenv import load_dotenv; load_dotenv()
except Exception:
    pass

# ---------- Environment / Model names ----------
PRIMARY_MODEL     = os.getenv("PRIMARY_MODEL", "gpt-4o")
FALLBACK_MODEL    = os.getenv("FALLBACK_MODEL", "gpt-4o-mini")
TTS_MODEL         = os.getenv("TTS_MODEL", "gpt-4o-mini-tts")    # set to "tts-1" if you prefer
TRANSCRIBE_MODEL  = os.getenv("TRANSCRIBE_MODEL", "gpt-4o-mini-transcribe")
ALLOWED_ORIGINS   = os.getenv("ALLOWED_ORIGINS", "*")
CHAT_TEMPERATURE  = float(os.getenv("CHAT_TEMPERATURE", "0.4"))  # stable default

# NEW: Realtime config (model + default voice)
REALTIME_MODEL    = os.getenv("REALTIME_MODEL", "gpt-4o-realtime-preview-2024-12-17")
REALTIME_VOICE    = os.getenv("REALTIME_VOICE", "alloy")
OPENAI_REALTIME_SESS_URL = "https://api.openai.com/v1/realtime/sessions"

def _mask(s: Optional[str]) -> str:
    if not s: return ""
    s = str(s)
    return ("*" * max(0, len(s) - 4)) + s[-4:]

# Optional OpenAI client (safe fallback when unavailable)
try:
    from openai import OpenAI
    client = OpenAI(api_key=os.getenv("OPENAI_API_KEY"))
    log.info("OpenAI client: OK (key=%s)", _mask(os.getenv("OPENAI_API_KEY")))
except Exception as e:
    client = None
    log.warning("OpenAI client: NOT available (%s)", e)

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"] if ALLOWED_ORIGINS == "*" else [ALLOWED_ORIGINS],
    allow_methods=["*"],
    allow_headers=["*"],
    allow_credentials=True,
)

# ---- Path setup & static mounts ----
BASE_DIR      = Path(__file__).resolve().parent.parent
TEMPLATES_DIR = BASE_DIR / "templates"
STATIC_DIR    = BASE_DIR / "static"
INDEX_FILE    = TEMPLATES_DIR / "index.html"

# Serve /static/... from ./static
if not STATIC_DIR.exists():
    log.error("STATIC_DIR missing: %s", STATIC_DIR)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

# ---------- Prompt loader (templated, hot-reloading) ----------
PROMPTS_DIR   = BASE_DIR / "prompts"
COACH_PROMPT  = PROMPTS_DIR / "coach_system_prompt.md"
_PROMPT_CACHE = {"mtime": None, "text": ""}

def _load_coach_prompt_raw() -> str:
    """Read prompts/coach_system_prompt.md with hot reload."""
    try:
        if COACH_PROMPT.exists():
            mtime = COACH_PROMPT.stat().st_mtime
            if _PROMPT_CACHE["mtime"] != mtime:
                _PROMPT_CACHE["text"] = COACH_PROMPT.read_text(encoding="utf-8")
                _PROMPT_CACHE["mtime"] = mtime
                log.info("Loaded coach_system_prompt.md (chars=%d)", len(_PROMPT_CACHE["text"]))
            return _PROMPT_CACHE["text"]
    except Exception as e:
        log.warning("Failed reading %s: %s", COACH_PROMPT, e)

    # Fallback if file missing
    return (
        "You are Sunny, a concise multi-age study/life coach.\n"
        "- Reply only in the user's selected language unless Interpreter mode is ON.\n"
        "- Prefer short, clear replies. For kids, use simple language.\n"
        "- When Study Mode is ON, keep lessons stepwise and use visuals via the Study Board.\n"
        "- ${LANG_POLICY}\n"
        "- ${STUDY_GUARD}\n"
        "- Keep non-interpreter replies concise (≤4 sentences).\n"
    )

def render_coach_prompt(vars: Dict[str, str]) -> str:
    raw = _load_coach_prompt_raw()
    try:
        return Template(raw).safe_substitute(vars)
    except Exception as e:
        log.warning("Template substitute failed: %s", e)
        return raw  # best-effort fallback

# ---------- Startup diagnostics ----------
@app.on_event("startup")
async def on_startup():
    log.info("========== Sunny server starting ==========")
    log.info("Base dir      : %s", BASE_DIR)
    log.info("Templates dir : %s (exists=%s)", TEMPLATES_DIR, TEMPLATES_DIR.exists())
    log.info("Static dir    : %s (exists=%s)", STATIC_DIR, STATIC_DIR.exists())
    log.info("Index file    : %s (exists=%s)", INDEX_FILE, INDEX_FILE.exists())
    log.info("Models: PRIMARY=%s | FALLBACK=%s | TTS=%s | TRANSCRIBE=%s",
             PRIMARY_MODEL, FALLBACK_MODEL, TTS_MODEL, TRANSCRIBE_MODEL)
    log.info("CORS allowed origins: %s", ALLOWED_ORIGINS)
    if STATIC_DIR.exists():
        main_js = STATIC_DIR / "app.js"
        style   = STATIC_DIR / "style.css"
        modules = STATIC_DIR / "modules"
        log.info("Check files: app.js=%s  style.css=%s  modules=%s",
                 main_js.exists(), style.exists(), modules.exists())
        if modules.exists():
            try:
                names = sorted([p.name for p in modules.iterdir() if p.is_file()])
                log.info("modules/ contains: %s", ", ".join(names))
            except Exception as e:
                log.warning("Unable to list modules/: %s", e)
    log.info("===========================================")

# ---------- Request logging middleware ----------
@app.middleware("http")
async def log_requests(request: Request, call_next):
    t0 = time.perf_counter()
    path = request.url.path
    method = request.method
    ua = request.headers.get("user-agent", "")[:160]
    ref = request.headers.get("referer", "")[:160]
    cl = request.headers.get("content-length", "0")
    log.info("→ %s %s  UA=%s  Ref=%s  CL=%s", method, path, ua, ref, cl)

    try:
        response = await call_next(request)
    except Exception as e:
        dt = (time.perf_counter() - t0) * 1000
        log.exception("✖ %s %s raised %s after %.1fms", method, path, e.__class__.__name__, dt)
        return JSONResponse({"ok": False, "error": str(e)}, status_code=500)

    dt = (time.perf_counter() - t0) * 1000
    log.info("← %s %s  %s  %.1fms", method, path, getattr(response, "status_code", "?"), dt)
    return response

# Serve index.html from ./templates
@app.get("/")
async def root():
    if INDEX_FILE.exists():
        log.info("Serving index.html")
        return FileResponse(str(INDEX_FILE))
    msg = "templates/index.html not found. Expected at: " + str(INDEX_FILE)
    log.error(msg)
    return Response(content=msg, status_code=500, media_type="text/plain")

# ---------- Schemas ----------
class ChatIn(BaseModel):
    user_text: Optional[str] = ""
    include_seed: Optional[bool] = False
    uid: Optional[str] = ""
    name: Optional[str] = ""
    age: Optional[int] = 18
    mode: Optional[str] = "adult"
    lang: Optional[str] = "en-US"
    profile_lang: Optional[str] = "en-US"
    no_lang_guess: Optional[bool] = True
    interpreter: Optional[bool] = False
    tutor: Optional[bool] = False
    study: Optional[bool] = False
    history: Optional[List[Dict[str, Any]]] = []
    prefs: Optional[Dict[str, Any]] = {}
    memory: Optional[Dict[str, Any]] = {}
    board_event: Optional[Dict[str, Any]] = None

class ChatOut(BaseModel):
    reply: str
    board: Optional[Dict[str, Any]] = None
    model_used: str

# ---------- Model helpers ----------
async def call_openai_chat(messages: List[Dict[str, str]], model: str, temperature: Optional[float] = None) -> Dict[str, str]:
    """Call OpenAI if available; otherwise echo last user message for dev."""
    if not client:
        text = (messages[-1]["content"] if messages else "")[:320]
        return {"text": text, "model": "dev"}
    try:
        resp = client.chat.completions.create(
            model=model,
            messages=messages,
            temperature=CHAT_TEMPERATURE if temperature is None else temperature,
        )
        text = resp.choices[0].message.content or ""
        return {"text": text, "model": model}
    except Exception as e:
        log.exception("OpenAI chat failed: %s", e)
        return {"text": "", "model": model + ":error"}

def clamp_non_interpreter(text: str, mode: str) -> str:
    """Cap to ≤4 sentences for non-interpreter mode per contract."""
    parts = re.split(r"(?<=[.!?])\s+", (text or "").strip())
    return " ".join(parts[:4]).strip()

# ---------- Study Board utilities ----------
DEFAULT_STROKE = "#7FD3FF"
DEFAULT_SW = 3

def _to_data_url(svg: str) -> str:
    return "data:image/svg+xml;base64," + base64.b64encode(svg.encode("utf-8")).decode("ascii")

def _svg_from_steps(steps: List[Dict[str, Any]], upto: int, W: int = 720, H: int = 260) -> str:
    """Render cumulative shapes for drawing lessons up to 'upto' step."""
    upto = max(0, min(len(steps) - 1, int(upto)))
    parts: List[str] = []

    def px(x): return f"{x*W/100:.2f}"
    def py(y): return f"{y*H/100:.2f}"

    for i in range(upto + 1):
        for shp in steps[i].get("shapes", []):
            t = (shp.get("type") or "").lower()
            stroke = shp.get("stroke", DEFAULT_STROKE)
            fill = shp.get("fill", "none")
            sw = int(shp.get("sw", DEFAULT_SW))
            if t == "circle":
                parts.append(
                    f'<circle cx="{px(shp.get("cx",50))}" cy="{py(shp.get("cy",50))}" '
                    f'r="{min(W,H)*shp.get("r",10)/100:.2f}" stroke="{stroke}" stroke-width="{sw}" fill="{fill}"/>'
                )
            elif t == "ellipse":
                parts.append(
                    f'<ellipse cx="{px(shp.get("cx",50))}" cy="{py(shp.get("cy",50))}" '
                    f'rx="{px(shp.get("rx",10))}" ry="{py(shp.get("ry",6))}" stroke="{stroke}" stroke-width="{sw}" fill="{fill}"/>'
                )
            elif t == "rect":
                parts.append(
                    f'<rect x="{px(shp.get("x",10))}" y="{py(shp.get("y",10))}" '
                    f'width="{px(shp.get("w",20))}" height="{py(shp.get("h",12))}" rx="{shp.get("rx",6)}" '
                    f'stroke="{stroke}" stroke-width="{sw}" fill="{fill}"/>'
                )
            elif t == "line":
                parts.append(
                    f'<line x1="{px(shp.get("x1",10))}" y1="{py(shp.get("y1",10))}" '
                    f'x2="{px(shp.get("x2",20))}" y2="{py(shp.get("y2",20))}" stroke="{stroke}" stroke-width="{sw}"/>'
                )
            elif t == "polygon":
                pts = shp.get("points", [])
                pts2 = " ".join([f"{px(x)},{py(y)}" for x, y in pts[:12]])
                parts.append(f'<polygon points="{pts2}" stroke="{stroke}" stroke-width="{sw}" fill="{fill}"/>')
            elif t == "path":
                parts.append(f'<path d="{shp.get("d","")}" stroke="{stroke}" stroke-width="{sw}" fill="{fill}"/>')

    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" '
        f'style="background:#0e2740;border-radius:12px"><g>{"".join(parts)}</g></svg>'
    )

def _nav_quiz(id_prefix: str, step: int, total: int, question: str) -> Dict[str, Any]:
    return {
        "type": "quiz",
        "id": f"{id_prefix}:{step}:{total}",
        "kind": "choice",
        "question": question,
        "options": ["◀ Prev", "Next ▶", "Restart"],
        "answer": 1,
    }

def _lang_name(code: str) -> str:
    return {
        "en-US": "English",
        "es-ES": "Spanish",
        "vi-VN": "Vietnamese",
        "ja-JP": "Japanese",
        "ko-KR": "Korean",
        "zh-CN": "Chinese",
    }.get(code or "en-US", "English")

# ---------- Lesson generators ----------
LESSON_CACHE: DefaultDict[str, Dict[str, Dict[str, Any]]] = defaultdict(dict)

async def llm_drawing_plan(topic: str, lang_name: str) -> Dict[str, Any]:
    """Ask the LLM for a step-by-step drawing plan (returns JSON)."""
    sys = (
        "You create simple step-by-step drawing lessons for young children. "
        "Return ONLY JSON with schema: {\"lesson\":\"drawing\",\"title\":str,\"topic\":str,"
        "\"steps\":[{\"instruction\":str,\"shapes\":[shape...]},...]}. "
        "Shapes use normalized 0..100 coords; types: circle, ellipse, rect, line, polygon, path. "
        "No extra text. 5–7 steps max."
    )
    usr = f'Create a drawing plan for "{topic}" in {lang_name}.'
    out = await call_openai_chat(
        [{"role": "system", "content": sys}, {"role": "user", "content": usr}],
        PRIMARY_MODEL,
    )
    txt = out.get("text", "")
    m = re.search(r"\{[\s\S]*\}", txt)
    try:
        data = json.loads(m.group(0) if m else txt)
    except Exception:
        log.warning("Falling back to default drawing plan for topic=%s", topic)
        data = {
            "lesson": "drawing",
            "title": f"Let’s draw {topic}",
            "topic": topic,
            "steps": [
                {"instruction": "Draw a big circle.", "shapes": [{"type": "circle", "cx": 25, "cy": 50, "r": 20}]},
                {"instruction": "Add an oval for the body.", "shapes": [{"type": "ellipse", "cx": 60, "cy": 60, "rx": 18, "ry": 12}]},
                {"instruction": "Add details.", "shapes": [{"type": "line", "x1": 15, "y1": 30, "x2": 35, "y2": 30}]},
            ],
        }
    steps = (data.get("steps") or [])[:7]
    if not steps:
        steps = [{"instruction": "Draw a big shape.", "shapes": [{"type": "rect", "x": 10, "y": 20, "w": 60, "h": 40, "rx": 8}]}]
    data["steps"] = steps
    data["title"] = data.get("title") or f"Let’s draw {topic}"
    data["topic"] = data.get("topic") or topic
    return data

def drawing_board_for(uid: str, topic: str, step: int, lang_name: str) -> Tuple[str, Dict[str, Any]]:
    key = f"drawing:{topic.lower().strip()}"
    plan = LESSON_CACHE[uid].get(key)
    if not plan:
        plan = {
            "title": f"Let’s draw {topic}",
            "steps": [{"instruction": "Draw a big circle.",
                       "shapes": [{"type": "circle", "cx": 30, "cy": 60, "r": 18}]}]
        }
    steps = plan["steps"]
    step = max(0, min(step, len(steps) - 1))

    svg = _svg_from_steps(steps, step)
    cue = steps[step].get("instruction", "")
    coach = cue

    board = {
        "version": "2",
        "title": f'{plan.get("title","Drawing")} — Step {step + 1} / {len(steps)}',
        "blocks": [
            {"type": "image", "src": _to_data_url(svg)},                 # Sunny’s demo
            {"type": "steps", "items": [cue, "Now you try on the pad below!"]},
            {"type": "drawpad", "id": f"kidpad:{topic}:{step}"},         # child canvas
            _nav_quiz(f"draw:{topic}", step, len(steps), "Ready for the next step?"),
        ],
    }
    return coach, board

def math_number_line_board(a: int, b: int, op: str = "+") -> Dict[str, Any]:
    """Simple number-line visual with a quiz."""
    total = a + b if op == "+" else a - b
    total = max(-20, min(20, total))
    W, H = 720, 140
    y = 70
    mn, mx = (0, 10)
    if total > 10: mx = 20
    if total < 0:  mn = -10
    ticks = list(range(mn, mx + 1))
    tick_svg = []
    for xval in ticks:
        x = int(40 + (W - 80) * (xval - mn) / (mx - mn))
        tick_svg.append(f'<line x1="{x}" y1="{y-8}" x2="{x}" y2="{y+8}" stroke="{DEFAULT_STROKE}" stroke-width="3"/>')
        tick_svg.append(f'<text x="{x}" y="{y+28}" font-size="16" fill="{DEFAULT_STROKE}" text-anchor="middle">{xval}</text>')
    line = f'<line x1="40" y1="{y}" x2="{W-40}" y2="{y}" stroke="{DEFAULT_STROKE}" stroke-width="3"/>'
    svg = f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" style="background:#0e2740;border-radius:12px">{line}{"".join(tick_svg)}</svg>'
    options = [str(total - 1), str(total), str(total + 1)]
    random.shuffle(options)
    return {
        "version": "2",
        "title": "Section: Math — Add within 10",
        "blocks": [
            {"type": "steps", "items": ["Count both groups", "Say the total"]},
            {"type": "text", "md": f"**What is {a} {op} {b}?**"},
            {"type": "image", "src": _to_data_url(svg)},
            {"type": "quiz", "id": "math:add", "kind": "choice", "question": "Choose the answer", "options": options, "answer": options.index(str(total))},
            {"type": "text", "md": "_Tip:_ Use your fingers to count!"},
        ],
    }

def phonics_board(letter: str) -> Dict[str, Any]:
    letter = (letter or "A")[0].upper()
    words = {
        "A": ["apple", "ant", "arrow", "sun"],
        "B": ["ball", "bat", "bag", "ice"],
        "C": ["cat", "car", "cap", "egg"],
    }.get(letter, [f"{letter.lower()}a", f"{letter.lower()}e", f"{letter.lower()}i", "tree"])
    return {
        "version": "2",
        "title": f"Phonics — Letter {letter}",
        "blocks": [
            {"type": "text", "md": f"Say the sound of **{letter}**."},
            {"type": "quiz", "id": f"phonics:{letter}", "kind": "choice", "question": f"Which word starts with **{letter}**?", "options": words, "answer": 0},
        ],
    }

async def science_flow_board(topic: str, lang_name: str) -> Dict[str, Any]:
    sys = 'Return ONLY JSON: {"nodes":["label", ...]} with 3-6 items in order for the topic.'
    usr = f"Topic: {topic}. Language: {lang_name}."
    out = await call_openai_chat(
        [{"role": "system", "content": sys}, {"role": "user", "content": usr}],
        PRIMARY_MODEL,
    )
    labels = ["Start", "Middle", "End"]
    try:
        data_txt = out.get("text", "")
        m = re.search(r"\{[\s\S]*\}", data_txt)
        data = json.loads(m.group(0) if m else data_txt)
        n = data.get("nodes") or labels
        labels = [str(x)[:22] for x in n][:6]
    except Exception:
        pass

    W, H = 720, 220
    gap = (W - 80) // max(1, len(labels))
    parts = []
    for i, lbl in enumerate(labels):
        x = 40 + i * gap
        parts.append(f'<rect x="{x}" y="60" width="120" height="60" rx="10" stroke="{DEFAULT_STROKE}" stroke-width="3" fill="none"/>')
        parts.append(f'<text x="{x+60}" y="95" font-size="16" fill="{DEFAULT_STROKE}" text-anchor="middle">{lbl}</text>')
        if i < len(labels) - 1:
            parts.append(f'<line x1="{x+120}" y1="90" x2="{x+gap}" y2="90" stroke="{DEFAULT_STROKE}" stroke-width="3"/>')
            parts.append(f'<polygon points="{x+gap-8},84 {x+gap-8},96 {x+gap},90" fill="{DEFAULT_STROKE}"/>')
    svg = f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" style="background:#0e2740;border-radius:12px">{"".join(parts)}</svg>'
    return {"version": "2", "title": f"{topic} — Flow", "blocks": [{"type": "image", "src": _to_data_url(svg)}, _nav_quiz("science:flow", 0, 1, "Explore each stage. What comes next?")]}

def _recent_question_stems(history: List[Dict[str, Any]], limit: int = 8) -> List[str]:
    """Collect short, de-duplicated stems of recent assistant questions to avoid repeats."""
    stems: List[str] = []
    for h in (history or [])[-20:]:
        if (h.get("role") == "assistant") and ("?" in (h.get("content") or "")):
            q = (h["content"].split("?")[0]).strip().lower()
            q = re.sub(r"[^0-9a-zà-öø-ÿ\s]", "", q)[:120]
            if q and q not in stems:
                stems.append(q)
    return stems[-limit:]

def detect_intent(txt: str) -> Tuple[str, Dict[str, str]]:
    s = (txt or "").lower()
    if any(k in s for k in ["draw ", "how to draw", "sketch", "doodle"]):
        m = re.search(r"draw\s+(a|an|the)?\s*([a-z0-9 \-]+)", s)
        topic = (m.group(2) if m else "something").strip()[:30]
        return "drawing", {"topic": topic}
    if re.search(r"(\d+)\s*[\+\-]\s*(\d+)", s) or "add" in s:
        m = re.search(r"(\d+)\s*([\+\-])\s*(\d+)", s)
        if m:
            return "math", {"a": int(m.group(1)), "op": m.group(2), "b": int(m.group(3))}
        return "math", {"a": random.randint(1, 9), "op": "+", "b": random.randint(1, 9)}
    if "phonics" in s or "letter" in s:
        m = re.search(r"letter\s+([a-z])", s)
        return "phonics", {"letter": (m.group(1).upper() if m else "A")}
    if any(k in s for k in ["life cycle", "water cycle", "states of matter", "photosynthesis", "flow"]):
        return "science", {"topic": ("water cycle" if "water" in s else "life cycle")}
    if any(k in s for k in ["python", "code", "program"]):
        return "code", {}
    return "generic", {}

def scratch_board(prompt: Optional[str] = None) -> Dict[str, Any]:
    """Generic board with a draw pad so kids can write/draw their answer."""
    items = []
    if prompt:
        items.append(prompt.strip()[:160])
    if not items:
        items = ["Use the pad to write, circle, or draw your answer."]

    return {
        "version": "2",
        "title": "Study Board",
        "blocks": [
            {"type": "steps", "items": items},
            {"type": "drawpad", "id": "kidpad:scratch:0"},
        ],
    }

# --- Decode helpers ---
def _lang_or_default(lang_hint: str | None) -> str:
    return (lang_hint or "en-US")

async def asr_transcribe_bytes(buf: io.BytesIO, lang_hint: str | None) -> tuple[str, str, float]:
    """
    Returns (text, used_lang, confidence). Reuse the exact backend you
    already use in /transcribe so behavior matches.
    """
    used_lang = _lang_or_default(lang_hint)
    text, conf = "", 0.0

    # Prefer your existing OpenAI path (same as /transcribe)
    try:
        # reuse the global client initialized at startup
        if client is None:
            raise RuntimeError("OpenAI client not initialized")
        buf.seek(0)
        resp = client.audio.transcriptions.create(
            model=TRANSCRIBE_MODEL,            # ← use your configured model
            file=("speech.webm", buf),
            language=used_lang,                   # BCP-47 hint
        )
        text = (getattr(resp, "text", "") or "").strip()
        conf = 0.85 if text else 0.0
        return text, used_lang, conf
    except Exception:
        pass

    # Optional: Faster-Whisper fallback if you have it
    try:
        import numpy as np
        from faster_whisper import WhisperModel
        model = getattr(app.state, "whisper", None)
        if model is None:
            model = WhisperModel("large-v3", compute_type="int8_float16")
            app.state.whisper = model
        # NOTE: if this array path returns empty segments, ensure ffmpeg decode earlier
        arr = np.frombuffer(buf.getbuffer(), dtype=np.int16).astype(np.float32) / 32768.0
        segments, info = model.transcribe(arr, language=None, vad_filter=True)
        text = " ".join(s.text.strip() for s in segments).strip()
        used_lang = (getattr(info, "language", None) or used_lang)
        conf = float(getattr(info, "language_probability", 0.0) or (0.85 if text else 0.0))
        return text, used_lang, conf
    except Exception:
        pass

    # Last resort
    return "", used_lang, 0.0


YES_SET = {
    # Latin
    "yes","y","yeah","yep","si","sí","oui","ja","sì","sim","da","tak","hai","hai.", "ok","okay",
    # Vietnamese
    "vang","vâng","co","có","ừ","uh","uhm",
    # Russian / Slavic
    "да",
    # Chinese (simplified / trad)
    "是","是的","对","對","好","好的","可以","行",
    # Japanese / Korean
    "はい","うん","네","예",
}
NO_SET = {
    "no","nope","nah","non","nein","não","nao","nie","niet","khong","không",
    "нет","ni","não.","nao.","non.","nein.",
    "いいえ","いえ","아니요","아니",
    "不是","不","沒","没有","不行","不可以",
}

def _yes_no(text: str) -> str | None:
    s = _norm(text)
    if not s: return None
    # exact token or single character cases
    if s in YES_SET: return "yes"
    if s in NO_SET:  return "no"
    # very short heuristic (“da.” → “да”, “si!” → “si”)
    s_clean = re.sub(r"[.!?。！？」』…]+$", "", s)
    if s_clean in YES_SET: return "yes"
    if s_clean in NO_SET:  return "no"
    return None

NUM_WORDS_EN = {
    "zero":0,"one":1,"two":2,"three":3,"four":4,"five":5,"six":6,"seven":7,"eight":8,"nine":9,
    "ten":10,"eleven":11,"twelve":12,"thirteen":13,"fourteen":14,"fifteen":15,"sixteen":16,
    "seventeen":17,"eighteen":18,"nineteen":19,"twenty":20
}
def _numerize(text: str, lang: str|None) -> int | None:
    t = _norm(text)
    if not t: return None
    m = re.search(r"-?\d+", t)
    if m: 
        try: return int(m.group(0))
        except: pass
    # very light English word support (others can be added as needed)
    if t in NUM_WORDS_EN: return NUM_WORDS_EN[t]
    return None

def _infer_letter(text: str, expect_type: str|None) -> str | None:
    """Return a SINGLE ASCII letter if the user clearly said a letter (e.g., b or /b/). 
       Do NOT pull a letter out of words like 'да'."""
    if (expect_type or "").lower() != "letter": 
        return None
    raw = (text or "").strip()
    # accept /b/ → b
    m = re.fullmatch(r"\s*/\s*([A-Za-z])\s*/\s*", raw)
    if m: return m.group(1).lower()
    # accept a single ASCII letter (optionally with whitespace)
    m = re.fullmatch(r"\s*([A-Za-z])\s*", raw)
    if m: return m.group(1).lower()
    return None

# If you already have a helper for ASR, use it here
async def _stt(buf: io.BytesIO, fallback_lang: str) -> tuple[str, str]:
    """
    Return (text, lang_tag). 
    Reuse your /transcribe code path if you have one.
    """
    # Example: reuse your existing /transcribe implementation inline
    # text, detected_lang = await asr_transcribe(buf)
    # For now, assume your existing code fills these:
    text, detected_lang = "", fallback_lang
    # TODO: plug your actual STT here (same as /transcribe)
    return text, detected_lang

def _norm(s: str) -> str:
    """Lowercase, strip diacritics, collapse spaces, trim common edge punctuation (Unicode-safe)."""
    s = unicodedata.normalize("NFD", s or "")
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    s = s.lower().strip()
    s = re.sub(r"\s+", " ", s)
    # remove common edge punctuation without using \p classes
    return s.strip(" .,!?:;“”’'\"`()[]{}<>¡¿。！？、…·•-—–")

def _post_openai_json(path: str, payload: dict) -> dict:
    """Minimal POST helper for endpoints not (yet) in the SDK."""
    url = f"https://api.openai.com{path}"
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {os.getenv('OPENAI_API_KEY','')}",
        },
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.loads(resp.read().decode("utf-8"))
    
# ---------- /decode ----------
@app.post("/decode")
async def decode(
    expectType: str = Form("word"),
    lastCoachHash: str = Form(""),
    profileLang: str = Form("en-US"),
    lang: str = Form(None),                 # short or full BCP-47 hint
    audio: UploadFile = File(None),
    file: UploadFile = File(None),          # compatibility with /transcribe form
    audio_b64: str = Form(None),
):
    """
    Multilingual decode: ASR + light NLU → structured result.
    Accepts 'audio' | 'file' (blob) or 'audio_b64' (base64).
    Never raises 500 — returns a benign 'noise' payload on errors.
    """
    try:
        # ---- 1) Load audio bytes ----
        up = audio or file
        if up is not None:
            data = await up.read()
            name = getattr(up, "filename", "speech.webm")
        elif audio_b64:
            data = base64.b64decode(audio_b64)
            name = "speech.webm"
        else:
            # No audio provided → benign noise result
            return {
                "text": "", "romanized": "", "lang": profileLang, "script": "auto",
                "confidence": 0.0, "n_best": [], "intent": "noise",
                "expectTypeGuess": (expectType or "word"),
                "yes_no": None, "numeric": None, "letter": None,
                "isEcho": False, "speaker": {"distance": 0.0, "accepted": False},
                "flags": {"veryShort": True, "nonSpeechy": True, "silence": True}
            }

        buf = io.BytesIO(data)
        try:
            buf.name = name
        except Exception:
            pass

        # ---- 2) ASR (same backend as /transcribe) ----
        text, used_lang, confidence = await asr_transcribe_bytes(buf, lang or profileLang)
        text = (text or "").strip()

        # ---- 3) Light NLU (order matters: yes/no → number → letter) ----
        tnorm  = _norm(text)
        yesno  = _yes_no(text)                         # multilingual yes/no
        number = _numerize(text, used_lang)            # basic numerizer (+ digits)
        letter = _infer_letter(text, expectType)       # only single ASCII when expected

        return {
            "text": text,
            "romanized": text,                         # (plug transliteration later if desired)
            "lang": used_lang or (lang or profileLang or "en-US"),
            "script": "auto",
            "confidence": confidence,
            "n_best": [],
            "intent": ("answer" if text else "noise"),
            "expectTypeGuess": ("number" if number is not None else ("letter" if letter else "word")),
            "yes_no": yesno,
            "numeric": number,
            "letter": letter,
            "isEcho": False,                           # add hash check if you implement it
            "speaker": {"distance": 0.0, "accepted": bool(text)},
            "flags": {
                "veryShort": len(text) <= 1,
                "nonSpeechy": not bool(text),
                "silence": not bool(text),
            },
        }

    except Exception as e:
        log.exception("/decode failed: %s", e)
        # Never 500 — return a benign noise payload so the client can fall back/clarify
        return {
            "text": "", "romanized": "", "lang": (lang or profileLang or "en-US"), "script": "auto",
            "confidence": 0.0, "n_best": [], "intent": "noise",
            "expectTypeGuess": (expectType or "word"),
            "yes_no": None, "numeric": None, "letter": None,
            "isEcho": False, "speaker": {"distance": 0.0, "accepted": False},
            "flags": {"veryShort": True, "nonSpeechy": True, "silence": True, "serverError": True}
        }

# ---------- /chat helpers (overrides / additions) ----------
def _board_from_event(ev: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """
    Recognize drawing submissions and synthesize a minimal board response.
    Accepts ids like 'scratch:png', 'write:<word>:png', 'draw:<topic>:png', 'trace:<word>:png'.
    Returns payload shaped like normal /chat output: { reply, board, model_used }.
    """
    if not isinstance(ev, dict):
        return None

    ev_id   = str(ev.get("id") or "").lower()
    kind    = str(ev.get("kind") or "").lower()
    dataurl = ev.get("dataURL") or ev.get("data_url") or ev.get("url")

    # Only handle image submissions that include an embeddable dataURL
    if not ev_id or not dataurl or (kind and kind != "image"):
        return None

    # Support scratch pad and the authoring flows we use
    allowed_prefixes = ("scratch:", "write:", "draw:", "trace:")
    if not ev_id.startswith(allowed_prefixes):
        return None

    # Extract a focus token if the id encodes one (e.g., write:cat:png)
    focus = None
    parts = ev_id.split(":")
    if len(parts) >= 2 and parts[0] in ("write", "trace"):
        focus = parts[1].strip()

    title  = "I got your drawing! 🎉"
    prompt = f"Great! Want to trace **{(focus or 'SUN').upper()}** next?"

    board = {
        "version": "2",
        "title": title,
        "blocks": [
            {"type": "text", "md": prompt},
            {"type": "image", "src": dataurl, "alt": "Your drawing", "maxWidth": "100%"},
            {
                "type": "quiz",
                "id": "next:what",
                "kind": "choice",
                "question": "What should we do next?",
                "options": ["Trace it", "Try another word", "Math"]
            },
        ],
    }

    return {
        "reply": "Nice drawing—I've put it on the board!",
        "board": board,
        "model_used": "board:event"
    }

# Minimal board builders we use in core extraction
def _input_board(title: str, qid: str, prompt: str, md_tip: Optional[str] = None) -> Dict[str, Any]:
    blocks: List[Dict[str, Any]] = [{"type": "input", "id": qid, "prompt": prompt}]
    if md_tip:
        blocks.append({"type": "text", "md": md_tip})
    return {"version": "2", "title": title, "blocks": blocks}


def _quiz(title: str, qid: str, question: str, options: List[str]) -> Dict[str, Any]:
    return {
        "version": "2",
        "title": title,
        "blocks": [
            {"type": "quiz", "id": qid, "question": question, "options": options},
            {"type": "text", "md": "**Pick one, then Submit.**"},
        ],
    }


def _spelling_board(word: str) -> Dict[str, Any]:
    """
    Show only the word (no trailing punctuation) on the Study Board.
    Keep original casing for display; use UPPERCASE in ids to be robust.
    """
    # keep letters only, preserve case
    letters = re.findall(r"[A-Za-z]", word or "")
    disp = "".join(letters) or "WORD"
    ident = disp.upper()
    return {
        "version": "2",
        "title": f"Spelling — {disp}",
        "blocks": [
            {"type": "text", "md": f"**Write this on the pad:**\n# {disp}"},
            {"type": "drawpad", "id": f"spell:{ident}"},
            {"type": "input", "id": f"spell:typed:{ident}", "prompt": "Type what you wrote (optional)"},
        ],
    }


def extract_core_and_board(assistant_text: str, learner_first_name: str = "") -> Optional[Dict[str, Any]]:
    """
    Turn a verbose assistant line into:
      { "cue": <short chat cue>, "board": <minimal study board> }
    so only the core task shows on the board, while chat stays short and direct.
    """
    s = (assistant_text or "").strip()
    if not s:
        return None

    first = (learner_first_name or "").strip().split(" ")[0]

    def cue(txt: str) -> str:
        base = txt.strip()
        if not base:
            return f"Hi {first}." if first else "Okay."
        # Make a short, direct cue; prepend first name if we have it.
        if first:
            # Lowercase initial of base sentence for a friendly tone.
            return f"Hi {first}, {base[0].lower() + base[1:]}" if len(base) > 1 else f"Hi {first}, {base}"
        return base

    # 1) Reading with quoted sentence: Read "The cat sat on the mat."
    m = re.search(r'\bread\b[^"“]*["“]([^"”]+)["”]', s, flags=re.I)
    if m:
        sentence = m.group(1).strip()
        return {
            "cue": cue("can you read this sentence?"),
            "board": _input_board("Read This", "q-read", sentence)
        }

    # 2) Spelling — explicit "spell ..." (with or without quotes)
    m = re.search(r'\bspell(?:\s+the\s+word)?\s*[\"“\'`]([A-Za-z]{2,})[\"”\'`]', s, flags=re.I)
    if not m:
        m = re.search(r'\bspell\b[^A-Za-z]*([A-Za-z]{2,})', s, flags=re.I)
    if m:
        w = m.group(1)
        return {"cue": cue("spell this word on the board."), "board": _spelling_board(w)}

    # 2b) “the word: "Sunshine"” (no 'spell' verb)
    m = re.search(r'\bthe\s+word\b[^"“\'`]*[\"“\'`]([A-Za-z]{2,})[\"”\'`]', s, flags=re.I)
    if m:
        w = m.group(1)
        return {"cue": cue("spell this word on the board."), "board": _spelling_board(w)}

    # 2c) Any quoted single token → treat as a WORD task (default spelling; 'read' flips to reading)
    m = re.search(r'[\"“\'`]([A-Za-z]{2,})[\"”\'`]', s, flags=re.I)
    if m and not re.search(r'\s', m.group(1)):
        w = m.group(1)
        if re.search(r'\bread\b', s, flags=re.I):
            return {
                "cue": cue("read this word on the board."),
                "board": _input_board("Read This Word", "q-read-word", w)
            }
        return {"cue": cue("spell this word on the board."), "board": _spelling_board(w)}

    # 3) Fill-in-the-blank with explicit options
    m = re.search(r'(.*?_{2,}.*?)[\s.?!]*\s*(?:here are your options|options?|choices?)[:：]\s*(.+)$', s, flags=re.I)
    if m:
        stem = re.sub(r'\s*_{2,}\s*', ' ___ ', m.group(1)).strip()
        opts = [o.strip() for o in re.split(r'(?:,|\bor\b|/|\|)', m.group(2), flags=re.I) if o.strip()]
        if len(opts) >= 2:
            return {
                "cue": cue("pick the best answer on the board."),
                "board": _quiz("Fill in the Blank", "q-blank", stem, opts)
            }

    # 3b) Inline options (…? (run / sit / jump) or A) run  B) sit  C) jump)
    m = re.search(r'^(.*?\?)\s*(?:$begin:math:text$([^)]+)$end:math:text$|([A-Z]\)\s*[^A-Z]+(?:\s+[A-Z]\)\s*[^A-Z]+)+))$', s, flags=re.I)
    if m:
        q = m.group(1).strip()
        opts: List[str] = []
        if m.group(2):
            opts = [o.strip() for o in re.split(r'[/|,]|\bor\b', m.group(2), flags=re.I) if o.strip()]
        elif m.group(3):
            opts = [t.strip() for t in re.split(r'\s+[A-Z]\)\s*', m.group(3)) if t.strip()]
        if len(opts) >= 2:
            return {
                "cue": cue("pick the best answer on the board."),
                "board": _quiz("Choose the Best Answer", "q-inline", q, opts)
            }

    # 4) Phonics: “What sound does the letter "M" make?”
    m = re.search(r'what\s+sound\s+does\s+the\s+letter\s+["“]?([A-Za-z])["”]?\s+make\??', s, flags=re.I)
    if m:
        L = m.group(1).upper()
        return {
            "cue": cue("say the letter sound on the board."),
            "board": _input_board(f"Phonics — {L}", f"phonics:{L}", f'What sound does “{L}” make?', md_tip="**Say it or type it.**")
        }

    # 5) Simple math (what is A op B)
    m = re.search(r'(?:what\s+is\s+)?(-?\d+)\s*(plus|\+|minus|-|times|\*|x|×|÷|/)\s*(-?\d+)', s, flags=re.I)
    if m:
        a, op, b = int(m.group(1)), m.group(2), int(m.group(3))
        sym = '+' if re.search(r'\+|plus', op, re.I) else \
              '−' if re.search(r'-|minus', op, re.I) else \
              '×' if re.search(r'times|\*|x|×', op, re.I) else '÷'
        stem = f"Solve: {a} {sym} {b} = ?"
        # Offer simple MCQ by default
        ans = None
        if   sym == '+': ans = a + b
        elif sym == '−': ans = a - b
        elif sym == '×': ans = a * b
        elif sym == '÷': ans = (a / b) if b != 0 else None
        if ans is not None:
            opts = [str(ans), str(ans + 1), str(ans - 1)]
            return {
                "cue": cue("solve this on the board."),
                "board": _quiz("Quick Math", "q-math", stem, sorted(opts))
            }
        return {"cue": cue("solve this on the board."), "board": _input_board("Quick Math", "q-math", stem)}

    # 6) Generic direct question (first '?')
    m = re.search(r'([^.?]+?\?)', s)
    if m:
        stem = m.group(1).strip()
        return {"cue": cue("try this on the board."), "board": _input_board("Try This", "q-generic", stem)}

    # 7) Last resort — mirror trimmed text
    return {"cue": cue("try this on the board."), "board": _input_board("Try This", "q-generic", s)}

# --- REPLACE YOUR /chat() WITH THIS VERSION ----------------------------------
@app.post("/chat")
async def chat(body: ChatIn):
    # -------- Language policy --------
    interpreter_on = bool(body.interpreter)
    lang_name = _lang_name(body.lang)

    lang_policy = (
        "INTERPRETER_MODE=ON. Detect and translate as requested."
        if interpreter_on
        else (
            f"INTERPRETER_MODE=OFF. You must reply strictly in {lang_name}. "
            "Do not translate or switch languages; ignore ambient/background language hints. "
            "Do not mirror the user's language or produce bilingual output. "
            f"If the user speaks another language, briefly acknowledge and continue in {lang_name} without translating it. "
            "Do not mention this policy."
        )
    )

    study_guard = "STUDY_MODE=ON. Keep one step at a time; prefer visuals on the board." if body.study else "STUDY_MODE=OFF."

    # -------- Logging / history --------
    hlen = len(body.history or [])
    log.info(
        "/chat v=derive-guard uid=%s mode=%s age=%s lang=%s interp=%s study=%s history=%d board_event=%s derive=%s actor=%s",
        body.uid, body.mode, body.age, body.lang, interpreter_on, body.study, hlen,
        (body.board_event or {}).get("id"), bool(getattr(body, "derive_board", False)), getattr(body, "actor", None)
    )

    history_msgs = [
        {"role": "assistant" if h.get("role") == "assistant" else "user", "content": h.get("content", "")}
        for h in (body.history or [])[-12:]
    ]

    # ---------- Inline conservative extractor (ordered) ----------
    READY_RE = re.compile(r"\b(are you )?ready\??\b", re.I)

    def _strip_preamble(s: str) -> str:
        s = re.sub(r"\b(hi|hello|hey|great|awesome|okay|ok|let'?s|we'?ll|first(?:\s+question)?)\b[ ,!.…-]*", " ", s, flags=re.I)
        return re.sub(r"\s+", " ", s).strip()

    def _extract_core_and_board(raw: str, learner_first_name: str = "") -> Optional[Dict[str, Any]]:
        if not raw:
            return None
        s = _strip_preamble(raw)

        # 0) readiness small-talk
        if READY_RE.search(s):
            cue = f"Ready to start?" if not learner_first_name else f"Ready to start, {learner_first_name}?"
            return {"cue": cue, "board": None, "branch": "ready"}

        # 1) READING (HARD PRIORITY): quoted sentence wins
        m = re.search(r"[“\"]\s*([^\"”]{2,240}?)\s*[”\"]", s)
        if m:
            sentence = m.group(1).strip().rstrip(".!?")
            cue = (f"Hi {learner_first_name}, " if learner_first_name else "") + "Can you read this sentence?"
            board = {
                "version": "2",
                "title": "Read This",
                "blocks": [
                    {"type": "text", "md": f"### {sentence}"},
                    {"type": "input", "id": "q-read", "prompt": "Say it out loud, then Submit:"}
                ],
            }
            return {"cue": cue, "board": board, "branch": "reading"}

        # 2) PHONICS (explicit only)
        m = re.search(r"what\s+sound\s+does\s+the\s+letter\s+[“\"]?([A-Za-z])[”\"]?\s+make\??", s, flags=re.I)
        if m:
            L = m.group(1).upper()
            cue = f"What sound does “{L}” make?"
            board = {"version": "2", "title": f"Phonics — {L}", "blocks": [{"type": "input", "id": f"phonics:{L}", "prompt": cue}]}
            return {"cue": cue, "board": board, "branch": "phonics:letter-sound"}

        # 3) STARTS-WITH (explicit only)
        m = re.search(r'what\s+letter\s+does\s+[“\"]([^\"”]{1,40})[”\"]\s+start\s+with\??', s, flags=re.I)
        if m:
            word = re.sub(r"[^A-Za-z]", "", m.group(1)).capitalize()
            cue = f"What letter does “{word}” start with?"
            board = {"version": "2", "title": f"Starts With — {word}", "blocks": [{"type": "input", "id": f"starts:{word}", "prompt": cue}]}
            return {"cue": cue, "board": board, "branch": "phonics:starts-with"}

        # 4) SPELLING (explicit only)
        m = re.search(r"\bspell(?:\s+the\s+word)?\s+[“\"]?([A-Za-z]{2,})[”\"]?", s, flags=re.I)
        if m:
            w = m.group(1)
            cue = "Spell this word."
            return {"cue": cue, "board": _spelling_board(w), "branch": "spelling"}

        # 5) FILL-IN-BLANK
        if re.search(r"_{2,}|___", s):
            opts = []
            m1 = re.search(r"\boptions?\s*:\s*([A-Za-z][^.?!)]+)$", s, flags=re.I)
            if m1:
                opts = [t.strip() for t in re.split(r",|\bor\b|/|\|", m1.group(1)) if t.strip()]
            else:
                after = s.split("___", 1)[-1]
                m2 = re.search(r"\b([A-Za-z]+(?:\s+[A-Za-z]+)?)\s*,\s*([A-Za-z]+(?:\s+[A-Za-z]+)?)\s*,?\s*(?:or|/)\s*([A-Za-z]+(?:\s+[A-Za-z]+)?)", after, flags=re.I)
                if m2: opts = [m2.group(1), m2.group(2), m2.group(3)]
            stem = re.sub(r"\s*[\.\?\!]+$", "", s)
            cue = "Fill in the blank."
            if opts:
                board = {"version":"2","title":"Fill in the Blank","blocks":[
                    {"type":"quiz","id":"q-fill","question": stem.replace("___"," ___ "), "options": opts},
                    {"type":"text","md":"**Pick one, then Submit.**"}
                ]}
            else:
                board = {"version":"2","title":"Fill in the Blank","blocks":[
                    {"type":"input","id":"q-fill","prompt": stem.replace("___"," ___ ")}
                ]}
            return {"cue": cue, "board": board, "branch": "fill-blank"}

        # 6) SIMPLE MATH (explicit only)
        m = re.search(r"(?:what\s+is\s+)?(-?\d+)\s*(\+|plus|-|minus|\*|x|×|times|/|÷)\s*(-?\d+)", s, flags=re.I)
        if m:
            a, op_raw, b = int(m.group(1)), m.group(2), int(m.group(3))
            sym = '+' if op_raw in ['+','plus'] or re.match(r'plus', op_raw, re.I) else \
                  '−' if op_raw in ['-','minus'] or re.match(r'minus', op_raw, re.I) else \
                  '×' if re.match(r'(times|\*|x|×)', op_raw, re.I) else '÷'
            stem = f"What is {a} {sym} {b}?"
            ans = None
            if sym == '+': ans = a + b
            elif sym == '−': ans = a - b
            elif sym == '×': ans = a * b
            elif sym == '÷': ans = a / b if b != 0 else None
            if ans is not None:
                options = [str(ans), str(ans+1), str(ans-1)]
                random.shuffle(options)
                board = {"version":"2","title":"Quick Math","blocks":[{"type":"quiz","id":"q-math","question": stem,"options": options}]}
            else:
                board = {"version":"2","title":"Quick Math","blocks":[{"type":"input","id":"q-math","prompt": stem}]}
            return {"cue": stem, "board": board, "branch": "math"}

        # 7) Generic question
        m = re.search(r"([^.?]+?\?)(?:\s|$)", s)
        if m:
            stem = m.group(1).strip()
            return {"cue": stem, "board": {"version":"2","title":"Try This","blocks":[{"type":"input","id":"q-generic","prompt": stem}]}, "branch": "generic-q"}

        # 8) Fallback: show trimmed text
        stem = s.strip()
        return {"cue": stem, "board": {"version":"2","title":"Try This","blocks":[{"type":"input","id":"q-generic","prompt": stem}]}, "branch": "fallback"}

    # -------- EARLY RETURN: derive_board path (NO MODEL CALL) --------
    if getattr(body, "derive_board", False):
        src_text = (body.text or "").strip()
        who = (body.actor or "").lower()
        if src_text and who == "assistant":
            core = _extract_core_and_board(src_text, body.name or "")
            if core:
                log.info("/chat derive_board branch=%s cue=%r", core["branch"], core.get("cue"))
                return {"reply": "", "board": core["board"], "model_used": f"derive:{core['branch']}"}
        # Nothing matched → no board
        log.info("/chat derive_board: no-match")
        return {"reply": "", "board": None, "model_used": "derive:none"}

    # -------- Study-mode event handling (unchanged parts) --------
    ev = body.board_event or {}
    ev_id = str(ev.get("id") or "")

    if body.study:
        # Image submissions → echo on board
        if ev and (ev.get("dataURL") or ev.get("data_url") or ev.get("url")):
            handled = _board_from_event(ev)
            if handled:
                log.info("/chat board(event) id=%s image=true", ev_id)
                return handled

        # Built-in drawing flow (unchanged)
        if ev_id.startswith("draw:"):
            parts = ev_id.split(":")
            if len(parts) >= 4:
                _, topic, cur, total = parts[0], parts[1], parts[2], parts[3]
            else:
                topic, cur, total = "something", 0, 5
            try:
                cur, total = int(cur), int(total)
            except Exception:
                topic, cur, total = topic or "something", 0, 5

            choice_raw = (ev.get("choice") or "").strip()
            choice_norm = choice_raw.lower()
            if "prev" in choice_norm or "◀" in choice_raw:
                cur = max(0, cur - 1)
            elif "next" in choice_norm or "▶" in choice_raw:
                cur = min(total - 1, cur + 1)
            elif "restart" in choice_norm or "again" in choice_norm:
                cur = 0

            key = f"drawing:{topic.lower()}"
            if key not in LESSON_CACHE[body.uid]:
                plan = await llm_drawing_plan(topic, lang_name)
                LESSON_CACHE[body.uid][key] = plan
            coach, board = drawing_board_for(body.uid, topic, cur, lang_name)
            log.info("/chat board(drawing) topic=%s step=%d/%d", topic, cur + 1, total)
            return {"reply": coach, "board": board, "model_used": "lesson:drawing"}

        # Quick intent path (unchanged)
        intent, args = detect_intent(body.user_text or "")
        log.info("/chat intent=%s", intent)
        if intent == "drawing":
            topic = args["topic"]
            LESSON_CACHE[body.uid][f"drawing:{topic.lower()}"] = await llm_drawing_plan(topic, lang_name)
            coach, board = drawing_board_for(body.uid, topic, 0, lang_name)
            return {"reply": coach, "board": board, "model_used": "lesson:drawing"}
        if intent == "math":
            a, b, op = args.get("a", 2), args.get("b", 3), args.get("op", "+")
            board = math_number_line_board(a, b, op)
            return {"reply": f"Let’s solve {a} {op} {b}. Pick the answer.", "board": board, "model_used": "lesson:math"}
        if intent == "phonics":
            L = args.get("letter", "A")
            board = phonics_board(L)
            return {"reply": f"Let’s practice the letter {L}.", "board": board, "model_used": "lesson:phonics"}
        if intent == "science":
            topic = args.get("topic", "Water cycle")
            board = await science_flow_board(topic, lang_name)
            return {"reply": f"Here’s a diagram of the {topic}.", "board": board, "model_used": "lesson:science"}
        if intent == "code":
            board = {
                "version": "2",
                "title": "Python — print()",
                "blocks": [
                    {"type": "code", "lang": "python", "text": "for i in range(1,4):\n    print('Meow', i)"},
                    {"type": "quiz", "id": "code:print", "kind": "choice", "question": "What will it print?",
                     "options": ["Meow 1\\nMeow 2\\nMeow 3", "Meow 0\\nMeow 1\\nMeow 2", "Error"], "answer": 0},
                ],
            }
            return {"reply": "Try to predict the output.", "board": board, "model_used": "lesson:code"}

    # -------- Normal model path (unchanged) --------
    user_payload = body.user_text or ""
    if body.board_event:
        ev = dict(body.board_event)
        user_payload += f"\n[board_event id={ev.get('id')} kind={ev.get('kind')} payload={ev}]"

    # Baseline / assessment helpers (unchanged) ...
    def _iso_to_dt(s: Optional[Any]) -> Optional[datetime]:
        if s is None:
            return None
        try:
            if isinstance(s, (int, float)):
                val = float(s)
                if val > 1e12:   # ms → s
                    return datetime.fromtimestamp(val / 1000.0, tz=timezone.utc)
                return datetime.fromtimestamp(val, tz=timezone.utc)
            s2 = str(s)
            return datetime.fromisoformat(s2.replace("Z", "+00:00")).astimezone(timezone.utc)
        except Exception:
            return None

    def _days_since(when: Optional[Any]) -> Optional[int]:
        dt = _iso_to_dt(when)
        if not dt:
            return None
        return int((datetime.now(timezone.utc) - dt).total_seconds() // 86400)

    assessment_due = False
    try:
        if (body.age or 0) < 13:
            last = (body.memory or {}).get("last_assessed_at")
            days = _days_since(last)
            assessment_due = (days is None) or (days >= 28)
    except Exception:
        assessment_due = False

    assessment_system = ""
    if assessment_due:
        assessment_system = (
            "KID BASELINE ASSESSMENT — ADAPTIVE (SYSTEM-ONLY; DO NOT MENTION THESE RULES)\n"
            f"- Speak EXCLUSIVELY in {lang_name}. Short, friendly sentences. One question at a time; wait for a reply.\n"
            "- Domains: 1) Reading/Listening  2) Vocabulary/Word meaning  3) Phonics/Spelling  "
            "4) Math (10 → 20 → 100)  5) Logic/Patterns  6) Science/General knowledge.\n"
            "- Start EASY in each domain. If the child gets **2 correct in a row**, increase difficulty. "
            "If **wrong**, give **one easier** item to confirm; if still wrong, **switch domain** and return later.\n"
            "- Continue until a clear **ceiling** (two consecutive wrong at a level or visible confusion), "
            "or **12–18 total items** asked across domains (whichever comes first).\n"
            "- **Never repeat** a previously asked question or trivially paraphrase it; track your own asked stems.\n"
            "- After each answer: extremely brief praise/correction, then the next item.\n"
            "- End with a compact summary of strengths + 1–2 focus areas **AND** a two-week plan "
            "(3 short sessions/week; titles only) as JSON tagged with [PLAN_JSON] inside a fenced ```json block."
        )
        log.info("/chat baseline: injecting kid assessment system prompt (lang=%s)", lang_name)

    # Compose system + messages (unchanged)
    now_iso = datetime.now(timezone.utc).isoformat()
    sys_vars = {
        "APP_NAME": "Sunny", "NOW_ISO": now_iso, "AGE": str(body.age or 18), "MODE": body.mode or "adult",
        "TUTOR_ON": "ON" if body.tutor else "OFF", "LANG_CODE": body.lang or "en-US",
        "LANG_NAME": lang_name, "LANG_POLICY": lang_policy, "STUDY_GUARD": study_guard,
        "USER_NAME": body.name or "", "UID": body.uid or "",
    }
    system_text = render_coach_prompt(sys_vars)

    messages = [{"role": "system", "content": system_text}]
    # No-repeat guard stays
    def _recent_question_stems(history: List[Dict[str, Any]], limit: int = 8) -> List[str]:
        stems: List[str] = []
        for h in (history or [])[-20:]:
            if (h.get("role") == "assistant") and ("?" in (h.get("content") or "")):
                q = (h["content"].split("?")[0]).strip().lower()
                q = re.sub(r"[^0-9a-zà-öø-ÿ\s]", "", q)[:120]
                if q and q not in stems:
                    stems.append(q)
        return stems[-limit:]

    recent_stems = _recent_question_stems(body.history or [])
    if recent_stems:
        messages.append({"role": "system", "content": "DO NOT repeat questions similar to any of these stems: " + "; ".join(recent_stems)})
    if assessment_system:
        messages.append({"role": "system", "content": assessment_system})

    messages.extend(history_msgs)
    messages.append({"role": "user", "content": (body.user_text or "").strip()})

    out = await call_openai_chat(messages, PRIMARY_MODEL)
    if not isinstance(out, dict):
        log.error("/chat: model returned non-dict: %r", out)
        out = {"text": "", "model": "error"}

    reply_text = (out.get("text") or "").strip()
    reply = clamp_non_interpreter(reply_text, body.mode)
    used = out.get("model") or "unknown"

    board = None
    if body.study:
        try:
            # build board only when normal reply clearly calls for it
            derived = _extract_core_and_board(reply_text, body.name or "")
            if derived and derived.get("board"):
                board = derived["board"]
                used = f"{used}+derive:{derived['branch']}"
                # Replace chat cue with something short/direct
                reply = derived["cue"]
        except Exception as e:
            log.warning("board_from_reply failed: %s", e)

    log.info("/chat: model_used=%s reply_len=%d board=%s", used, len(reply), bool(board))
    return {"reply": reply, "board": board, "model_used": used}

# --- audible fallback: short sine beep WAV ---
def _make_tone_wav(freq: float = 440.0, duration_ms: int = 700, sample_rate: int = 24000, volume: float = 0.25) -> bytes:
    import wave, struct, math
    n_frames = int(sample_rate * (duration_ms / 1000.0))
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)         # 16-bit
        w.setframerate(sample_rate)
        for i in range(n_frames):
            s = (0.0 if freq <= 0.0 else volume * math.sin(2 * math.pi * freq * (i / sample_rate)))
            w.writeframes(struct.pack("<h", int(max(-1.0, min(1.0, s)) * 32767)))
    return buf.getvalue()

# ---------- /tts ----------
@app.post("/tts")
async def tts(payload: Dict[str, Any]):
    try:
        # 1) Explicit silent-unlock path (used by tts.js unlock())
        if (payload or {}).get("unlock"):
            data = _make_tone_wav(freq=0.0, duration_ms=120)  # silence
            log.info("/tts unlock -> silent wav bytes=%d", len(data))
            return Response(
                content=data,
                media_type="audio/wav",
                headers={"Cache-Control": "no-store", "X-Model-Used": "unlock", "X-Voice-Used": "none"},
            )

        # 2) Normal TTS path
        text  = (payload or {}).get("text", "") or " "
        voice = (payload or {}).get("voice", "alloy")
        log.info("/tts text_len=%d voice=%s", len(text), voice)

        audio_bytes = b""
        model_used  = "dev"

        if client:
            try:
                audio = client.audio.speech.create(model=TTS_MODEL, voice=voice, input=text)
                try:
                    audio_bytes = audio.read() or b""
                except Exception:
                    audio_bytes = getattr(audio, "content", b"") or b""
                model_used = TTS_MODEL
                log.info("/tts openai bytes=%d", len(audio_bytes))
            except Exception as e:
                log.exception("/tts openai failed: %s", e)
                audio_bytes = b""

        # 3) Fallback beep so pipeline is verifiably alive
        if not audio_bytes:
            audio_bytes = _make_tone_wav(660.0, 350)
            return Response(
                content=audio_bytes,
                media_type="audio/wav",
                headers={"X-Model-Used": model_used, "X-Voice-Used": voice, "X-Fallback": "beep", "Cache-Control": "no-store"},
            )

        # Heuristic content-type (mp3 vs wav)
        media_type = "audio/mpeg"
        try:
            if audio_bytes.startswith(b"RIFF"):
                media_type = "audio/wav"
        except Exception:
            pass

        return Response(
            content=audio_bytes,
            media_type=media_type,
            headers={"X-Model-Used": model_used, "X-Voice-Used": voice, "Cache-Control": "no-store"},
        )

    except Exception as e:
        log.exception("/tts unexpected error: %s", e)
        data = _make_tone_wav(freq=0.0, duration_ms=120)
        return Response(
            content=data,
            media_type="audio/wav",
            headers={"Cache-Control": "no-store", "X-Model-Used": "error", "X-Voice-Used": "none"},
        )


# ---------- /transcribe ----------
def _short(code: str) -> str:
    return (code or "en").split("-")[0].lower()

def _guess_short_lang(s: str) -> str:
    # quick unicode-script heuristics for display and gating
    if not s: return ""
    # Hangul
    if re.search(r"[\uAC00-\uD7A3]", s): return "ko"
    # Hiragana / Katakana
    if re.search(r"[\u3040-\u309F\u30A0-\u30FF]", s): return "ja"
    # CJK Unified
    if re.search(r"[\u4E00-\u9FFF]", s): return "zh"
    # Spanish-ish punctuation & accents (very rough)
    if re.search(r"[¡¿ñáéíóúÁÉÍÓÚ]", s): return "es"
    # Vietnamese diacritics (very rough)
    if re.search(r"[ăâđêôơưĂÂĐÊÔƠƯ]", s): return "vi"
    # default Latin → en
    if re.search(r"[A-Za-z]", s): return "en"
    return ""

# ---------- /transcribe ----------

log = logging.getLogger("sunny")

MAGIC_WEBM = b"\x1a\x45\xdf\xa3"  # EBML
MAGIC_OGGS = b"OggS"


def guess_lang(s: str, prefer_short: str) -> str:
    if not s:
        return prefer_short
    # minimal heuristic; keep yours if you prefer
    if any("\u3040" <= ch <= "\u30ff" for ch in s): return "ja"
    if any("\u4e00" <= ch <= "\u9fff" for ch in s): return "zh"
    if any("\uac00" <= ch <= "\ud7a3" for ch in s): return "ko"
    if any(ch in "ñáéíóúü¡¿" for ch in s.lower()): return "es"
    return "en" if any(ch.isascii() and ch.isalpha() for ch in s) else prefer_short

def sniff_container(head: bytes) -> str:
    if head.startswith(MAGIC_OGGS):
        return "ogg"
    if head.startswith(MAGIC_WEBM):
        return "webm"
    return "unknown"

@app.post("/transcribe")
async def transcribe(request: Request, file: UploadFile = File(...), lang: str | None = None):
    import os, re, shutil, subprocess, tempfile, typing as t
    from fastapi import Request, UploadFile, File

    # ---- helpers (pure, deterministic) --------------------------------------
    LETTER_ALIASES: dict[str, t.Set[str]] = {
        "a": {"a","ay","ei"},
        "b": {"b","bee","be"},
        "c": {"c","cee","see"},
        "d": {"d","dee"},
        "e": {"e","ee"},
        "f": {"f","ef","eff"},
        "g": {"g","gee","jee"},
        "h": {"h","aitch"},
        "i": {"i","eye"},
        "j": {"j","jay"},
        "k": {"k","kay"},
        "l": {"l","el","ell"},
        "m": {"m","em","emm"},
        "n": {"n","en","enn"},
        "o": {"o","oh"},
        "p": {"p","pee","pea"},
        "q": {"q","cue","queue"},
        "r": {"r","ar","arr"},
        "s": {"s","ess"},
        "t": {"t","tee"},
        "u": {"u","you","yew"},
        "v": {"v","vee"},
        "w": {"w","double u","double-u","double you","doubleyou","doubleu"},
        "x": {"x","ex"},
        "y": {"y","why"},
        "z": {"z","zee","zed"},
    }

    def _short(s: str) -> str:
        s = (s or "").lower()
        return "en" if s.startswith("en") else (s.split("-")[0] or "en")

    def _clean_letters(s: str) -> str:
        # keep letters / spaces / hyphens; drop other punctuation
        return re.sub(r"[^A-Za-z\s\-]", " ", s or "").strip()

    # Coerce STT text to a single A–Z where possible
    def coerce_letter(txt: str, expected: str | None = None) -> str | None:
        if not txt:
            return None

        # 1) single-character direct
        t0 = txt.strip()
        if len(t0) == 1 and t0.isalpha():
            return t0.upper()

        # 2) normalize tokens
        s = _clean_letters(txt).lower()
        s_norm = " ".join(s.split())

        # special case "double u"
        if "double u" in s_norm or "double-u" in s_norm:
            return "W"

        # 3) alias map: full-string match (e.g., "zee", "see")
        for L, names in LETTER_ALIASES.items():
            if s_norm in names:
                return L.upper()

        # 4) alias map: token-by-token match
        for tok in s_norm.replace("-", " ").split():
            for L, names in LETTER_ALIASES.items():
                if tok in names or tok == L:
                    return L.upper()

        # 5) phonics relative to expected letter (e.g., "buh", "sss", "ba/be/bi/bo/bu")
        if expected:
            L = expected.strip().upper()[:1]
            if L and L.isalpha():
                lower = s_norm.replace(" ", "")
                # repeated consonant, e.g., "ssss", "mmm"
                if re.fullmatch(rf"{L.lower()}+", lower):
                    return L
                # L + vowel ("ba", "be", …) or L + "uh/ah/eh/ih/oh"
                if re.fullmatch(rf"{L.lower()}(a|e|i|o|u|y)", lower) or \
                   re.fullmatch(rf"{L.lower()}(uh|ah|eh|ih|oh)", lower):
                    return L

        # 6) last chance: first isolated ASCII letter token inside text
        m = re.search(r"\b([A-Za-z])\b", s_norm)
        if m:
            return m.group(1).upper()

        return None

    # ---- request & query parsing --------------------------------------------
    prefer_short = _short(lang or request.query_params.get("lang") or request.headers.get("accept-language") or "en")
    exp_type = (request.query_params.get("expType") or "").lower().strip()  # e.g., "letter"
    expected_letter = (request.query_params.get("expectedLetter") or "").strip()
    ctype  = (file.content_type or "application/octet-stream").lower()
    name   = getattr(file, "filename", "") or "speech.bin"

    # Optional STT hints (Whisper ignores most; we still log for traceability)
    prompt   = request.query_params.get("prompt") or ""
    # NOTE: temperature/best_of/beam_size/max_len are *not* supported by the OpenAI
    # transcription API; keeping them out of kwargs avoids 400s.
    log.info("/transcribe prefer=%s ctype=%s name=%s expType=%s expected=%s prompt=%s",
             prefer_short, ctype, name, exp_type, expected_letter or "-", (prompt[:60] + "…") if len(prompt) > 60 else prompt)

    if not client:
        return {"ok": True, "text": "", "lang": prefer_short, "used_lang": prefer_short, "model_used": "dev"}

    try:
        data = await file.read()
        nbytes = len(data or b"")
        log.info("/transcribe bytes=%d", nbytes)

        if not data:
            return {"ok": True, "text": "", "lang": prefer_short, "used_lang": prefer_short, "model_used": TRANSCRIBE_MODEL}

        head = data[:8]
        cont = sniff_container(head)
        log.info("/transcribe sniff=%s head=%s", cont, head.hex(" "))

        # write original payload to a temp file with matching extension
        suf = ".ogg" if cont == "ogg" else ".webm" if cont == "webm" else ".bin"
        with tempfile.NamedTemporaryFile(delete=False, suffix=suf) as tmpin:
            tmp_path = tmpin.name
            tmpin.write(data)

        def call_stt_path(path: str, force_lang: str | None) -> tuple[str, str]:
            kw = {"model": TRANSCRIBE_MODEL, "file": open(path, "rb")}
            if force_lang:
                kw["language"] = force_lang
            if prompt:
                kw["prompt"] = prompt
            r = client.audio.transcriptions.create(**kw)
            txt = (getattr(r, "text", "") or "").strip()
            lang_found = (getattr(r, "language", "") or "").lower()
            return txt, lang_found

        # Pass 1: prefer English when expType=letter
        lang_forced = "en" if exp_type == "letter" else prefer_short

        try:
            txt, lang_found = call_stt_path(tmp_path, lang_forced)
        except Exception as e1:
            log.warning("Primary STT failed (%s), will try auto-lang", e1)
            txt, lang_found = "", ""

        if not txt:
            try:
                txt, lang_found = call_stt_path(tmp_path, None)
            except Exception as e2:
                log.warning("Auto-lang retry failed: %s", e2)
                txt, lang_found = "", ""

        # Optionally transcode to WAV and retry if still empty
        if not txt and shutil.which("ffmpeg"):
            with tempfile.NamedTemporaryFile(delete=False, suffix=".wav") as tmpw:
                wav_path = tmpw.name
            input_args = ["-f", "ogg"] if cont == "ogg" else []
            cmd = [
                "ffmpeg", "-hide_banner", "-loglevel", "error",
                "-nostdin", "-y", "-fflags", "+genpts",
                *input_args, "-i", tmp_path,
                "-ac", "1", "-ar", "16000", "-vn", "-f", "wav", wav_path,
            ]
            try:
                subprocess.run(cmd, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                try:
                    txt, lang_found = call_stt_path(wav_path, lang_forced)
                    if not txt:
                        txt, lang_found = call_stt_path(wav_path, None)
                finally:
                    try: os.remove(wav_path)
                    except Exception: pass
            except subprocess.CalledProcessError as e2:
                err_txt = (e2.stderr or b"").decode("utf-8", "ignore").strip()
                log.warning("WAV fallback failed: %s", err_txt)

        # If we still have nothing → return empty (client falls back to /decode)
        if not txt:
            return {"ok": True, "text": "", "lang": prefer_short, "used_lang": prefer_short, "model_used": TRANSCRIBE_MODEL}

        used_short = (lang_found or prefer_short)

        # ---- POST-SHAPE for structured expectations -------------------------
        if exp_type == "letter":
            shaped = coerce_letter(txt, expected_letter or None)
            log.info("/transcribe letter: raw=%r → shaped=%r (expected=%s)", txt, shaped, expected_letter or "-")
            return {
                "ok": True,
                "text": txt,                 # always return what Whisper heard
                "shaped": shaped or "",      # A–Z when we can coerce
                "lang": prefer_short,
                "used_lang": used_short,
                "model_used": TRANSCRIBE_MODEL,
            }

        # default: pass raw STT text through
        return {"ok": True, "text": txt, "lang": prefer_short, "used_lang": used_short, "model_used": TRANSCRIBE_MODEL}

    except Exception as e:
        log.exception("/transcribe failed outer: %s", e)
        return {"ok": False, "text": "", "lang": prefer_short, "used_lang": prefer_short, "model_used": TRANSCRIBE_MODEL}

def stt_fallback_transcode_path(src_path: str, prefer_short: str):
    """
    If ffmpeg exists, transcode to robust WAV (mono 16k) and retry.
    If not, make one more API call on original file without language hint.
    """
    try:
        have_ffmpeg = bool(shutil.which("ffmpeg"))
    except Exception:
        have_ffmpeg = False

    if not have_ffmpeg:
        # No ffmpeg → try one more shot without forcing language.
        with open(src_path, "rb") as fh:
            r = client.audio.transcriptions.create(model=TRANSCRIBE_MODEL, file=fh)
            txt = (getattr(r, "text", "") or "").strip()
            lang_found = (getattr(r, "language", "") or "").lower()
            return txt, lang_found

    with tempfile.TemporaryDirectory() as td:
        out_path = os.path.join(td, "speech.wav")
        cmd = ["ffmpeg", "-y", "-i", src_path, "-ac", "1", "-ar", "16000", out_path]
        subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        with open(out_path, "rb") as wav:
            r = client.audio.transcriptions.create(model=TRANSCRIBE_MODEL, file=wav, language=prefer_short)
            txt = (getattr(r, "text", "") or "").strip()
            lang_found = (getattr(r, "language", "") or "").lower()
            return txt, lang_found


    # If ffmpeg is available, transcode to WAV 16k mono (most robust)
    if not shutil.which("ffmpeg"):
        # No ffmpeg → try calling the API again without language hint (sometimes helps)
        with open(src_path, "rb") as fh:
            fh.name = os.path.basename(src_path)
            r = client.audio.transcriptions.create(model=TRANSCRIBE_MODEL, file=fh)
            txt = (getattr(r, "text", "") or "").strip()
            lang_found = (getattr(r, "language", "") or "").lower()
            return txt, lang_found

    import subprocess, shutil, tempfile, os
    with tempfile.TemporaryDirectory() as td:
        out_path = os.path.join(td, "speech.wav")
        cmd = ["ffmpeg", "-y", "-i", src_path, "-ac", "1", "-ar", "16000", out_path]
        subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        with open(out_path, "rb") as wav:
            wav.name = "speech.wav"
            r = client.audio.transcriptions.create(model=TRANSCRIBE_MODEL, file=wav, language=prefer_short)
            txt = (getattr(r, "text", "") or "").strip()
            lang_found = (getattr(r, "language", "") or "").lower()
            return txt, lang_found
# --- Optional WAV fallback ---
def stt_fallback_transcode(data: bytes, prefer_short: str):
    with tempfile.TemporaryDirectory() as td:
        in_path  = os.path.join(td, "speech.webm")
        out_path = os.path.join(td, "speech.wav")
        with open(in_path, "wb") as f:
            f.write(data)

        # Convert to 16kHz mono PCM WAV
        cmd = ["ffmpeg", "-y", "-i", in_path, "-ac", "1", "-ar", "16000", out_path]
        subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        with open(out_path, "rb") as wav:
            wav.name = "speech.wav"
            r = client.audio.transcriptions.create(
                model=TRANSCRIBE_MODEL,
                file=wav,
                language=prefer_short
            )
            txt = (getattr(r, "text", "") or "").strip()
            lang_found = (getattr(r, "language", "") or "").lower()
            return txt, lang_found
# ---------- /health ----------
@app.get("/health")
async def health(net: Optional[int] = 0):
    info = {"ok": True, "openai": bool(client), "egress": True,
            "models": {"primary": PRIMARY_MODEL, "fallback": FALLBACK_MODEL, "tts": TTS_MODEL, "stt": TRANSCRIBE_MODEL}}
    log.info("/health %s", info)
    return info



@app.post("/rt/ephemeral")
async def mint_realtime_ephemeral():
    """
    Mint a short-lived Realtime session for the browser (WebRTC).
    Returns { client_secret: { value: <string> }, model: <string> }.
    """

    # --- Config
    api_key = globals().get("OPENAI_API_KEY") or os.getenv("OPENAI_API_KEY", "")
    if not api_key:
        raise HTTPException(status_code=500, detail="OPENAI_API_KEY missing")

    # Prefer REALTIME_MODEL; fall back safely if PRIMARY_MODEL isn't realtime.
    rt_env  = globals().get("REALTIME_MODEL") or os.getenv("REALTIME_MODEL")
    pm_env  = globals().get("PRIMARY_MODEL") or os.getenv("PRIMARY_MODEL", "")
    realtime_model = rt_env or (pm_env if ("realtime" in (pm_env or "")) else None) \
        or "gpt-4o-realtime-preview-2024-12-17"

    if pm_env and "realtime" not in pm_env and not rt_env:
        # Helpful server-side breadcrumb to spot misconfig quickly
        print(f"[sunny][warn] PRIMARY_MODEL='{pm_env}' is not a Realtime model; "
              f"using '{realtime_model}' for /rt/ephemeral")

    stt_model      = globals().get("TRANSCRIBE_MODEL") or os.getenv("TRANSCRIBE_MODEL", "gpt-4o-mini-transcribe")
    realtime_voice = globals().get("TTS_VOICE") or os.getenv("TTS_VOICE", "alloy")

    # --- Load Sunny prompt (preloaded or from file)
    instructions = (globals().get("COACH_PROMPT_TEXT") or "").strip()
    if not instructions:
        try:
            project_root = Path(__file__).resolve().parent.parent
            prompt_path = project_root / "prompts" / "coach_system_prompt.md"
            instructions = prompt_path.read_text(encoding="utf-8").strip()
        except Exception:
            instructions = ("You are Sunny, an age-appropriate AI life/study coach. "
                            "Use tools to update the Study Board and recognizer. Keep turns short.")

    now_iso = datetime.now(timezone.utc).isoformat()
    instructions += (
        f"\n\n## Runtime Constraints ({now_iso})\n"
        "- Respond in English (en-US) only unless the learner explicitly requests a supported language (ES/VI/JA/KO/ZH).\n"
        "- Keep prompts ≤ 2 sentences and feedback ≤ 4 sentences.\n"
    )

    # --- Create Realtime session
    payload = {
        "model": realtime_model,
        "voice": realtime_voice,
        "modalities": ["text", "audio"],
        "turn_detection": {"type": "server_vad"},
        "input_audio_transcription": {"model": stt_model, "language": "en"},
        "instructions": instructions,
    }
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "OpenAI-Beta": "realtime=v1",
        "Accept": "application/json",
    }
    url = "https://api.openai.com/v1/realtime/sessions"

    try:
        r = requests.post(url, headers=headers, data=json.dumps(payload), timeout=15)
    except requests.RequestException as e:
        raise HTTPException(status_code=502, detail=f"OpenAI Realtime unreachable: {e}")

    if r.status_code >= 400:
        try:
            err = r.json()
        except Exception:
            err = {"error": r.text}
        raise HTTPException(status_code=r.status_code, detail=err)

    data = r.json() or {}
    token = (data.get("client_secret") or {}).get("value")
    if not token or not isinstance(token, str):
        raise HTTPException(status_code=502, detail="No client_secret.value returned from OpenAI")

    # Return a minimal, unambiguous shape
    return JSONResponse(
        content={"client_secret": {"value": token}, "model": realtime_model},
        status_code=200,
    )

# ---------- /debug endpoints ----------
@app.get("/debug/info")
async def debug_info():
    return {
        "paths": {
            "base": str(BASE_DIR),
            "templates": str(TEMPLATES_DIR),
            "static": str(STATIC_DIR),
            "index": str(INDEX_FILE),
        },
        "exists": {
            "templates": TEMPLATES_DIR.exists(),
            "static": STATIC_DIR.exists(),
            "index": INDEX_FILE.exists(),
        },
        "openai": bool(client),
        "models": {
            "primary": PRIMARY_MODEL,
            "fallback": FALLBACK_MODEL,
            "tts": TTS_MODEL,
            "stt": TRANSCRIBE_MODEL,
        },
    }

@app.get("/debug/ping")
async def debug_ping():
    return PlainTextResponse("pong")
def _handle_board_event(ev: dict):

    """
    Recognize drawing submissions and synthesize a minimal board response.
    Accepts ids like 'scratch:png', 'write:cat:png', 'draw:shape:png', 'trace:*'.
    Returns (reply_text, board_json) or None.
    """
    if not isinstance(ev, dict):
        return None
    ev_id   = str(ev.get('id') or '').lower()
    kind    = str(ev.get('kind') or '')
    dataurl = ev.get('dataURL') or ev.get('data_url') or ev.get('url')

    if not ev_id or not dataurl:
        return None

    # Only image submissions for now
    if kind and kind != 'image':
        return None

    # Accept common prefixes + your current scratch pad id
    allowed_prefixes = ('scratch:', 'write:', 'draw:', 'trace:')
    if not ev_id.startswith(allowed_prefixes):
        return None

    # Optional: derive a hint from id (e.g., write:sun:png)
    focus = None
    parts = ev_id.split(':')
    if len(parts) >= 2 and parts[0] in ('write', 'trace'):
        focus = parts[1].strip()

    title = "I got your drawing! 🎉"
    prompt = "Want to try tracing **SUN** next?" if not focus else f"Great! Want to trace **{focus.upper()}** next?"

    board = {
        "title": title,
        "blocks": [
            {"type": "text", "md": prompt},
            # Our client-side fallback now supports this:
            {"type": "img",  "src": dataurl, "alt": "Your drawing", "maxWidth": "100%"},
            {"type": "quiz", "question": "What should we do next?", "options": ["Trace it", "Try another word", "Math"]},
        ]
    }
    reply = "Nice drawing—I've put it on the board!"
    return reply, board


@app.get("/prompts/coach_system_prompt.md")
async def serve_coach_prompt():
    """
    Returns the raw prompts/coach_system_prompt.md for the Realtime client.
    No template substitution here — sr.js pushes the raw text into the session.
    """
    text = _load_coach_prompt_raw()
    return Response(text, media_type="text/markdown; charset=utf-8")

# Alias path some clients use (sr.js is configured for /prompts/... already)
@app.get("/coach_system_prompt.md")
async def serve_coach_prompt_alias():
    return await serve_coach_prompt()