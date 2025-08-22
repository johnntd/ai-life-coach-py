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
from fastapi import Request
import urllib.request
from uuid import uuid4
from collections import defaultdict
import time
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
from typing import Dict, Any, Optional, List, Tuple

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
_SENTENCE_SPLIT  = re.compile(r"(?<=[.!?])\s+")
_LAST_PROMPT_CACHE: dict[str, Tuple[float, str, int]] = {}
_DEDUP_WINDOW_SEC = 8  # suppress repeats within this window
MAX_IMAGE_MB = int(os.getenv("MAX_IMAGE_MB", "6"))
MAX_PDF_MB   = int(os.getenv("MAX_PDF_MB", "12"))

BASE_DIR     = Path(__file__).resolve().parents[1]
STATIC_DIR   = BASE_DIR / "static"
TEMPLATE_DIR = BASE_DIR / "templates"
INDEX_FILE   = TEMPLATE_DIR / "index.html"

print(f"[boot] INDEX_FILE: {INDEX_FILE} exists={INDEX_FILE.exists()}")
print(f"[boot] STATIC_DIR: {STATIC_DIR} exists={STATIC_DIR.exists()}")
BOARD_SEQ = defaultdict(int)   # session_id -> last seq

# ==== PATCH[SEQ_SESSION] START ====
def _safe_sid(body: dict, request: Request) -> str:
    """Pick a stable session id: prefer body['sid']; else a short hash of UA+ip."""
    sid = (body.get("sid") or "").strip()
    if sid:
        return sid
    try:
        ip = request.client.host if request and request.client else "na"
    except Exception:
        ip = "na"
    ua = (request.headers.get("user-agent") or "na")[:60]
    base = f"{ip}|{ua}"
    return str(abs(hash(base)))  # stable enough for short sessions
# ==== PATCH[SEQ_SESSION] END ====

def next_board_seq(session_id: str) -> int:
    BOARD_SEQ[session_id] += 1
    return BOARD_SEQ[session_id]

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
_NUM_WORDS_0_20 = {
    0:"zero",1:"one",2:"two",3:"three",4:"four",5:"five",6:"six",7:"seven",8:"eight",9:"nine",
    10:"ten",11:"eleven",12:"twelve",13:"thirteen",14:"fourteen",15:"fifteen",16:"sixteen",
    17:"seventeen",18:"eighteen",19:"nineteen",20:"twenty"
}

def _to_words(n: int) -> str:
    try:
        if n in _NUM_WORDS_0_20: return _NUM_WORDS_0_20[n]
        return str(n)
    except:  # noqa: E722
        return str(n)

def _first_name(name: str) -> str:
    try:
        tok = (name or "Friend").strip().split()[0]
        return re.sub(r"[^\w\-']", "", tok)
    except:
        return "Friend"

def harmonize_reply_with_board(
    spoken_text: str,
    board: Optional[Dict[str, Any]],
    lang: str = "en-US",
    name: str = "Friend",
    age: int = 18,
) -> str:
    """
    Make narration instructive and age-appropriate while keeping it consistent with board visuals.
    """
    try:
        if not isinstance(board, dict):
            return spoken_text

        kind   = board.get("kind")
        title  = (board.get("title") or "").strip()
        prompt = (board.get("prompt") or "").strip()
        meta   = board.get("meta") or {}

        # If the board already carries a prompt, prefer it verbatim (short).
        if prompt:
            return prompt[:240]

        child_mode = (age <= 7)
        first = _first_name(name)

        # Try to detect an equation from title/question/spec/meta
        eq_src = " ".join([
            title,
            str(board.get("question") or ""),
            str(meta.get("equation") or ""),
        ])
        m = re.search(r"\b(\d+)\s*([+\-×x*/])\s*(\d+)", eq_src)
        if m:
            a, op, b = int(m.group(1)), m.group(2), int(m.group(3))
            if op in {"+",}:
                if lang.startswith("vi"):
                    return f"Kiểm tra nhanh nhé, {first}. {a} cộng {b} bằng mấy?"[:240]
                if child_mode:
                    return f"Let's do a quick math test, {first}. What is {_to_words(a)} plus {_to_words(b)} equal to?"[:240]
                return f"Quick check, {first}: what is {a} + {b}?"[:240]
            # You can expand for other ops later (−, ×, ÷)
        
        # Icons/tenframe → counting prompt (don’t give away the answer)
        if kind in ("icons", "tenframe"):
            if lang.startswith("vi"):
                base = title or "Cùng đếm nhé."
                return f"{base} {first}, có bao nhiêu tất cả?"[:240]
            if child_mode:
                base = title or "Let's count together."
                return f"{base} {first}, how many in total?"[:240]
            base = title or "Let's count."
            return f"{base} How many are there in total?"[:240]

        # Quiz → at least echo a friendly action
        if kind == "quiz":
            if title:
                return (title if not child_mode else f"{first}, {title} Tap your answer.")[:240]
            return ("Tap the correct answer." if child_mode else "Choose the correct answer.")[:240]

        # Charts/code/media → lead with title if available
        if title:
            return (f"{title} " + spoken_text).strip()[:240]

        return spoken_text
    except Exception:
        return spoken_text

