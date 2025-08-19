"""
Sunny backend – FastAPI
BASELINE-PRESERVING CONTRACT (Miss Sunny)

- Scope: Only fix the described bug(s) or add the described feature(s). No refactors unless explicitly requested.
- Invariants (MUST NOT BREAK):
  • DOM IDs, event listeners, and function signatures used by the app
  • SpeechRecognition lifecycle (ensureSRStart/stopSR), TTS cooldown, echo-guard
  • Study Board renderers (JSON + text), boardPinned logic, auto-continue gate
  • Mode toggles (Study/Interpreter/Tutor) + Voice toggle behavior
  • Inactivity auto-pause watchdog
- Allowed edits: Inside clearly marked PATCH blocks or new functions. If edit outside is necessary, propose first.
- Output format required:
  1) PLAN: what will change and what will not
  2) PATCHES: unified diffs or copy-paste blocks with PATCH tags
  3) WHY SAFE: how invariants are preserved
  4) REGRESSION CHECKS: how to manually verify the majors still work
- No deletions of working code without explicit approval. Prefer additive changes or narrow replacements inside PATCH markers.

RESPONSE TEMPLATE REQUIRED
- PLAN
- PATCHES
- WHY SAFE
- REGRESSION CHECKS
- ROLLBACK INSTRUCTIONS (how to revert to previous behavior)

CONTEXT: (brief)
BUG/FEATURE: (what’s wrong / what to add)
NON-GOALS: (things we must not change)
FILES: (exact paths allowed to change)
CONTRACT: Use the BASELINE-PRESERVING CONTRACT.
INVARIANTS: (paste or reference the list above)
ACCEPTANCE CRITERIA:
  - [ ] (behavior) still works
  - [ ] (bug) is gone
  - [ ] No console errors/warnings introduced
OUTPUT: Use the RESPONSE TEMPLATE REQUIRED.
"""

# =========================
# Standard & third-party
# =========================
import os
import re
import json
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

PRIMARY_MODEL    = os.getenv("PRIMARY_MODEL", "gpt-4o")
FALLBACK_MODEL   = os.getenv("FALLBACK_MODEL", "gpt-4o-mini")
TTS_MODEL        = os.getenv("TTS_MODEL", "gpt-4o-mini-tts")
TTS_VOICE        = os.getenv("TTS_VOICE", "alloy")
TRANSCRIBE_MODEL = os.getenv("TRANSCRIBE_MODEL", "gpt-4o-mini-transcribe")
CORS_ALLOWED     = os.getenv("ALLOWED_ORIGINS", "*").split(",")

MAX_IMAGE_MB = int(os.getenv("MAX_IMAGE_MB", "6"))
MAX_PDF_MB   = int(os.getenv("MAX_PDF_MB", "12"))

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
origins = [o.strip() for o in os.getenv("ALLOWED_ORIGINS", "*").split(",") if o.strip()]
allow_creds = origins != ["*"]  # only allow credentials when not wildcard

app.add_middleware(
    CORSMiddleware,
    allow_origins=origins if origins != ["*"] else ["*"],
    allow_credentials=allow_creds,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

# OpenAI client (env-based)
oai = OpenAI(timeout=30.0)

# helpers
# ===== Study Board helpers (schema + extraction) =====

BOARD_TAG_OPEN  = "<STUDY_BOARD>"
BOARD_TAG_CLOSE = "</STUDY_BOARD>"

def _find_json_object(s: str) -> str | None:
    """
    Extract the first top-level {...} JSON object from a string.
    Handles code fences or extra text around it.
    """
    if not s:
        return None
    # strip code fences if present
    ss = s.strip()
    if ss.startswith("```"):
        # remove leading ```... and trailing ```
        ss = ss.split("```", 2)
        ss = ss[1] if len(ss) == 3 else s
    # scan for balanced braces
    depth = 0
    start = -1
    for i, ch in enumerate(ss):
        if ch == "{":
            if depth == 0:
                start = i
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0 and start != -1:
                return ss[start:i+1]
    return None

def extract_board_from_text(raw: str) -> tuple[str, dict | None]:
    """
    Look for <STUDY_BOARD> ... </STUDY_BOARD> and parse JSON inside.
    Return (text_without_board_block, board_dict_or_None)
    """
    if not raw:
        return raw, None
    m = re.search(rf"{re.escape(BOARD_TAG_OPEN)}(.*?){re.escape(BOARD_TAG_CLOSE)}", raw, flags=re.S)
    if not m:
        return raw, None
    inside = (m.group(1) or "").strip()
    obj_str = _find_json_object(inside) or inside
    board = None
    try:
        board = json.loads(obj_str)
    except Exception:
        board = None
    # strip the whole tag block from the text
    text_wo = (raw[:m.start()] + raw[m.end():]).strip()
    return text_wo, board
# board_guidance function
def board_guidance(age: int) -> str:
    header = (
        "When StudyMode or TutorMode is ON, after your short reply you MUST also output a STUDY BOARD JSON "
        "between <STUDY_BOARD> and </STUDY_BOARD> (no backticks, no commentary inside). "
        f"Audience is around age {age}. Be concrete, visual, and friendly.\n"
        "Use ONE of these top-level kinds, or wrap multiple sections in kind:'lesson'.\n"
    )
    schema = (
        "{\n"
        '  "kind": "lesson | code | diagram | steps | quiz | number_line | ten_frame | shapes | spelling | formula | list",\n'
        '  "title": "short label",\n'
        '  "items": [                     // optional (used by lesson or list)\n'
        '    {"kind":"steps","data":{"items":["Step 1","Step 2"]}},\n'
        '    {"kind":"quiz","data":{"question":"?","choices":["A","B","C"],"answerIndex":1,"rationale":"Why"}}\n'
        '  ],\n'
        '  "data": {                      // kind-specific\n'
        '    // code (any language)\n'
        '    "language": "python",\n'
        '    "code": "print(\\"hello\\")",\n'
        '    "highlights": ["Key point 1","Key point 2"],\n'
        '    "wave": {                    // optional WaveDrom for digital timing/protocols\n'
        '      "signal": [ {"name":"clk","wave":"p...."}, {"name":"mosi","wave":"x.01x"} ],\n'
        '      "config": {"hscale":2}\n'
        '    },\n'
        '    // diagram (Mermaid)\n'
        '    "mermaid": "flowchart LR; A-->B; B-->C;",\n'
        '    // steps\n'
        '    "items": ["First","Next","Then"],\n'
        '    // quiz\n'
        '    "question":"2+3=?", "choices":["4","5","6"], "answerIndex":1, "rationale":"2 plus 3 is 5.",\n'
        '    // number_line / ten_frame / shapes / spelling / formula (unchanged from earlier)\n'
        '    "min":0, "max":10, "tick":1, "path":[{"from":2,"to":5,"label":"+3"}],\n'
        '    "count":7, "second_count":3,\n'
        '    "shapes":[{"type":"circle","cx":0.5,"cy":0.5,"r":0.35}],\n'
        '    "word":"CAT", "letters":["C","A","T"],\n'
        '    "latex":"a^2+b^2=c^2"\n'
        "  }\n"
        "}\n"
        "Rules:\n"
        "- Keep JSON concise (200–800 chars). No Markdown fences.\n"
        "- Prefer kid-friendly visuals for young children (number lines, ten-frames, big letters, simple diagrams).\n"
        "- If multiple sections help, use kind:'lesson' and put each section as an item (steps, quiz, number_line, code, diagram…).\n"
        "Examples:\n"
        "<STUDY_BOARD>{\"title\":\"Dijkstra in Python\",\"kind\":\"code\",\"data\":{\"language\":\"python\",\"code\":\"import heapq\\n# ...\",\"highlights\":[\"Use a min-heap\",\"O(E log V)\"]}}</STUDY_BOARD>\n"
        "<STUDY_BOARD>{\"title\":\"HTTP Request Flow\",\"kind\":\"diagram\",\"data\":{\"mermaid\":\"sequenceDiagram\\nC->>S: GET /\\nS-->>C: 200 OK\"}}</STUDY_BOARD>\n"
        "<STUDY_BOARD>{\"title\":\"Subtraction with Regrouping\",\"kind\":\"lesson\",\"items\":[{\"kind\":\"steps\",\"data\":{\"items\":[\"Line up\",\"Borrow if needed\",\"Subtract\"]}},{\"kind\":\"quiz\",\"data\":{\"question\":\"42−19?\",\"choices\":[\"13\",\"21\",\"23\",\"31\"],\"answerIndex\":2,\"rationale\":\"Borrow: 12−9=3; 3−1=2 → 23.\"}},{\"kind\":\"number_line\",\"data\":{\"min\":0,\"max\":50,\"tick\":5,\"path\":[{\"from\":19,\"to\":42,\"label\":\"+23\"}]}}]}</STUDY_BOARD>"
    )
    return header + schema
# end of board_guidance
def detect_board_intents(text: str) -> dict:
    """Lightweight keyword flags to bias the STUDY_BOARD kind."""
    t = (text or "").lower()

    lang_terms = [
        "python","javascript","typescript","node","c++","cpp","c#","csharp","java","go","golang",
        "rust","swift","kotlin","ruby","php","html","css","sql","bash","shell","powershell","r",
        "matlab","verilog","systemverilog","vhdl","assembly","asm","scala","haskell","elixir"
    ]
    wants_code = any(kw in t for kw in lang_terms) or any(kw in t for kw in ["code","function","class","snippet"])

    # Digital protocol / timing vibes
    wave_terms = ["waveform","timing","clock","protocol","spi","i2c","uart","i²c","posedge","negedge","miso","mosi","sclk","sck","chip select","cs"]
    wants_wave = any(kw in t for kw in wave_terms)

    diagram_terms = ["diagram","flowchart","sequence diagram","state machine","mermaid","uml","class diagram","activity diagram","timeline","erd","architecture"]
    wants_diagram = any(kw in t for kw in diagram_terms)

    quiz_terms = ["quiz","test me","check me","your turn","practice question","quick check","multiple choice"]
    wants_quiz = any(kw in t for kw in quiz_terms)

    return {"code": wants_code, "wave": wants_wave, "diagram": wants_diagram, "quiz": wants_quiz}

# --- Image MIME normalization + optional transcode ---
ALLOWED_IMAGE_MIMES = {"image/png", "image/jpeg", "image/webp", "image/gif"}

def normalize_image_mime(mime: str, filename: str) -> str:
    m = (mime or "").lower().strip()
    ext = Path((filename or "")).suffix.lower()
    # Map common non-standard labels to supported ones
    if m in {"image/jpg", "image/pjpeg", "image/jfif", "image/pjpg"} or ext in {".jpg", ".jpeg", ".jfif", ".pjpg"}:
        return "image/jpeg"
    if m in {"image/x-png", "image/png"} or ext == ".png":
        return "image/png"
    if m in {"image/webp"} or ext == ".webp":
        return "image/webp"
    if m in {"image/gif"} or ext == ".gif":
        return "image/gif"
    return m or "application/octet-stream"

def transcode_to_supported_if_needed(data: bytes, mime: str) -> tuple[bytes, str]:
    """
    If mime isn’t in OpenAI’s allowed set, try to decode with PIL and re-encode
    to PNG or JPEG in-memory. Returns (bytes, new_mime) or (original, mime).
    """
    if mime in ALLOWED_IMAGE_MIMES:
        return data, mime
    if not HAVE_PIL:
        return data, mime
    try:
        img = Image.open(BytesIO(data))
        out = BytesIO()
        # Preserve alpha with PNG; otherwise JPEG
        if img.mode in ("RGBA", "LA", "P"):
            img.save(out, format="PNG", optimize=True)
            return out.getvalue(), "image/png"
        else:
            img = img.convert("RGB")
            img.save(out, format="JPEG", quality=92, optimize=True)
            return out.getvalue(), "image/jpeg"
    except Exception:
        return data, mime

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

# compose_message function
def compose_messages(payload: dict) -> list:
    """
    Build the chat messages with:
      - Proactive, demo-first teaching when payload['proactive_teach'] is true
      - History capped to last 8 turns (none in interpreter mode)
      - Ultra-short nudge behavior
      - Safe caps on user_text length
      - Study Board guidance when study/tutor mode is on
    """
    sys = build_session_prompt(payload)
    proactive = bool(payload.get("proactive_teach") or payload.get("no_wait_confirm"))
    interpreter = bool(payload.get("interpreter"))

    messages: list[dict] = [{"role": "system", "content": sys}]

    # Conversation style rules
    # ==== PATCH: kid mastery → add targeted system guidance safely ====
    sys_additions = []
    kid_mastery = payload.get("kid_mastery") or {}
    if isinstance(kid_mastery, dict) and kid_mastery:
        mastered = [k for k, v in kid_mastery.items() if isinstance(v, dict) and v.get("mastered")]
        if mastered:
            sys_additions.append("KidMastery: Mastered topics → " + ", ".join(mastered[:20]))
        sys_additions.append("For kids: avoid repeating mastered topics. Prefer the next unmastered skill; only brief spaced review.")
    if sys_additions:
        messages.append({"role": "system", "content": "\n".join(sys_additions)})
    # ==== /PATCH ====

    if proactive:
        messages.append({
            "role": "system",
            "content": (
                "Proactive teaching for a young child:\n"
                "- Do NOT wait for permission like 'yes/ok'. Keep going with tiny, concrete steps.\n"
                "- DEMONSTRATE first, then end with a micro prompt like 'Your turn: …'.\n"
                "- Use kid-friendly language; avoid meta talk and long paragraphs.\n"
                "- Spoken reply must be ultra short (≤20 words). Put details on the board."
            )
        })
    else:
        messages.append({
            "role": "system",
            "content": "Keep replies very concise: at most two short sentences, TTS-friendly."
        })

    # Interpreter mode: translate only the most recent utterance
    if interpreter:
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
    user_text = (payload.get("user_text") or "").strip()
    if len(user_text) > 1200:  # safety cap on very long pastes
        user_text = user_text[:1200]

    include_seed = bool(payload.get("include_seed") or False)
    no_reply     = bool(payload.get("no_reply") or False)

    # Seed greeting (skip in interpreter mode)
    if include_seed and not interpreter:
        name_full = (payload.get("name") or "Friend").strip()
        first     = _first_name(name_full)
        age       = int(payload.get("age") or 18)
        lang      = (payload.get("lang") or "en-US")
        you       = _vn_addr(age, payload.get("sex") or "unknown")

        if proactive:
            # First message rule for kids: greet + immediate tiny demo + 'Your turn'
            messages.append({
                "role": "system",
                "content": (
                    "First message must greet by first name, then immediately DEMONSTRATE a tiny step, "
                    "ending with 'Your turn: …'. Do not ask for permission."
                )
            })

        if lang.lower() == "vi-vn":
            if proactive:
                seed = (
                    f"Chào {you} {first}! Mình làm mẫu thật nhanh rồi đến lượt em nhé. "
                    f"Kết thúc bằng 'Lượt em: …'."
                )
            else:
                style = "gia sư" if age < 18 else "huấn luyện"
                seed = (
                    f"Mở đầu thật ngắn bằng “Chào {you} {first}!”. "
                    f"Giữ {style}, 1–2 câu ngắn, dễ đọc TTS. "
                    f"Hỏi đúng 1 câu ngắn để bắt đầu. Không nhắc đến tuổi."
                )
        else:
            if proactive:
                seed = (
                    f"Hi, {first}! Show one tiny example first, then end with 'Your turn: …'. "
                    f"Don’t ask for permission."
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
    elif no_reply and not user_text and not interpreter:
        if proactive:
            messages.append({
                "role": "system",
                "content": (
                    "Nudge mode (kid): continue with the next tiny demo and end with 'Your turn: …'. "
                    "No permission checks. Spoken reply ≤15 words."
                )
            })
            messages.append({
                "role": "user",
                "content": "Learner is quiet. Move to the next micro-step and prompt their turn."
            })
        else:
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
        if proactive:
            messages.append({
                "role": "system",
                "content": (
                    "Continue proactively: show a tiny example, then 'Your turn: …'. "
                    "Avoid 'Do you want to…' or 'Can you…' prompts."
                )
            })

    # If we're teaching, require a STUDY_BOARD JSON after the short reply
        # --- NEW: detect board intents from user text + recent history -------------
    ctx_parts = [user_text]
    for turn in (payload.get("history") or [])[-4:]:
        ctx_parts.append(turn.get("text") or "")
    intents = detect_board_intents(" ".join(filter(None, ctx_parts)))

        # If we're teaching, require a STUDY_BOARD JSON after the short reply
    if (payload.get("study") or payload.get("tutor")) and not interpreter:
        age_hint = int(payload.get("age") or 8)
        messages.append({"role": "system", "content": board_guidance(age_hint)})

        # NEW: compact, intent-specific nudges for the board kind
        hints = []
        if intents.get("code"):
            hints.append("For programming topics, use kind:'code' with {language:'<lang>', code:'<snippet>', highlights:[...]}.")
            if intents.get("wave"):
                hints.append("If timing/protocol is involved, include 'wave' (WaveDrom JSON) under data to show signals.")
        if intents.get("diagram"):
            hints.append("If a diagram helps, use kind:'diagram' with data.mermaid (Mermaid syntax).")
        if intents.get("quiz"):
            hints.append("End with a quick 'quiz' (one multiple-choice question).")

        if hints:
            messages.append({"role": "system", "content": "Board hints:\n- " + "\n- ".join(hints)})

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

    voice = (data.get("voice") or TTS_VOICE or "alloy").strip() or "alloy"

    # We always serve MP3 to maximize Safari/iOS compatibility.
    fmt  = "mp3"
    mime = "audio/mpeg"

    print(f"[tts] model={TTS_MODEL} voice={voice} fmt={fmt} len(text)={len(text)}")

    last_exc = None
    for attempt in range(3):
        try:
            # NOTE: no 'format' arg here — this SDK version doesn’t support it
            with oai.audio.speech.with_streaming_response.create(
                model=TTS_MODEL,
                voice=voice,
                input=text,
            ) as resp:
                audio_bytes = resp.read()

            return Response(
                content=audio_bytes,
                media_type=mime,
                headers={
                    "Cache-Control": "no-store",
                    "Accept-Ranges": "bytes",   # helps Safari
                    "Content-Length": str(len(audio_bytes)),
                },
            )

        except Exception as e:
            last_exc = e
            msg = (str(e) or "").lower()
            transient = any(k in msg for k in ("timeout", "connection", "temporar", "rate limit"))
            print(f"[tts] attempt {attempt+1} failed: {type(e).__name__}: {e}")
            if attempt < 2 and transient:
                await asyncio.sleep(0.5 * (2 ** attempt))
                continue
            break

    return PlainTextResponse(
        f"TTS failed: {type(last_exc).__name__}: {last_exc}",
        status_code=502
    )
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

    # NEW: proactive flags (default ON for ≤7yo in study/tutor mode)
    proactive_teach = bool(body.get("proactive_teach") or ((age <= 7) and (study or tutor)))
    no_wait_confirm = bool(body.get("no_wait_confirm") or proactive_teach)

    # Carry client-provided memory (cheap: no server reads)
    memory_summary = (body.get("memory") or "").strip()
    goals = body.get("goals") or []
    prefs = body.get("prefs") or {}

    # NEW: objective fallback if the client didn’t send one
    objective = (
        body.get("objective")
        or ("Proactive, step-by-step teaching for a 4–6 year old. Do NOT wait for verbal confirmation; keep going with tiny steps, visuals, and board-friendly content."
            if proactive_teach else
            "gentle warm-up assessment")
    )

    session_payload = {
        "name": name,
        "age": age,
        "mode": mode,
        "objective": objective,              # <- uses proactive default
        "lang": session_lang,
        "sex": sex,
        "study": study,
        "interpreter": interpreter,
        "tutor": tutor,
        "history": body.get("history") or [],
        "user_text": body.get("user_text") or "",
        "include_seed": bool(body.get("include_seed") or False),
        "no_reply": bool(body.get("no_reply") or False),

        # NEW: pass the proactive flags into the composer
        "proactive_teach": proactive_teach,
        "no_wait_confirm": no_wait_confirm,
        "kid_mastery": body.get("kid_mastery") or {},

        # memory blob (sent by client)
        "memory": memory_summary,
        "goals": goals,
        "prefs": prefs,
    }

    messages = compose_messages(session_payload)

    text = ""
    model_used = PRIMARY_MODEL

    try:
	# Primary call
        resp = oai.chat.completions.create(
        model=PRIMARY_MODEL,
        messages=messages,
        temperature=0.2 if interpreter else 1.0,
        max_tokens=420, # was 220
        )
        text = (resp.choices[0].message.content or "").strip()
    except Exception as e:
        print("[chat] primary failed; falling back:", repr(e))
        model_used = FALLBACK_MODEL
        # Fallback call
        try:
            resp = oai.chat.completions.create(
            model=FALLBACK_MODEL,
            messages=messages,
            temperature=0.2 if interpreter else 0.6,
            max_tokens=420
            )
            text = (resp.choices[0].message.content or "").strip()
        except Exception as e2:
            print("[chat] fallback failed:", repr(e2))
            text = ""

    if not text:
        text = default_seed_line(name=name, age=age, mode=mode, lang=session_lang, sex=sex)
     # NEW: split out the STUDY_BOARD JSON before clamping
    spoken_text, board = extract_board_from_text(text)

    if not interpreter:
        spoken_text = clamp_two_sentences(spoken_text)
    lang = detect_lang_from_text(spoken_text, session_lang=session_lang)

    # ---- Heuristic memory extraction (cheap + simple) ----
    def extract_memory(user_text: str, reply_text: str):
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
        memory_update = extract_memory(user_text_raw, spoken_text)  # use spoken_text

    return JSONResponse({
       "text": spoken_text,
       "lang": lang,
       "profile": { "name": name, "age": age, "mode": mode },
       "model_used": model_used,
       "memory_update": memory_update or None,
       "board": board or None          # <-- NEW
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
    # Derive MIME robustly even if filename/content_type are missing
    filename = (file.filename or "").strip()
    content_type = (file.content_type or "").strip()
    guessed = mimetypes.guess_type(filename)[0] or ""
    mime = content_type or guessed or "application/octet-stream"

    # ---- helpers (scoped to this route) ------------------------------------

    def normalize_image_mime(m: str, fname: str) -> str:
        m = (m or "").lower().strip()
        ext = Path((fname or "")).suffix.lower()
        
        # Map common non-standard labels/extensions
        if m in {"image/jpg", "image/pjpeg", "image/jfif", "image/pjpg"} or ext in {".jpg", ".jpeg", ".jfif", ".pjpg"}:
            return "image/jpeg"
        if m in {"image/x-png", "image/png"} or ext == ".png":
            return "image/png"
        if m in {"image/webp"} or ext == ".webp":
            return "image/webp"
        if m in {"image/gif"} or ext == ".gif":
            return "image/gif"
        return m or "application/octet-stream"

    def transcode_to_supported_if_needed(blob: bytes, m: str) -> tuple[bytes, str]:
        """
        If the MIME isn't one of OpenAI's allowed image types, try decoding with PIL
        and re-encoding to PNG (preserve alpha) or JPEG (quality ~92).
        Returns (bytes, new_mime) or (original, original_mime) on failure.
        """
        if m in ALLOWED_IMAGE_MIMES:
            return blob, m
        if not HAVE_PIL:
            return blob, m
        try:
            img = Image.open(BytesIO(blob))
            out = BytesIO()
            if img.mode in ("RGBA", "LA", "P"):
                img.save(out, format="PNG", optimize=True)
                return out.getvalue(), "image/png"
            else:
                img = img.convert("RGB")
                img.save(out, format="JPEG", quality=92, optimize=True)
                return out.getvalue(), "image/jpeg"
        except Exception:
            return blob, m
    # ------------------------------------------------------------------------

    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="Empty upload")

    # Normalize MIME first (fixes image/jpg → image/jpeg, etc.)
    mime = normalize_image_mime(mime, filename)

    # If it's an image but not one of OpenAI's allowed types, try in-memory transcode
    if mime.startswith("image/"):
        before_mime = mime
        data, mime = transcode_to_supported_if_needed(data, mime)
        # If still not allowed and we couldn't transcode, return a friendly hint
        if mime not in ALLOWED_IMAGE_MIMES:
            return JSONResponse({"text": "That image format isn’t supported. Please send a PNG or JPEG."})

    # Size guardrails (413 Payload Too Large) — after any transcode
    size_mb = len(data) / (1024 * 1024)
    if mime.startswith("image/") and size_mb > MAX_IMAGE_MB:
        raise HTTPException(
            status_code=413,
            detail=f"Image too large (> {MAX_IMAGE_MB}MB). Please resize and try again."
        )
    if mime == "application/pdf" and size_mb > MAX_PDF_MB:
        raise HTTPException(
            status_code=413,
            detail=f"PDF too large (> {MAX_PDF_MB}MB). Please upload selected pages."
        )

    def sys_prompt(objective: str):
        return build_session_prompt({
            "name": name, "age": age, "mode": mode,
            "objective": objective, "lang": lang
        })

    def clamp2(s: str) -> str:
        return clamp_two_sentences(s or "")

    try:
        if mime.startswith("image/"):
            # Build data URL with a compliant MIME
            b64 = base64.b64encode(data).decode("ascii")
            data_url = f"data:{mime};base64,{b64}"
            messages = [
    		{"role": "system", "content": sys_prompt("image/file tutoring")},
    		{"role": "system", "content": board_guidance(age)},  # NEW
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
            spoken_text, board = extract_board_from_text(text)   # <-- requires helper from earlier step
            return JSONResponse({"text": clamp2(spoken_text), "board": board or None})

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
            excerpt = "\n\n---\n\n".join(pages)

            # normalize whitespace before we clamp
            excerpt = excerpt.replace("\r\n", "\n").replace("\r", "\n")
            excerpt = re.sub(r"[ \t]*\n[ \t]*", "\n", excerpt)  # trim spaces around line breaks
            excerpt = re.sub(r"[ \t]{2,}", " ", excerpt)        # collapse runs of spaces/tabs
            excerpt = re.sub(r"\n{3,}", "\n\n", excerpt)        # cap blank lines at 1
            excerpt = excerpt.strip()[:6000]

            if not excerpt:
                return JSONResponse({"text": "I received the PDF but couldn’t read its text. Please send a screenshot of the page."})
            messages = [
            {"role": "system", "content": sys_prompt("document tutoring")},
            {"role": "system", "content": board_guidance(age)},  # NEW
            {"role": "user", "content": f"{prompt}\n\nDocument excerpt:\n{excerpt}"},
            ]	
            resp = oai.chat.completions.create(
                model=FALLBACK_MODEL,
                messages=messages,
                max_tokens=220,
                temperature=0.5,
            )
            text = (resp.choices[0].message.content or "").strip()
            # NEW: split out STUDY_BOARD JSON and return it
            spoken_text, board = extract_board_from_text(text)   # <-- requires helper from earlier step
            return JSONResponse({"text": clamp2(spoken_text), "board": board or None})

        return JSONResponse({"text": "I got the file. For best results, send an image (jpg/png) or a PDF."})

    except Exception as e:
        print("Analyze error:", e)
        return JSONResponse({"text": "I had trouble analyzing that. Can you try another photo or PDF?"})