# ==== PATCH[BOARD_EXPECTED_COMPUTE] START ====
def _grade_selection(target_id: Optional[str], items: Optional[List[Dict[str, Any]]]) -> Optional[bool]:
    """If any item has correct:true, grade by id; else None (no grading info)."""
    if not items or target_id is None:
        return None
    correct_ids = {x.get("id") for x in items if x.get("correct") is True}
    if not correct_ids:
        return None
    return target_id in correct_ids
def _expected_from_board_state(b: dict | None) -> Optional[float]:
    """Derive the expected numeric answer from common board kinds."""
    try:
        if not isinstance(b, dict):
            return None
        k = (b.get("kind") or "").lower()
        # Counting/ten-frame styles
        if k in ("icons", "count", "ten_frame", "tenframe"):
            c1 = int(b.get("count") or 0)
            c2 = int(b.get("second_count") or 0)
            return c1 + c2
        # Number line: use the last 'to' in path, or fall back to parsing question
        if k == "number_line":
            spec = b.get("spec") or {}
            path = spec.get("path") or []
            if isinstance(path, list) and path:
                to = path[-1].get("to")
                if isinstance(to, (int, float)):
                    return float(to)
        # Fallback: parse question "a op b"
        q = b.get("question") or (b.get("spec") or {}).get("question") or (b.get("title") or "")
        m = _NUM_INLINE.search(str(q))
        if m:
            a = int(m.group(1)); op = {"x":"×","*":"×","/":"÷"}.get(m.group(2), m.group(2)); b2 = int(m.group(3))
            res = _math_result(op, a, b2)
            if isinstance(res, (int, float)):
                return float(res)
    except Exception:
        pass
    return None
# ==== PATCH[BOARD_EXPECTED_COMPUTE] END ====

def _next_prompt_after_grade(is_correct: Optional[bool]) -> str:
    if is_correct is True:
        return "Nice work! Ready for the next one?"
    if is_correct is False:
        return "Close—try again or pick another."
    return "Got it. Continue when you’re ready."
# ==== PATCH[BOARD_EVENT_HANDLE_ANSWER] START ====
def process_board_event(
    event: Dict[str, Any],
    last_board: Optional[Dict[str, Any]] = None,
    user_profile: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Server-side processor for Study Board interactions.
    Accepts client board_event (select/submit/next/replay/draw/erase/input/answer),
    uses last_board/items for grading when possible, and returns a concise reply.
    """
    evt_type     = (event or {}).get("type")
    target_id    = (event or {}).get("target_id")
    client_state = (event or {}).get("board_state") or {}
    board_kind   = (client_state.get("kind") or (last_board or {}).get("kind") or "quiz")
    items        = client_state.get("items") or (last_board or {}).get("items") or []

    reply = "Noted."
    mastery_update = None
    memory_update = None
    assessment_done = False
    new_board = None

    # ---- local helpers (scoped; avoid global duplicates) --------------------
    def _expected_from_state(b: dict | None) -> Optional[float]:
        """Derive the expected numeric answer from common board kinds."""
        try:
            if not isinstance(b, dict):
                return None
            k = (b.get("kind") or "").lower()
            # Counting boards
            if k in ("icons", "count", "ten_frame", "tenframe"):
                c1 = int(b.get("count") or 0)
                c2 = int(b.get("second_count") or 0)
                return float(c1 + c2)
            # Number line: last hop target
            if k == "number_line":
                spec = b.get("spec") or {}
                path = spec.get("path") or []
                if isinstance(path, list) and path:
                    to = path[-1].get("to")
                    if isinstance(to, (int, float)):
                        return float(to)
            # Fallback: parse “a op b” in question/title
            q = b.get("question") or (b.get("spec") or {}).get("question") or (b.get("title") or "")
            m = _NUM_INLINE.search(str(q))
            if m:
                a = int(m.group(1))
                op = {"x":"×","*":"×","/":"÷"}.get(m.group(2), m.group(2))
                b2 = int(m.group(3))
                res = _math_result(op, a, b2)
                if isinstance(res, (int, float)):
                    return float(res)
        except Exception:
            pass
        return None

    # ------------------------------------------------------------------------

    if evt_type == "select":
        graded = _grade_selection(target_id, items)
        reply = _next_prompt_after_grade(graded)

        if graded is True:
            mastery_update = {"practice.recent": {"score": 1.0, "last": "correct"}}
        elif graded is False:
            mastery_update = {"practice.recent": {"score": 0.0, "last": "incorrect"}}

        if items:
            new_items = [{**it, "selected": (it.get("id") == target_id)} for it in items]
            new_board = {
                "kind": board_kind,
                "title": (last_board or {}).get("title") or "Practice",
                "icon": (last_board or {}).get("icon") or client_state.get("icon") or "🍎",
                "count": client_state.get("count") or (last_board or {}).get("count") or 0,
                "items": new_items,
                "prompt": (last_board or {}).get("prompt") or "Tap submit when ready.",
                "actions": (last_board or {}).get("actions") or [
                    {"id": "submit", "type": "submit"},
                    {"id": "next", "type": "next"},
                ],
                "meta": (last_board or {}).get("meta") or {},
            }

    # NEW: verbal/speech answer support (numbers, choice labels, indexes)
    elif evt_type == "answer":
        val = event.get("value")
        idx = event.get("index")
        bstate = client_state if client_state else (last_board or {})
        k = (bstate.get("kind") or "quiz").lower()
        items = bstate.get("items") or []

        graded: Optional[bool] = None

        if k == "quiz" and items:
            # Try index first (1-based coming from speech → we already normalized to 0-based client-side when present)
            sel_id = None
            if isinstance(idx, int) and 0 <= idx < len(items):
                sel_id = items[idx].get("id")
            else:
                sval = str(val).strip()
                for it in items:
                    label = str(it.get("label") or it.get("text") or it.get("id") or "")
                    if sval and (sval == label or sval == str(it.get("id"))):
                        sel_id = it.get("id")
                        break
            graded = _grade_selection(sel_id, items)

            # Reflect selection so the child sees what was chosen.
            if items:
                new_items = [{**it, "selected": (it.get("id") == sel_id)} for it in items]
                new_board = {
                    "kind": k,
                    "title": bstate.get("title") or "Practice",
                    "icon": bstate.get("icon") or "🍎",
                    "count": bstate.get("count") or 0,
                    "items": new_items,
                    "prompt": bstate.get("prompt") or "Tap submit when ready.",
                    "actions": [{"id": "submit", "type": "submit"}, {"id": "next", "type": "next"}],
                    "meta": bstate.get("meta") or {},
                }

        else:
            # Numeric answer (counting / number-line / parsed equation)
            try:
                ans = float(str(val).replace(",", "."))
            except Exception:
                ans = None
            exp = _expected_from_state(bstate)
            if ans is not None and exp is not None:
                graded = abs(ans - float(exp)) < 1e-9

            if graded is False:
                # Build a tiny explainer and keep the learner on this item (no auto-next).
                steps = []
                if k in ("icons", "count", "ten_frame", "tenframe"):
                    c1 = int(bstate.get("count") or 0)
                    c2 = int(bstate.get("second_count") or 0)
                    steps = [f"Count the apples: {c1} + {c2} = {c1 + c2}",
                             "Say the total out loud or tap the correct number."]
                elif k == "number_line" and exp is not None:
                    steps = ["Start at the first number.",
                             f"Jump along the hops to the end: total is {int(exp) if float(exp).is_integer() else exp}"]
                elif exp is not None:
                    steps = [f"Compute step by step → {exp}"]

                new_board = {
                    "kind": "lesson",
                    "title": "Let’s solve it together",
                    "items": [{"kind": "steps", "data": {"items": steps}}],
                    "actions": [{"id": "next", "type": "next"}],
                    "meta": {"explain_for": k},
                }

        if graded is True:
            reply = "Correct! Ready for the next one?"
            mastery_update = {"practice.recent": {"score": 1.0, "last": "correct"}}
        elif graded is False:
            reply = "Not quite—watch the steps, then try again."
            mastery_update = {"practice.recent": {"score": 0.0, "last": "incorrect"}}
        else:
            reply = "Got it."

    elif evt_type == "submit":
        selected = [x for x in items if x.get("selected")]
        selected_id = selected[0].get("id") if selected else target_id
        graded = _grade_selection(selected_id, items)

        if graded is True:
            reply = "Correct! Let’s keep going."
            mastery_update = {"practice.recent": {"score": 1.0, "last": "correct"}}
        elif graded is False:
            reply = "Not quite—look again and try another choice."
            mastery_update = {"practice.recent": {"score": 0.0, "last": "incorrect"}}
        else:
            reply = "Submitted. Let’s continue."

    elif evt_type == "next":
        reply = "Here’s the next one."
        # Example follow-up board (kids math)
        new_board = {
            "kind": "quiz",
            "title": "Add the apples",
            "icon": "🍎",
            "count": 3,
            "prompt": "Tap the correct total.",
            "items": [
                {"id": "3", "label": "3"},
                {"id": "5", "label": "5", "correct": True},
                {"id": "6", "label": "6"},
            ],
            "actions": [
                {"id": "select", "type": "select", "targets": ["3", "5", "6"]},
                {"id": "submit", "type": "submit"},
            ],
            "meta": {"topic": "math.addition.to5", "age_hint": "child"},
        }

    elif evt_type == "replay":
        reply = "Replaying this step."

    elif evt_type in ("draw", "erase", "input"):
        reply = "Thanks—got your update."

    else:
        reply = "Okay."

    return {
        "reply": clamp4(reply),
        "board": new_board,
        "mastery_update": mastery_update,
        "memory_update": memory_update,
        "assessment_done": assessment_done,
        "model_used": f"{PRIMARY_MODEL} (board-event)",
    }
# ==== PATCH[BOARD_EVENT_HANDLE_ANSWER] END ====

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
# ==== PATCH[BOARD_GUIDANCE_STRICT_ALIGN] START ====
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
        '  "items": [ {"kind":"steps","data":{"items":["Step 1","Step 2"]}}, {"kind":"quiz","data":{"question":"?","choices":["A","B","C"],"answerIndex":1,"rationale":"Why"}} ],\n'
        '  "data": {\n'
        '    "language": "python", "code": "print(\\"hello\\")", "highlights": ["Key point 1","Key point 2"],\n'
        '    "wave": {"signal": [ {"name":"clk","wave":"p...."} ], "config": {"hscale":2}},\n'
        '    "mermaid": "flowchart LR; A-->B; B-->C;",\n'
        '    "items": ["First","Next","Then"],\n'
        '    "question":"2+3=?", "choices":["4","5","6"], "answerIndex":1, "rationale":"2 plus 3 is 5.",\n'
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
        "- **CRITICAL:** The STUDY BOARD must *exactly* reflect the final example or question in your reply.\n"
        "  If you say 'Now try 5 + 1', the board MUST show 5 + 1 (not 3 + 3 or any other numbers).\n"
        "- When you end with 'Your turn:' or a question, the board MUST show the *same* problem the child should solve.\n"
        "Examples:\n"
        "<STUDY_BOARD>{\"title\":\"Dijkstra in Python\",\"kind\":\"code\",\"data\":{\"language\":\"python\",\"code\":\"import heapq\\n# ...\",\"highlights\":[\"Use a min-heap\",\"O(E log V)\"]}}</STUDY_BOARD>\n"
        "<STUDY_BOARD>{\"title\":\"HTTP Request Flow\",\"kind\":\"diagram\",\"data\":{\"mermaid\":\"sequenceDiagram\\nC->>S: GET /\\nS-->>C: 200 OK\"}}</STUDY_BOARD>\n"
        "<STUDY_BOARD>{\"title\":\"Subtraction with Regrouping\",\"kind\":\"lesson\",\"items\":[{\"kind\":\"steps\",\"data\":{\"items\":[\"Line up\",\"Borrow if needed\",\"Subtract\"]}},{\"kind\":\"quiz\",\"data\":{\"question\":\"42−19?\",\"choices\":[\"13\",\"21\",\"23\",\"31\"],\"answerIndex\":2,\"rationale\":\"Borrow: 12−9=3; 3−1=2 → 23.\"}},{\"kind\":\"number_line\",\"data\":{\"min\":0,\"max\":50,\"tick\":5,\"path\":[{\"from\":19,\"to\":42,\"label\":\"+23\"}]}}]}</STUDY_BOARD>"
    )
    return header + schema
# ==== PATCH[BOARD_GUIDANCE_STRICT_ALIGN] END ====
# ==== PATCH[GENERIC_TASK_REGISTRY] START ====
# Order: the first extractor that recognizes a task wins.
_TASK_EXTRACTORS = []
def register_extractor(fn):
    _TASK_EXTRACTORS.append(fn)
    return fn

# ---------- Utilities shared by extractors ----------
_NUM_INLINE = re.compile(r'(\d+)\s*([+\-×x*/÷])\s*(\d+)', re.I)
_WORD_BOLD  = re.compile(r'\*\*([A-Za-z]{2,})\*\*')
_WORD_SPELL = re.compile(r'\bspell(?:ing)?\s+(?:the\s+word\s+)?([A-Za-z]{2,})\b', re.I)
_LATEX_FENCE = re.compile(r'(\${1,2})(.+?)\1|\\\((.+?)\\\)|\\\[(.+?)\\\]', re.S)

def _math_result(op:str, a:int, b:int):
    try:
        if op == "+": return a + b
        if op == "-": return a - b
        if op == "×": return a * b
        if op == "÷": return a // b if b != 0 else 0
    except Exception:
        return None
    return None

def _nice_axis(lo:int, hi:int):
    lo2 = min(0, lo)
    hi2 = max(hi, 10)
    if hi2 - lo2 < 5:
        hi2 = lo2 + 5
    return lo2, hi2

def make_sig(task: dict | None) -> str | None:
    if not task: return None
    t = task.get("type")
    if t == "math":
        return f"math:{task['op']}:{task['spoken_order'][0]},{task['spoken_order'][1]}"
    if t == "spelling":
        return f"spelling:{task['word']}"
    if t == "algebra_linear":
        a,b,c,v = task["a"], task["b"], task["c"], task["var"]
        return f"alg1:{a}{v}+{b}={c}"
    if t == "formula":
        return f"formula:{task.get('latex','')[:40]}"
    return None

# ---------- Extractor 1: arithmetic (+ − × ÷) ----------
@register_extractor
def _extract_arithmetic(reply: str):
    t = (reply or "").lower()

    # Inline operators: "3 + 1", "4×2", "8 ÷ 2"
    m = _NUM_INLINE.search(t)
    if m:
        a, op, b = m.groups()
        op = {"x":"×","*":"×","/":"÷"}.get(op, op)
        return {"type":"math","op":op,"a":int(a),"b":int(b),"spoken_order":[int(a),int(b)]}

    # "add 3 and 1", "plus 3 and 1"
    m = re.search(r'\b(add|plus|sum of)\s+(\d+)\s+(?:and|to)\s+(\d+)\b', t)
    if m:
        a, b = m.group(2), m.group(3)
        return {"type":"math","op":"+","a":int(a),"b":int(b),"spoken_order":[int(a),int(b)]}

    # "subtract 2 from 5" → 5 − 2 (order as spoken)
    m = re.search(r'\b(subtract|minus|take away)\s+(\d+)\s+from\s+(\d+)\b', t)
    if m:
        b, a = m.group(2), m.group(3)
        return {"type":"math","op":"-","a":int(a),"b":int(b),"spoken_order":[int(a),int(b)]}

    # "multiply 3 by 4", "times 3 and 4"
    m = re.search(r'\b(multiply|times)\s+(\d+)\s+(?:and|by)\s+(\d+)\b', t)
    if m:
        a, b = m.group(2), m.group(3)
        return {"type":"math","op":"×","a":int(a),"b":int(b),"spoken_order":[int(a),int(b)]}

    # "divide 8 by 2"
    m = re.search(r'\b(divide)\s+(\d+)\s+by\s+(\d+)\b', t)
    if m:
        a, b = m.group(2), m.group(3)
        return {"type":"math","op":"÷","a":int(a),"b":int(b),"spoken_order":[int(a),int(b)]}

    return None

# ---------- Extractor 2: spelling ----------
@register_extractor
def _extract_spelling(reply: str):
    m = _WORD_BOLD.search(reply or "")
    if m:
        return {"type":"spelling","word": m.group(1).upper()}
    m = _WORD_SPELL.search(reply or "")
    if m:
        return {"type":"spelling","word": m.group(1).upper()}
    return None

# ---------- Extractor 3: simple linear equation (HS-friendly) ----------
@register_extractor
def _extract_linear_equation(reply: str):
    t = (reply or "").replace("−","-")
    # "Solve for x: 2x + 3 = 7"
    m = re.search(r'\bsolve\s+for\s+([a-z])\s*[:\-]?\s*([\- +0-9a-z*]+?)=\s*([\- +0-9]+)\b', t, re.I)
    if not m:
        return None
    var = m.group(1)
    left = m.group(2).replace(" ", "")
    right = m.group(3).replace(" ", "")

    # Parse very common "ax+b" (a,b integers; '*' optional)
    mm = re.match(r'([\-]?\d+)\*?'+re.escape(var)+r'([\-+]\d+)?$', left)
    if not mm:
        return None
    a = int(mm.group(1))
    b = int(mm.group(2) or 0)
    try:
        c = int(right)
    except Exception:
        return None
    return {"type":"algebra_linear","var":var,"a":a,"b":b,"c":c}

# ---------- Extractor 4: raw LaTeX/formula detection ----------
@register_extractor
def _extract_formula(reply: str):
    m = _LATEX_FENCE.search(reply or "")
    if not m:
        return None
    latex = next((g for g in m.groups() if g), "").strip()
    if not latex:
        return None
    return {"type":"formula","latex":latex}

# ---------- Synthesizers ----------
def synthesize_board_from_task(task: dict, age_hint:int = 10) -> dict:
    t = task.get("type")
    if t == "math":
        a,b,op = task["a"], task["b"], task["op"]
        res = _math_result(op,a,b)
        qa = f"What is {a} {op} {b}?"
        lo, hi = _nice_axis(min(a, res if res is not None else a), max(a, res if res is not None else a))
        path = []
        if res is not None and op in ["+","-"]:
            path = [{"from": a, "to": res, "label": f"{'+' if op=='+' else '-'}{abs(b)}"}]
        board = {"kind":"number_line",
                 "title":"Simple Addition" if op=="+" else "Simple Subtraction" if op=="-" else "Number Line",
                 "spec":{"min":lo,"max":hi,"tick":1,"path":path},
                 "question": qa}
        sig = make_sig(task)
        if sig: board["sig"] = sig
        return board

    if t == "spelling":
        w = task["word"]
        return {"kind":"spelling","title":f"Let’s Spell: {w}",
                "spec":{"word":w,"letters":list(w),"animate":True},
                "sig": make_sig(task)}

    if t == "algebra_linear":
        a,b,c,v = task["a"],task["b"],task["c"],task["var"]
        # Steps are generic & age-agnostic
        steps = [
            f"Start with: {a}{v} {'+' if b>=0 else ''}{b} = {c}",
            f"Subtract {'+' if b>=0 else ''}{b} from both sides → {a}{v} = {c - b}",
            f"Divide both sides by {a} → {v} = {(c - b)/a}"
        ]
        return {"kind":"lesson","title":f"Solve for {v}",
                "items":[
                    {"kind":"formula","data":{"latex":f"{a}{v}+{b}={c}"}},
                    {"kind":"steps","data":{"items": steps}},
                    {"kind":"quiz","data":{"question":f"Solve for {v}: {a}{v}+{b}={c}",
                                          "choices":[], "answerIndex":0}}
                ],
                "sig": make_sig(task)}

    if t == "formula":
        return {"kind":"formula","title":"Formula",
                "data":{"latex": task["latex"]},
                "sig": make_sig(task)}

    return {"kind":"lesson","title":"Activity","items":[]}

def parse_task(reply: str) -> dict | None:
    for fn in _TASK_EXTRACTORS:
        try:
            task = fn(reply)
            if task: return task
        except Exception:
            continue
    return None

def align_board_to_reply(reply: str, board: dict | None, age_hint:int=10) -> tuple[dict | None, str | None]:
    """Generic aligner: synthesize or minimally edit to match the spoken task exactly."""
    task = parse_task(reply)
    sig  = make_sig(task) if task else None
    if not task:
        return board, sig

    # No board? Synthesize
    if not isinstance(board, dict):
        return synthesize_board_from_task(task, age_hint), sig

    t = task.get("type")
    if t == "math":
        a,b,op = task["a"],task["b"],task["op"]
        res = _math_result(op,a,b)
        qa = f"What is {a} {op} {b}?"
        # Put/overwrite 'question'
        if "question" in board:
            board["question"] = qa
        else:
            (board.setdefault("spec", {}))["question"] = qa
        # If number line, update path & axis to start at first spoken operand
        if "number_line" in (board.get("kind") or ""):
            spec = board.setdefault("spec", {})
            if res is not None and op in ["+","-"]:
                spec["path"] = [{"from": a, "to": res, "label": f"{'+' if op=='+' else '-'}{abs(b)}"}]
                lo, hi = _nice_axis(min(a,res), max(a,res))
                spec.setdefault("tick", 1)
                spec["min"], spec["max"] = lo, hi
        board["sig"] = sig

    elif t == "spelling":
        w = task["word"]
        if "spelling" in (board.get("kind") or ""):
            spec = board.setdefault("spec", {})
            spec["word"] = w
            spec.setdefault("letters", list(w))
            spec.setdefault("animate", True)
        else:
            # Convert minimally
            board.clear()
            board.update(synthesize_board_from_task(task, age_hint))
        board["sig"] = sig

    elif t == "algebra_linear":
        # If existing board isn't a lesson/formula, replace with a minimal lesson
        k = (board.get("kind") or "").lower()
        if k not in ("lesson","formula"):
            board.clear()
            board.update(synthesize_board_from_task(task, age_hint))
        else:
            # Overwrite with synthesized content to ensure exactness
            board.clear()
            board.update(synthesize_board_from_task(task, age_hint))
        board["sig"] = sig

    elif t == "formula":
        k = (board.get("kind") or "").lower()
        if k != "formula":
            board.clear()
        board.update(synthesize_board_from_task(task, age_hint))
        board["sig"] = sig

    return board, sig
# ==== PATCH[GENERIC_TASK_REGISTRY] END ====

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
# ==== PATCH[CHAT_ENVELOPE_EXTRAS_HELPERS] START ====
def _board_has_question(board: dict | None) -> bool:
    if not isinstance(board, dict):
        return False
    # Common places we store a question
    try:
        d = board.get("data") or {}
        if isinstance(d, dict) and d.get("question"):
            return True
        items = board.get("items") or []
        for it in items:
            if isinstance(it, dict) and it.get("kind") == "quiz":
                dd = it.get("data") or {}
                if dd.get("question"):
                    return True
    except Exception:
        pass
    return False
# ==== PATCH[CHAT_ENVELOPE_EXTRAS_HELPERS] END ====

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
# Minimal safe fallback (Sunny) if the file is missing/unreadable
PROMPT_FALLBACK_TEXT = (
    'You are "Sunny", a warm, concise, gender-neutral life & study coach. '
    'Speak only the current session language (vi-VN or en-US). '
    "Keep replies brief (≤4 sentences). Follow age-appropriate tone. "
    "When teaching or assessing, give short steps and, when helpful, return an Interactive Study Board JSON."
)
_prompt_cache = {"text": None, "mtime": None, "path": None}
# Simple diagnostic flags you can surface back to clients
PROMPT_FALLBACK_USED = False
PROMPT_LAST_ERROR = None
# ==== PATCH[PROMPT_LOADER_RESTORE_RESOLVE] START ====
def _resolve_prompt_path() -> Path:
    env_path = os.getenv("PROMPT_PATH")
    if env_path:
        return Path(env_path).resolve()
    ver = os.getenv("PROMPT_VERSION")
    if ver:
        return (PROMPTS_DIR / f"coach_system_prompt.v{ver}.md").resolve()
    return DEFAULT_PROMPT_FILE
# ==== PATCH[PROMPT_LOADER_RESTORE_RESOLVE] END ====
# ==== PATCH[SESSION_PROMPT_CAP_PARITY] START ====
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

    # Capability Parity flag (general-purpose ChatGPT behavior)
    cap_parity = bool(payload.get("capability_parity", False))
    bits.append(f"CapParity: {cap_parity}")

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
# ==== PATCH[SESSION_PROMPT_CAP_PARITY] END ====def _resolve_prompt_path() -> Path:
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
        return PROMPT_FALLBACK_TEXT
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


# ---- Small alias for consistency across routes (chat / analyze) ----
def clamp4(text: str) -> str:
    """
    Return at most 4 sentences. Simple split on enders to keep replies concise.
    """
    if not text:
        return text
    parts = re.split(r'(?<=[.!?])\s+', text.strip())
    return ' '.join(parts[:4]).strip()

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
    # ==== PATCH[COMPOSE_MESSAGES_GAPS] START ====
    gaps = payload.get("gaps") or []
    if isinstance(gaps, list) and gaps:
        messages.append({
            "role": "system",
            "content": "Focus the next micro-step on one of these unmastered skills: " + ", ".join(map(str, gaps[:10]))
        })
    # ==== PATCH[COMPOSE_MESSAGES_GAPS] END ====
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
    # 1) Early path: interactive board event
    if isinstance(body, dict) and "board_event" in body:
        evt = body.get("board_event") or {}
        # If you cache per-session board state, load it here; otherwise keep None (stateless mock).
        last_board = None
        user_profile = None
        data = process_board_event(evt, last_board=last_board, user_profile=user_profile)
        return JSONResponse(data)
    
    # Stable id + per-session sequence (used to stamp boards)
    sid = str(
        body.get("uid")
        or body.get("sid")
        or request.headers.get("X-Session-Id")
        or (request.client.host if request.client else "anon")
    )
    seq = next_board_seq(sid)

    # IDs for tracing
    session_id = (body.get("session_id") or body.get("uid") or "anon").strip() or "anon"
    turn_id    = body.get("turn_id") or str(uuid4())

    # Session attrs
    name  = (body.get("name") or "Friend").strip()
    age   = int(body.get("age") or 18)
    mode  = body.get("mode") or ("child" if age < 13 else "teen" if age < 18 else "adult")
    session_lang = body.get("lang") or "en-US"
    sex   = (body.get("sex") or "").strip() or "unknown"
    study = bool(body.get("study") or False)
    interpreter = bool(body.get("interpreter") or False)
    tutor = bool(body.get("tutor") or False)
    capability_parity = bool(body.get("capability_parity") or False)
    # Client memory (passed through)
    memory_summary = (body.get("memory") or "").strip()
    goals = body.get("goals") or []
    prefs = body.get("prefs") or {}

    # Proactive defaults (≤7yrs in study/tutor)
    proactive_teach = bool(body.get("proactive_teach") or ((age <= 7) and (study or tutor)))
    no_wait_confirm = bool(body.get("no_wait_confirm") or proactive_teach)

    # Objective
    objective = (
        body.get("objective")
        or (
            "Proactive, step-by-step teaching for a 4–6 year old. Do NOT wait for verbal confirmation; "
            "keep going with tiny steps, visuals, and board-friendly content."
            if proactive_teach else
            "gentle warm-up assessment"
        )
    )

    # --- DEV DEMOS (early-return for manual testing) -------------------------
    utxt = (body.get("user_text") or "").strip().lower()

    def _ok(kind: str) -> bool:
        return kind in utxt or utxt.startswith(kind) or utxt == kind

    if _ok("demo add") or utxt in {"2+3", "add 2 and 3", "add 2 3"}:
        demo_board = {
            "kind": "number_line",
            "title": "Adding on a Number Line",
            "spec": {"min": 0, "max": 5, "tick": 1,
                     "path": [{"from": 2, "to": 5, "label": "+3"}]},
            "question": "What is 2 + 3?",
            "id": str(uuid4()),
            "seq": seq,
        }
        demo_reply = "Let's add 2 and 3. Watch the number line, then tell me the total."
        return JSONResponse({
            "text": demo_reply,
            "reply": demo_reply,
            "phase": "teach",
            "intent": "teach",
            "expect": {"type": "number", "topic": "addition-to-5"},
            "board": demo_board,
            "lang": session_lang,
            "profile": {"name": name, "age": age, "mode": mode},
            "model_used": "demo",
            "model": "demo",
            "memory_update": {},   # keep field present
            "ask": True,
            "turn_id": turn_id,
        })

    if _ok("demo spell") or utxt in {"spell cat", "spelling cat"}:
        demo_board = {
            "kind": "spelling",
            "title": "Let’s Spell: CAT",
            "spec": {"word": "CAT", "letters": ["C", "A", "T"], "animate": True},
            "id": str(uuid4()),
            "seq": seq,
        }
        demo_reply = "Let's spell cat together. Say the sounds with me: /k/ /a/ /t/. Now tap the answer."
        return JSONResponse({
            "text": demo_reply,
            "reply": demo_reply,
            "phase": "teach",
            "intent": "teach",
            "expect": {"type": "spelling", "topic": "cvc-words"},
            "board": demo_board,
            "lang": session_lang,
            "profile": {"name": name, "age": age, "mode": mode},
            "model_used": "demo",
            "model": "demo",
            "memory_update": {},   # keep field present
            "ask": True,
            "turn_id": turn_id,
        })
    # ------------------------------------------------------------------------

    # Payload → messages
    session_payload = {
        "name": name,
        "age": age,
        "mode": mode,
        "objective": objective,
        "lang": session_lang,
        "sex": sex,
        "study": study,
        "interpreter": interpreter,
        "tutor": tutor,
        "capability_parity": capability_parity,
        "history": body.get("history") or [],
        "user_text": body.get("user_text") or "",
        "include_seed": bool(body.get("include_seed") or False),
        "no_reply": bool(body.get("no_reply") or False),
        "proactive_teach": proactive_teach,
        "no_wait_confirm": no_wait_confirm,
        "kid_mastery": body.get("kid_mastery") or {},
        "gaps": body.get("gaps") or [],
        "memory": memory_summary,
        "goals": goals,
        "prefs": prefs,
    }
    messages = compose_messages(session_payload)

    # Call model (with fallback)
    text = ""
    model_used = PRIMARY_MODEL
    resp = None
    try:
        resp = oai.chat.completions.create(
            model=PRIMARY_MODEL,
            messages=messages,
            temperature=0.2 if interpreter else 1.0,
            max_tokens=420,
        )
        text = (resp.choices[0].message.content or "").strip()
    except Exception as e:
        print("[chat] primary failed; falling back:", repr(e))
        model_used = FALLBACK_MODEL
        try:
            resp = oai.chat.completions.create(
                model=FALLBACK_MODEL,
                messages=messages,
                temperature=0.2 if interpreter else 0.6,
                max_tokens=420,
            )
            text = (resp.choices[0].message.content or "").strip()
        except Exception as e2:
            print("[chat] fallback failed:", repr(e2))
            text = ""

    if not text:
        text = default_seed_line(name=name, age=age, mode=mode, lang=session_lang, sex=sex)

    # Split out STUDY_BOARD, then clamp spoken text
    spoken_text, board = extract_board_from_text(text)
    if not interpreter and not capability_parity:
        spoken_text = clamp4(spoken_text)
    lang = detect_lang_from_text(spoken_text, session_lang=session_lang)

    # Ask flag for UI
    asked = bool(re.search(r"\?\s*$", spoken_text)) or bool(
        re.search(r"\b(your turn|try this|what is|how many|can you)\b", spoken_text, re.I)
    )
    # NEW: make the board reflect exactly what the coach just said (generic, all ages)
    try:
        board = align_board_to_reply_min(spoken_text, board, age_hint=age or 10)
    except Exception:
        pass
   
    # ==== PATCH[REPLY_BOARD_HARMONIZE_CALL] START ====
    try:
        spoken_text = harmonize_reply_with_board(
            spoken_text,
            board,
            lang=session_lang,
            name=name,
            age=age,
        )
        # Recompute language and "asked" flag based on the harmonized text.
        lang = detect_lang_from_text(spoken_text, session_lang=session_lang)
        asked = bool(re.search(r"\?\s*$", spoken_text)) or bool(
            re.search(r"\b(your turn|try this|what is|how many|can you|tap|click|choose|select)\b", spoken_text, re.I)
     )
    except Exception:
        pass
    try:
        if isinstance(board, dict):
            norm = (spoken_text or "").strip().lower()
            now = time.time()
            last_t, last_norm, last_seq = _LAST_PROMPT_CACHE.get(sid, (0.0, "", -1))
            if norm and (now - last_t) < _DEDUP_WINDOW_SEC and norm == last_norm and seq != last_seq:
                # Suppress duplicate narration; keep board visible and do not "ask" again.
                spoken_text = ""
                asked = False
            # Update cache with current line
            _LAST_PROMPT_CACHE[sid] = (now, norm, seq)
    except Exception:
        pass
    # ==== PATCH[REPLY_BOARD_HARMONIZE_CALL] END ====
    # Helper that matches your earlier inline memory heuristics
    def _compute_memory_update(u: str, r: str, seed: str) -> dict:
        memo: dict = {}
        s = f"{u} {r}".strip()

        m = re.search(r'\b(call me|my name is)\s+([A-Za-z][A-Za-z\-]*)\b', s, re.I)
        if m:
            memo.setdefault("prefs", {})["name_pref"] = m.group(2)

        g = re.findall(r'\b(my goal(?:s)? (?:is|are)\s+[^.?!]+|I want to\s+[^.?!]+)', s, re.I)
        if g:
            memo["goals_add"] = [x.strip() for x in g][:3]

        if re.search(r'\b(vietnamese|vi\-vn)\b', s, re.I):
            memo.setdefault("prefs", {})["lang"] = "vi-VN"
        if re.search(r'\benglish|en\-us\b', s, re.I):
            memo.setdefault("prefs", {})["lang"] = "en-US"
        if re.search(r'\b(no voice|text only|mute)\b', s, re.I):
            memo.setdefault("prefs", {})["voice"] = "off"
        if re.search(r'\bvoice on|read it|speak it\b', s, re.I):
            memo.setdefault("prefs", {})["voice"] = "on"

        subj = re.findall(r'\b(math|algebra|reading|writing|esl|english|history|physics|chemistry|coding|python)\b', s, re.I)
        if subj:
            memo.setdefault("prefs", {})["subjects"] = sorted(set(map(str.lower, subj)))[:6]

        if seed or memo.get("goals_add") or memo.get("prefs", {}).get("subjects"):
            combined = " ".join(filter(None, [seed, "; ".join(memo.get("goals_add", []))])).strip()
            if combined:
                memo["memory_summary"] = combined[:1000]

        return memo

    user_text_raw = (body.get("user_text") or "").strip()
    mem_inline = {} if not user_text_raw else _compute_memory_update(
        user_text_raw, spoken_text, (body.get("memory") or "").strip()
    )

    # Always return the same envelope (no omissions)
    return JSONResponse({
        "text": (spoken_text if (capability_parity or interpreter) else clamp4(spoken_text)),
        "lang": lang,
        "profile": {"name": name, "age": age, "mode": mode},
        "model_used": model_used,
        "model": getattr(resp, "model", model_used),
        "memory_update": mem_inline or None,   # <-- restored per your requirement
        "board": board or None,
        "ask": asked,
        "capability_parity": capability_parity,
        "turn_id": turn_id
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
    capability_parity: bool = Form(False),  # NEW: parity flag (optional)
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
            "objective": objective, "lang": lang,
            "capability_parity": capability_parity,  # NEW
        })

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
            text_out = spoken_text if capability_parity else clamp4(spoken_text)
            return JSONResponse({"text": text_out, "board": board or None, "capability_parity": capability_parity})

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
            text_out = spoken_text if capability_parity else clamp4(spoken_text)
            return JSONResponse({"text": text_out, "board": board or None, "capability_parity": capability_parity})
        return JSONResponse({"text": "I got the file. For best results, send an image (jpg/png) or a PDF."})

    except Exception as e:
        print("Analyze error:", e)
        return JSONResponse({"text": "I had trouble analyzing that. Can you try another photo or PDF?"})
