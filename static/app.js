/*
static/app.js
Miss Sunny – client app (kid/teen coach UI + fast SR + TTS handoff)
BASELINE-PRESERVING CONTRACT (Miss Sunny), All IDs, handlers, and previously working logic are retained.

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
=========================================================
   BLOCK MAP (for quick navigation)
   B01. Firebase imports & init
   B02. DOM refs (camera/upload, mode buttons, board, general)
   B03. Config constants 
   B04. Global state (modes, flags, timers)
   B05. Inactivity auto-pause watchdog
   B06. Platform detect & AudioContext (iOS unlock)
   B07. iOS WebAudio TTS support (player & cooldown)
   B08. Silence watchdog (proactive nudges)
   B09. Small helpers (visibility, HTML escape, chat bubbles)
   B10. Mode toggles & voice toggle
   B11. Study Board helpers & renderers (ten-frame, shapes scene, etc.)
   B12. Teaching renderers (images, math/LaTeX, simple shapes, poems)
   B13. Mode application (age-based defaults & board visibility)
   B14. Camera / File helpers (open, capture, analyze)
   B15. Board heuristics (when to update board, silence profiles)
   B16. Backend call wrapper (callChat)
   B17. TTS helpers (voices, cancel, web speech, server TTS, WA path, chunking)
   B18. Chat turn pipeline (merge memory, board, TTS)
   B19. SpeechRecognition engine (robust lifecycle + interpreter mode)
   B20. <audio> element hooks (duplex coordination)
   B21. Start/Stop flow & typed message send
   B22. Auth state wiring (sign-in/out UI + auto-start)
   B23. Mobile UI injections & DOM ready wiring
   B24. Final status seed
========================================================= 
*/
/* ===========================
   B01. Firebase imports & init
   =========================== */

// ✅ Firebase core
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";

// ✅ Firebase Auth
import {
  getAuth,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";

// ✅ Firebase Firestore
import {
  getFirestore,
  doc,
  setDoc,
  getDoc
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

// ✅ Your Firebase project config
const firebaseConfig = {
  apiKey: "AIzaSyAJqZ04ON-lsX2_08ET6CMUAZzxvbHsUpc",
  authDomain: "ai-life-coach-694f9.firebaseapp.com",
  projectId: "ai-life-coach-694f9",
  storageBucket: "ai-life-coach-694f9.appspot.com",
  messagingSenderId: "328321656985",
  appId: "1:328321656985:web:041c0d8585741cdcbdb008",
  measurementId: "G-K75Q06YF6X"
};

// ✅ Initialize Firebase app, auth, and firestore
const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

/* ==================================================
   B02. DOM refs (camera/upload, mode, board, general)
   ================================================== */

// ==== PATCH[ICON_GRID] START ====
// Map common nouns → emoji
const OBJECT_EMOJI = {
  apple:"🍎", apples:"🍎",
  banana:"🍌", bananas:"🍌",
  star:"⭐", stars:"⭐",
  heart:"❤️", hearts:"❤️",
  fish:"🐟", fishes:"🐟",
  car:"🚗", cars:"🚗",
  book:"📘", books:"📘",
  triangle:"🔺", triangles:"🔺",
  circle:"⚫", circles:"⚫",
  square:"⬛", squares:"⬛",
  cookie:"🍪", cookies:"🍪"
};

// Map common nouns to OpenMoji codepoints (color SVGs).
const OPENMOJI_CP = {
  apple: "1F34E",
  apples: "1F34E",
  banana: "1F34C",
  bananas: "1F34C",
  strawberry: "1F353",
  strawberries: "1F353",
  grapes: "1F347",
  star: "2B50",
  stars: "2B50",
  heart: "2764",
  hearts: "2764",
  ball: "26BD", // soccer ball
  balls: "26BD"
};
// Minimal noun→icon map using Twemoji (free/open). Falls back to circles if not found.
const TWEMOJI_CDN = "https://cdn.jsdelivr.net/gh/twitter/twemoji@14.0.2/assets/svg/";

const OBJECT_ICON_MAP = {
  // animals
  dog: "1f436", cat: "1f431", fish: "1f41f", bird: "1f426", bee: "1f41d", butterfly: "1f98b",
  // food
  apple: "1f34e", banana: "1f34c", cookie: "1f36a", egg: "1f95a", orange: "1f34a",
  // toys/things
  ball: "26bd", book: "1f4d6", car: "1f697", rocket: "1f680", pencil: "270f", star: "2b50",
  heart: "2764", tree: "1f333"
};

const CANON_SYNONYMS = {
  puppies: "dog", puppy: "dog", dogs: "dog",
  kitties: "cat", kitty: "cat", cats: "cat",
  fishes: "fish", stars: "star", hearts: "heart",
  apples: "apple", bananas: "banana", cookies: "cookie",
  eggs: "egg", oranges: "orange", balls: "ball", books: "book",
  cars: "car", rockets: "rocket", pencils: "pencil", trees: "tree"
};

// Camera / Upload elements
const cameraBtn       = document.getElementById("cameraBtn");
const uploadBtn       = document.getElementById("uploadBtn");
const fileInput       = document.getElementById("fileInput");
const cameraModal     = document.getElementById("cameraModal");
const cameraVideo     = document.getElementById("cameraVideo");
const cameraCanvas    = document.getElementById("cameraCanvas");
const captureBtn      = document.getElementById("captureBtn");
const retakeBtn       = document.getElementById("retakeBtn");
const sendSnapshotBtn = document.getElementById("sendSnapshotBtn");
const closeCameraBtn  = document.getElementById("closeCamera");

// CHANGE: Only wire Study / Interpreter / Tutor, plus global Voice toggle.
const studyBtn       = document.getElementById("studyBtn");
const interpreterBtn = document.getElementById("interpreterBtn");
const tutorBtn       = document.getElementById("tutorBtn");
const voiceBtn       = document.getElementById("voiceBtn");          // NEW
// Turn OFF inline archive buttons (History modal & PDF still work)
const ENABLE_INLINE_ARCHIVE = false;

// CHANGE: references for Study Board & preview
const studyBoard       = document.getElementById("studyBoard");      // overlay board
const boardContent     = document.getElementById("boardContent");
const boardPreviewWrap = document.getElementById("boardPreviewWrap");
const boardPreview     = document.getElementById("boardPreview");
const avatarCanvas     = document.getElementById("avatarCanvas");
const DEBUG_BOARD = true;
function dbgBoard(...args){ if (DEBUG_BOARD) console.debug("[board]", ...args); }
// === De-dupe consecutive coach messages & make auto-advance conservative ===
let __lastCoachNorm = "";
const normText = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
function shouldShowCoach(text) {
  const n = normText(text);
  if (!n) return false;
  if (n === __lastCoachNorm) return false;   // drop exact repeat
  __lastCoachNorm = n;
  return true;
}

// If no canAutoAdvanceBoard is provided elsewhere, disable auto-advance by default.
if (typeof window.canAutoAdvanceBoard !== "function") {
  window.canAutoAdvanceBoard = () => false;
}

// Feature switch: keep backend nudges OFF to avoid repeat lessons/questions
const ENABLE_PROACTIVE_CHAT = false;
// ---------- Elements ----------
const $           = (s) => document.querySelector(s);
const logEl       = $("#log");
const statusEl    = $("#status");
const modelEl     = $("#model");
const emailEl     = $("#email");
const passEl      = $("#password");
const signupExtra = $("#signupExtra");

const firstNameEl = $("#firstName");
const lastNameEl  = $("#lastName");
const ageEl       = $("#age");
const sexEl       = $("#sex");
const langEl      = document.getElementById("language") || document.getElementById("lang");

const loginBtn  = document.getElementById("loginBtn")  || document.getElementById("login");
const signupBtn = document.getElementById("signupBtn") || document.getElementById("signup");
let logoutBtn   = document.getElementById("logoutBtn") || document.getElementById("logout");
let boardPinned = false;   // keep board until the user speaks/types again

const sendBtn     = $("#send");
const textEl      = $("#text");

const audioEl      = $("#ttsAudio");
const authStatusEl = document.getElementById("authStatus");
const controlPanel = document.getElementById("controlPanel"); // NEW
const ECHO_WINDOW_MS = 900; // was 1600
/* =====================
   B03. Config constants
   ===================== */

const CONFIG = {
  SILENCE_HOLD : 350,
  MAX_UTT      : 5000,
  MIN_TALK     : 300,
  TIMESLICE    : 200,
  COOLDOWN_TTS : 700 // ==== PATCH[TTS_COOLDOWN_700] ====
};

const AUDIO_DEBUG = false;

/* =================
   Global Variables and States 
   ================= */

let userProfile = {}; 
let studyMode = false;
let interpreterMode = false;
let tutorMode = false;
let currentUid  = null;
let listening   = false;
let talking     = false;
let cooldown    = false;
let history     = [];
let lastCoach   = "";
let running     = false;
let currentLang = (langEl?.value || "en-US");
let lastUserAction = Date.now();
let __turnSeq = 0;
// Keeps the Study Board visible until the learner answers a question.
let __awaitingUser = false;
// --- TURN GUARD (prevents out-of-order UI updates)
let __turnCounter = 0;
// === Turn tokens: only the newest turn is allowed to render/speak ===
let __TURN_SEQ = 0;
let __ACTIVE_TURN = 0;
function buildObjective(){
  const age = Number(ageEl?.value || userProfile.age || 5);
  if (age <= 6 && !userProfile.assessed_v1) {
    return "Quick baseline for a 5-year-old across spelling (CVC), phonemic awareness, print concepts, counting to 10, add within 5, shape recognition, simple logic (same/different), and fine-motor/letter formation readiness. Use tiny oral questions, immediate praise, and visuals when helpful.";
  }
  if (age <= 6) {
    return "Keep a playful learning loop for a 5-year-old: short teachable moments using visuals; rotate math within 10, CVC spelling/reading, letter tracing, and simple logic. Track mastery and revisit weak areas.";
  }
  return "Teach with small visual steps; adapt to skill gaps; track mastery.";
}
function nextTurn(){ __ACTIVE_TURN = ++__TURN_SEQ; return __ACTIVE_TURN; }
function isActiveTurn(t){ return t === __ACTIVE_TURN; }
function beginTurn() { return ++__turnCounter; }
function isTurnCurrent(token) { return token === __turnCounter; }
function isAwaitingResponse() {
  return !!__awaitingUser;
}
function setAwaitingResponse(v) {
  __awaitingUser = !!v;
  if (__awaitingUser) {
    try { clearSilenceTimer(); } catch {}
  }
}
async function emitUserAnswer(text, meta = {}) {
  try { setAwaitingResponse(false); } catch {}
  try { stopListening?.(); } catch {}
  return chatTurn(String(text || "").trim());
}
// Detect replies that expect the learner to answer
function replyExpectsAnswer(text=""){
  const t = String(text).toLowerCase();
  return /\?\s*$/.test(text)
      || /\byour turn\b/.test(t)
      || /\bwhat do you think\b/.test(t)
      || /\bhow many\b/.test(t)
      || /\bcan you\b/.test(t)
      || /\btry\b/.test(t);
}
function singularize(n) {
  let s = String(n || "").trim().toLowerCase();
  if (CANON_SYNONYMS[s]) return CANON_SYNONYMS[s];
  if (s.endsWith("ies")) return s.slice(0, -3) + "y";
  if (s.endsWith("s") && !s.endsWith("ss")) return s.slice(0, -1);
  return s;
}
// "three dogs", "3 dogs", "2 apples and 3 apples", titles count too
function parseObjectFromText(text = "", title = "") {
  const src = `${title ? title + " " : ""}${text}`.toLowerCase();

  const WORDNUM = { one:1, two:2, three:3, four:4, five:5, six:6, seven:7, eight:8, nine:9, ten:10 };
  const NOUNS = Object.keys(OBJECT_ICON_MAP)
                .concat(Object.keys(CANON_SYNONYMS))
                .sort((a,b)=>b.length-a.length) // prefer longer (e.g., "butterflies" before "fly")
                .join("|");

  // 2+ apples and 3 apples → sum
  let m = src.match(
    new RegExp(`\\b(\\d+|one|two|three|four|five|six|seven|eight|nine|ten)\\s+(${NOUNS})\\s+(?:and|\\+|plus)\\s+(\\d+|one|two|three|four|five|six|seven|eight|nine|ten)\\s+\\2\\b`)
  );
  if (m) {
    const a = Number(WORDNUM[m[1]] ?? m[1]) || 0;
    const b = Number(WORDNUM[m[3]] ?? m[3]) || 0;
    return { item: m[2], count: a + b };
  }

  // simple: "three dogs", "3 dogs"
  m = src.match(new RegExp(`\\b(\\d+|one|two|three|four|five|six|seven|eight|nine|ten)\\s+(${NOUNS})\\b`));
  if (m) {
    const n = Number(WORDNUM[m[1]] ?? m[1]) || 0;
    return { item: m[2], count: n };
  }

  // title-only like "Counting Dogs"
  m = src.match(new RegExp(`\\b(${NOUNS})s?\\b`));
  if (m) return { item: m[1], count: 3 }; // default to 3 as a friendly starter
  return null;
}
function renderIconGrid({count=1, emoji="🔵", cols=5} = {}){
  const wrap = document.createElement("div");
  wrap.className = "icon-grid";
  wrap.style.cssText = "display:grid;grid-template-columns:repeat("+cols+",1fr);gap:12px;margin-top:8px;";
  for (let i=0;i<count;i++){
    const cell = document.createElement("div");
    cell.style.cssText = "height:72px;border:2px solid #89c2d9;border-radius:10px;display:flex;align-items:center;justify-content:center;font-size:36px;background:#0b1231";
    cell.textContent = emoji;
    wrap.appendChild(cell);
  }
  return wrap;
}
function renderIconRow({ item, count = 1, title = "" } = {}) {
  const wrap = document.createElement("div");
  wrap.style.cssText = "display:flex;flex-wrap:wrap;gap:22px;align-items:center;padding:8px 2px;";

  const url = iconUrlFor(item);

  const makeCircle = () => {
    const d = document.createElement("div");
    d.style.cssText = "width:74px;height:74px;border-radius:50%;border:3px solid #90e0ef;background:#0f1d46;";
    return d;
  };

  for (let i = 0; i < Math.max(0, count | 0); i++) {
    if (url) {
      const img = document.createElement("img");
      img.src = url;
      img.alt = singularize(item);
      img.width = 74; img.height = 74;
      img.style.cssText = "width:74px;height:74px;display:block;filter:drop-shadow(0 1px 0 rgba(0,0,0,.18));";
      wrap.appendChild(img);
    } else {
      wrap.appendChild(makeCircle());
    }
  }
  return wrap;
}
// If you kept the Twemoji OBJECT_ICON_MAP and singularize() from the new patch,
// this tries OpenMoji first (if OPENMOJI_CP exists) then Twemoji.
window.iconUrlFor = window.iconUrlFor || function iconUrlFor(noun) {
  const key = typeof singularize === "function"
    ? singularize(noun)
    : String(noun || "").trim().toLowerCase();

  // Prefer OpenMoji if available
  if (typeof OPENMOJI_CP === "object" && OPENMOJI_CP) {
    const cp = OPENMOJI_CP[key];
    if (cp) return `https://cdn.jsdelivr.net/npm/openmoji@14.0.0/color/svg/${cp}.svg`;
  }

  // Fallback to Twemoji if we have a mapping
  if (typeof OBJECT_ICON_MAP === "object" && OBJECT_ICON_MAP) {
    const hex = OBJECT_ICON_MAP[key];
    if (hex) return `${TWEMOJI_CDN}${hex}.svg`;
  }
  return null;
};
// Returns { a, b, object } or null.
function parseObjectAdditionFromText(text = "") {
  const s = String(text).toLowerCase();

  // noun first (prefer explicit object words if present)
  const nouns = Object.keys(OPENMOJI_CP);
  const noun = nouns.find(n => s.includes(n)) || null;

  // Try “add 2 and 3”, “2 + 3”, “2 and 3”
  let m = s.match(/\badd\s+(\d{1,2})\s+(?:and|\+)\s+(\d{1,2})\b/);
  if (!m) m = s.match(/\b(\d{1,2})\s*(?:\+|and)\s*(\d{1,2})\b/);
  // Try “have 2 X … get 3 more”
  if (!m) m = s.match(/\bhave\s+(\d{1,2})\s+\w+.*?\bget\s+(\d{1,2})\s+(?:more|extra)\b/);

  if (!m) return null;
  const a = parseInt(m[1], 10), b = parseInt(m[2], 10);
  if (!(a >= 0 && b >= 0 && a + b <= 10)) return null; // ten-frame friendly

  return { a, b, object: noun || "star" }; // default to a star if no noun found
}
// very forgiving; finds a noun and a number in the teacher text
function parseCountingFromText(text = "") {
  const s = String(text || "").toLowerCase();
  const nums = (s.match(/\b\d+\b/g) || []).map(n => parseInt(n, 10));
  if (nums.length >= 2 && /\b(add|plus|\+|together|sum|total|get|more)\b/.test(s)) {
    return null; // let addition renderer handle both operands
  }

  const nouns = Object.keys(OPENMOJI_CP || {});
  let noun = nouns.find(n => s.includes(n)) || null;
  if (!noun) {
    const FALLBACKS = ["apple","dog","cat","star","circle","ball","block","shape"];
    noun = FALLBACKS.find(n => s.includes(n)) || "object";
  }

  let m = s.match(/\bcount\s+(\d{1,2})\b/);
  if (!m) m = s.match(/\bthere\s+are\s+(\d{1,2})\b/);

  let count = 0;
  if (m) count = parseInt(m[1], 10);
  else if (nums.length === 1) count = nums[0];
  if (!(count > 0)) return null;

  let emoji = "", imageUrl = "";
  const cp = OPENMOJI_CP && OPENMOJI_CP[noun];
  if (cp) imageUrl = `https://cdn.jsdelivr.net/npm/openmoji@14.0.0/color/svg/${cp}.svg`;

  return { count, noun, emoji, imageUrl };
}
// ==== PATCH[INLINE_BOARD_IN_TEXT] START ====
// Try to extract a JSON object/array from text (supports ```json fences).
function tryParseJSON(raw) {
  const t = String(raw || "").trim();
  if (!t) return null;
  try { return JSON.parse(t); } catch {}
  // Recover common cases by trimming to balanced braces/brackets
  const o1 = t.indexOf("{"), o2 = t.lastIndexOf("}");
  if (o1 !== -1 && o2 > o1) { try { return JSON.parse(t.slice(o1, o2 + 1)); } catch {} }
  const a1 = t.indexOf("["), a2 = t.lastIndexOf("]");
  if (a1 !== -1 && a2 > a1) { try { return JSON.parse(t.slice(a1, a2 + 1)); } catch {} }
  return null;
}
function parseInlineBoardJSON(text = "") {
  const s = String(text);
  // Prefer fenced blocks
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    const parsed = tryParseJSON(fenced[1]);
    if (parsed && (parsed.kind || (Array.isArray(parsed) && parsed[0]?.kind))) return parsed;
  }
  const parsed = tryParseJSON(s);
  if (parsed && (parsed.kind || (Array.isArray(parsed) && parsed[0]?.kind))) return parsed;
  return null;
}
/* =============================
   B05. Inactivity auto-pause UI
   ============================= */
// Count real user gestures as “activity”
['click','keydown','touchstart','pointerdown','focus'].forEach(ev =>
  window.addEventListener(ev, () => { lastUserAction = Date.now(); }, { passive: true })
);

// When tab becomes visible again, reset the timer
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) lastUserAction = Date.now();
});

// Periodically nudge SR in case some browsers stop delivering events.
const SR_KEEPALIVE_MS = 12000;
 // ensure single timer
 if (window.__SR_KEEPALIVE_ID__) clearInterval(window.__SR_KEEPALIVE_ID__);
 window.__SR_KEEPALIVE_ID__ = setInterval(() => {
   try {
     if (listening && voiceEnabled && !talking && !cooldown && !document.hidden) {
       ensureSRStart(0); // idempotent
     }
   } catch {}
 }, SR_KEEPALIVE_MS);
const INACTIVITY_MS   = 2 * 60 * 1000;  // 2 minutes
const INACTIVITY_TICK = 15000;          // 15 seconds
if (window.__INACTIVITY_ID__) clearInterval(window.__INACTIVITY_ID__);
window.__INACTIVITY_ID__ = setInterval(() => {
  if (
    listening &&
    !talking &&
    !isAwaitingResponse() &&            // ⬅️ don’t pause while expecting an answer
    (Date.now() - lastUserAction) > INACTIVITY_MS
  ) {
    stopFlow();
    setStatus("Paused for inactivity");
  }
}, INACTIVITY_TICK);
// CHANGE: mode-aware UI + voice toggle defaults
let currentAge = Number(ageEl?.value || 18);
let voiceEnabled = true;          // global voice state (all modes)
let userToggledVoice = false;     // track manual override to not clobber later
const MIN_BOARD_DWELL_MS = 6000;   // require 6s on screen before auto-advancing
let boardLastUpdatedAt = 0;
function markBoardUpdate() {
  boardLastUpdatedAt = Date.now();
  boardPinned = true;  // keep until the user speaks/types again
}
function canAutoAdvanceBoard() {
  return !boardPinned || (Date.now() - boardLastUpdatedAt) >= MIN_BOARD_DWELL_MS;
}
const MOBILE_MQ = window.matchMedia("(max-width: 520px)");
/* ==========================================================
   B06. Platform detection & AudioContext unlock (iOS Safari)
   ========================================================== */
const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
               (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

let audioCtx = null, ttsGain = null, ttsSource = null;
async function ensureAudioContext() {
  if (!IS_IOS) return true;
  if (!audioCtx) {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: "interactive" });
    ttsGain = audioCtx.createGain();
    ttsGain.connect(audioCtx.destination);
    ttsGain.gain.value = 1.0;
    window.__SUNNY_AC__ = audioCtx;
  }
  if (audioCtx.state !== "running") {
    // 10ms silent beep to "unlock" output
    const osc = audioCtx.createOscillator();
    osc.connect(ttsGain);
    osc.start();
    osc.stop(audioCtx.currentTime + 0.01);
    osc.onended = () => { try { osc.disconnect(); } catch {} };
    await audioCtx.resume();
  }
  return audioCtx?.state === "running";
}
// Unlock on the first gesture
["pointerdown","touchstart","click","keydown"].forEach(ev => {
  window.addEventListener(ev, () => { ensureAudioContext(); }, { once:true, passive:true });
});
/* ===============================================
   B07. iOS WebAudio TTS support (player & cooldown)
   =============================================== */
// ==== SAFE iOS WebAudio TTS (doesn't touch desktop/Android) ====
// Use WebAudio for TTS on iOS to prevent audio route flips (speaker <-> mic)
const USE_WEB_AUDIO_TTS = IS_IOS; // set to false to disable quickly
let waSource = null;    // current BufferSource if using WebAudio
let ttsStartedAt = 0;   // desktop echo guard window
let ttsEndedAt = 0;     // mark precise end for echo window
// Platform-aware TTS cooldown
const IOS_COOLDOWN_MS = 350;   // enough to avoid iOS self-hear
const DESKTOP_COOLDOWN_MS = 100; // snappy desktop restart
function getTTSCooldown() {
  return USE_WEB_AUDIO_TTS ? IOS_COOLDOWN_MS : DESKTOP_COOLDOWN_MS;
}
// iOS-only WebAudio player for MP3 bytes (ArrayBuffer/Uint8Array/Blob).
async function playTTS_iOS(mp3Bytes, fallbackText = "") {
  if (!(await ensureAudioContext())) {
    setStatus("Tap anywhere to enable sound");
    return;
  }

  // Normalize to ArrayBuffer
  let arrBuf;
  if (mp3Bytes instanceof ArrayBuffer) {
    arrBuf = mp3Bytes.slice(0);
  } else if (mp3Bytes instanceof Uint8Array) {
    arrBuf = mp3Bytes.buffer.slice(mp3Bytes.byteOffset, mp3Bytes.byteOffset + mp3Bytes.byteLength);
  } else if (mp3Bytes instanceof Blob) {
    arrBuf = await mp3Bytes.arrayBuffer();
  } else {
    console.warn("[playTTS_iOS] Unsupported mp3Bytes:", typeof mp3Bytes);
    return;
  }

  // Cancel any older source
  if (ttsSource) {
    try { ttsSource.onended = null; } catch {}
    try { ttsSource.stop(0); } catch {}
    try { ttsSource.disconnect(); } catch {}
    ttsSource = null;
  }

  const myToken = ++ttsToken;

  try {
    // Safari-safe decode
    let buf;
    try {
      buf = await audioCtx.decodeAudioData(arrBuf.slice(0));
    } catch {
      buf = await new Promise((res, rej) => audioCtx.decodeAudioData(arrBuf.slice(0), res, rej));
    }
    if (ttsToken !== myToken) return;

    ttsSource = audioCtx.createBufferSource();
    ttsSource.buffer = buf;
    ttsSource.connect(ttsGain);

    beginTTS();                  // talking=true, stopSR(), echo-guard timestamp
    ttsSource.start(0);

    // ---- Watchdog in case 'onended' never fires on iOS ----
    const est = Math.max(15000, Math.round((ttsSource.buffer?.duration || 0) * 1000) + 800);
    let done = false;
    const endNow = () => {
      if (done) return;
      done = true;
      try { ttsSource && (ttsSource.onended = null); } catch {}
      try { ttsSource && ttsSource.disconnect(); } catch {}
      ttsSource = null;
      if (ttsToken === myToken) finishTTS();  // cooldown + SR resume
    };
    const safety = setTimeout(endNow, est);

    ttsSource.onended = () => {
      clearTimeout(safety);
      endNow();
    };
  } catch (e) {
    console.warn("[iOS] decode/play failed → Web Speech fallback:", e);
    try { await speakWeb(fallbackText || " "); } catch {}
  }
}
/* ====================================
   B08. Silence watchdog (proactive T&L)
   ==================================== */
// --- Silence watchdog (global) ---
let silenceTimer = null;
const SILENCE_MS = 30000;                 // from 7000 → 30s
const MAX_NUDGES = 2;
let nudgesSent = 0;
// Helper to detect a child that looks like a board spec
function isBoardLike(x) {
  return !!(x && typeof x === "object" && (x.kind || x.data || x.items));
}
/**
 * Render a board JSON spec into the study board.
 * Supports composite boards (sequence/stack/group/list with board-like children).
 * @param {object} board - board spec
 * @param {object} [opts]
 *   - nested: when true, do not snapshot/clear the main board or re-wire toolbars
 *   - mount:  DOM node to render into (defaults to boardContent)
 */

function clearSilenceTimer() {
  if (silenceTimer) {
    clearTimeout(silenceTimer);
    silenceTimer = null;
  }
}
async function renderBoardForTurn({ data, turnId }) {
  if (!isActiveTurn(turnId) || !data?.board) return false;

  // Prefer exact renderer by kind; fall back to your existing generic ones.
  const b = data.board;
  let ok = false;

  // Always use JSON title/question; never derive from free text.
  try {
    if (b.kind === "number_line.v2")       ok = !!renderNumberLineSVG(b.spec) && commitBoardNode(renderNumberLineSVG(b.spec), b, turnId);
    else if (b.kind === "spelling.v2")     ok = commitBoardNode(renderSpellingBoard(b.spec), b, turnId);
    else if (b.kind === "shapes.v1")       ok = commitBoardNode(renderShapesScene(b.spec), b, turnId);
    else                                    ok = commitBoardNode(renderBoardFromJSON(b), b, turnId); // your existing JSON handler
  } catch (e) {
    console.warn("[renderBoardForTurn] failed:", e);
  }
  if (ok) { boardPinned = true; markBoardUpdate?.(); try { positionInkOverBoard?.(); } catch {} }
  return ok;

  function commitBoardNode(node, meta, tId){
    if (!node || (tId && !isActiveTurn(tId))) return false;
    if (!boardContent) return false;

    // Compose header block (title/question) from JSON ONLY
    const wrap = document.createElement("div");
    wrap.innerHTML = "";
    if (meta.title) {
      const h = document.createElement("div");
      h.style.cssText="font-weight:700;margin:0 0 6px";
      h.textContent = meta.title;
      wrap.appendChild(h);
    }
    if (meta.question) {
      const q = document.createElement("div");
      q.style.cssText="opacity:.9;margin:0 0 10px";
      q.textContent = meta.question;
      wrap.appendChild(q);
    }
    wrap.appendChild(node);

    // Atomic replace
    boardContent.innerHTML = "";
    boardContent.appendChild(wrap);
    boardContent.dataset.turn = String(tId || 0);
    window.boardLastUpdatedAt = Date.now();
    return true;
  }
}
function renderBoardFromJSON(board, opts = {}) {
  const nested = !!opts.nested;
  const mount  = opts.mount || boardContent;
  const parentTitle = opts.parentTitle || "";
  if (!board || !mount) return false;

  try {
    if (!nested) {
      ensureBoardToolbar();               // keep your toolbar
      snapshotBoardIfAny("Previous Board");
      mount.innerHTML = "";
    }

    const kind  = String(board.kind || "").toLowerCase();
    const data  = board.data || {};
    const items = board.items || [];

    // Title & topic
    const titleText = board.title || data.title;
    window.__CURRENT_TOPIC__ = slugTopic(titleText || board?.kind || "");
    try {
      const topic = currentTopicFromBoard(board, null) || window.__CURRENT_TOPIC__;
      if (isChild() && studyMode) updateMastery(topic, "seen");
    } catch {}

    // Optional title (smaller inside nested blocks)
 if (titleText) {
    // Skip duplicate title when nested under an identical parent title
    const sameAsParent = nested && parentTitle &&
                         slugTopic(titleText) === slugTopic(parentTitle);
    if (!sameAsParent) {
      const t = document.createElement("div");
      t.style.fontWeight = nested ? "600" : "700";
      t.style.margin = nested ? "4px 0 6px" : "0 0 8px";
      t.textContent = String(titleText);
      mount.appendChild(t);
    }
  }

    // ---------- Composite boards ----------
    const isCompositeKind = ["sequence", "stack", "group", "list"].includes(kind);
    const hasBoardChildren = Array.isArray(items) && items.some(isBoardLike);

      if ((isCompositeKind && hasBoardChildren) || (!kind && hasBoardChildren)) {
      // Render each child board in order
      const wrapper = document.createElement("div");
      wrapper.style.display = "flex";
      wrapper.style.flexDirection = "column";
      wrapper.style.gap = "12px";

      items.forEach((child, i) => {
        // If it isn't a board, show a small note line and continue
        if (!isBoardLike(child)) {
          const p = document.createElement("div");
          p.style.opacity = "0.9";
          p.textContent = String(
            (typeof child === "object") ? (child.text ?? child.label ?? child.title ?? JSON.stringify(child))
                                         : child
          );
          wrapper.appendChild(p);
          return;
        }

        const sec = document.createElement("div");
        sec.style.borderRadius = "10px";
        sec.style.padding = "6px 0";
        // Render child into this section (nested = true to avoid double toolbar/snapshot)
        renderBoardFromJSON(child, { nested: true, mount: sec, parentTitle: titleText || "" });
        wrapper.appendChild(sec);
      });

      mount.appendChild(wrapper);
      recordLessonSection(titleText || "Activity", mount);
      try { positionInkOverBoard(); } catch {}
      return true;
    }

if (kind === "lesson") {
 const lessonObj = {
   ...(data || {}),
   title: titleText || data?.title || "Lesson",
   items: Array.isArray(data?.items) ? data.items : (Array.isArray(items) ? items : [])
 };
 const sec = renderLessonBoard(lessonObj);
 if (sec) mount.appendChild(sec);
 recordLessonSection(lessonObj.title, mount);
 try { positionInkOverBoard?.(); } catch {}
 return true;
 }
    // ---------- Icon grid (emoji/image counting) ----------
    if (kind === "icon_grid" || data.emoji || data.iconUrl) {
      const node = renderIconGrid({
        count: Number(data.count ?? 1),
        columns: Number(data.columns ?? 5),
        emoji: data.emoji || "",
        imageUrl: data.iconUrl || ""
      });
      mount.appendChild(node);
      recordLessonSection(titleText || "Counting", mount);
      try { positionInkOverBoard(); } catch {}
      return true;
    }

    // Icons by noun (e.g., {kind:"icons", data:{item:"dog", count:3}})
    if (kind === "icons" || data.item || data.icon || typeof data.count === "number") {
      const g = data.item || data.icon || (titleText ? (parseObjectFromText("", titleText)?.item) : null);
      const count = Number(data.count ?? (titleText ? (parseObjectFromText("", titleText)?.count) : 0)) || 0;
      if (g && count > 0) {
        mount.appendChild(renderIconRow({ item: g, count }));
        recordLessonSection(titleText || `Counting ${singularize(g)}${count>1?"s":""}`, mount);
        try { positionInkOverBoard(); } catch {}
        return true;
      }
    }
    // Heuristic: title mentions a known noun → show a small starter row
    if (!data.item && titleText) {
      const g = parseObjectFromText("", titleText);
      if (g?.item) {
        mount.appendChild(renderIconRow({ item: g.item, count: g.count || 3 }));
        recordLessonSection(titleText, mount);
        try { positionInkOverBoard(); } catch {}
        return true;
      }
    }

    // ---------- Scenes / shapes ----------
    if (kind === "shapes" || kind === "scene" || (Array.isArray(data.shapes) && data.shapes.length)) {
      mount.appendChild(renderShapesScene(data));
      recordLessonSection(titleText || "Scene", mount);
      try { positionInkOverBoard(); } catch {}
      return true;
    }

    // ---------- Ten frame (with optional emoji/image) ----------
    if (kind === "ten_frame") {
      if (data.emoji || data.iconUrl) {
        const node = renderIconGrid({
          count: Number(data.count ?? 0) + Number(data.second_count ?? 0),
          columns: 5,
          emoji: data.emoji || "",
          imageUrl: data.iconUrl || ""
        });
        mount.appendChild(node);
      } else {
        const node = renderTenFrame({
          count: Number(data.count ?? 0),
          second_count: Number(data.second_count ?? 0),
          title: titleText || "Ten Frame",
          object: data.object || ""
        });
        mount.appendChild(node);
      }
      recordLessonSection(titleText || "Ten Frame", mount);
      try { positionInkOverBoard(); } catch {}
      return true;
    }

    // ---------- Number line ----------
    if (kind === "number_line") {
      const spec = {
        min: Number(data.min ?? 0),
        max: Number(data.max ?? 10),
        tick: Number(data.tick ?? 1),
        path: Array.isArray(data.path) ? data.path : []
      };
      const svg = renderNumberLineSVG(spec);
      if (svg) mount.appendChild(svg);
      recordLessonSection(titleText || "Number Line", mount);
      try { positionInkOverBoard(); } catch {}
      return true;
    }

    // ---------- Spelling ----------
    if (kind === "spelling" && (data.word || data.letters)) {
      const word = (data.word || (data.letters || []).join("") || "").toUpperCase();
      const letters = (data.letters || word.split("")).map(x => String(x).toUpperCase());
      mount.appendChild(renderSpellingBoard({ word, letters }));
      recordLessonSection(titleText || `Spell ${word}`, mount);
      try { positionInkOverBoard(); } catch {}
      return true;
    }

    // ---------- Formula (LaTeX) ----------
    if (kind === "formula" && data.latex) {
      renderMathToBoard("$$" + data.latex + "$$");
      recordLessonSection(titleText || "Formula", mount);
      try { positionInkOverBoard(); } catch {}
      return true;
    }

    // ---------- Code (any language) + optional WaveDrom ----------
    if (kind === "code" || data.code || board.language) {
      const language = (data.language || board.language || "").toLowerCase();
      const code     = data.code || (Array.isArray(items) ? items.join("\n") : "");
      const highlights = Array.isArray(board.highlights) ? board.highlights
                        : Array.isArray(data.highlights) ? data.highlights : [];
      mount.appendChild(
        renderCodeBlock({ language, code, title: titleText || (language ? `${language.toUpperCase()} Code` : "Code"), highlights })
      );
      const waveSpec = board.wave || data.wave || null;
      if (waveSpec) {
        const d = document.createElement("div");
        d.style.marginTop = "10px";
        mount.appendChild(d);
        renderWaveDrom(d, waveSpec); // fire-and-forget
      }
      recordLessonSection(titleText || "Code", mount);
      try { positionInkOverBoard(); } catch {}
      return true;
    }

    // ---------- Mermaid diagrams ----------
    if (kind === "diagram" || kind === "mermaid" || data.mermaid) {
      const txt = data.mermaid || (Array.isArray(items) ? items.join("\n") : "");
      renderMermaid(txt).then(node => {
        if (node) {
          mount.appendChild(node);
          recordLessonSection(titleText || "Diagram", mount);
        }
      });
      try { positionInkOverBoard(); } catch {}
      return true;
    }

    // ---------- Steps (strings only) ----------
    if (kind === "steps" && Array.isArray(items) && !items.some(isBoardLike)) {
      mount.appendChild(renderSteps(items, titleText || "Steps"));
      recordLessonSection(titleText || "Steps", mount);
      try { positionInkOverBoard(); } catch {}
      return true;
    }

    // ---------- Quiz ----------
  if (kind === "quiz") {
    const q = {
    question: board?.question ?? data?.question ?? "",
    choices:  Array.isArray(board?.choices) ? board.choices
            : Array.isArray(data?.choices) ? data.choices : [],
    answerIndex: board?.answerIndex ?? data?.answerIndex ?? 0,
    rationale:   board?.rationale ?? data?.rationale
  };
  mount.appendChild(renderQuizCard(q));
      recordLessonSection(titleText || "Quick Check", mount);
      try { positionInkOverBoard(); } catch {}
      try { setAwaitingResponse(true); } catch {}
      return true;
    }

    // ----- List of points (ONLY when kind === "list") -----
if (kind === "list") {
  const ul = document.createElement("ul");
  ul.style.margin = "0";
  ul.style.paddingLeft = "18px";

  (items || []).forEach((s) => {
    const li = document.createElement("li");

    let text;
    if (s == null) {
      text = "";
    } else if (typeof s === "string" || typeof s === "number" || typeof s === "boolean") {
      text = String(s);
    } else if (Array.isArray(s)) {
      text = s.map(x => (x && typeof x === "object")
        ? (x.text ?? x.label ?? x.title ?? x.name ?? JSON.stringify(x))
        : String(x)
      ).join(", ");
    } else if (typeof s === "object") {
      text = s.text ?? s.label ?? s.title ?? s.name ?? s.value ?? s.id ?? JSON.stringify(s);
      if (typeof text !== "string") text = String(text);
    } else {
      text = String(s);
    }

    li.textContent = text;
    ul.appendChild(li);
  });

  boardContent.appendChild(ul);
  recordLessonSection(titleText || "Lesson Points", boardContent);
  try { positionInkOverBoard(); } catch {}
  return true;
}

    // ---------- Debug fallback ----------
    const pre = document.createElement("pre");
    pre.textContent = JSON.stringify(board, null, 2);
    mount.appendChild(pre);
    recordLessonSection(titleText || "Board", mount);
    try { positionInkOverBoard(); } catch {}
    return true;

  } catch (e) {
    console.warn("[board] JSON render failed:", e);
    return false;
  }
}
function renderLessonBoard(lesson = {}) {
  const frag = document.createDocumentFragment();
  // Title
  const titleEl = document.createElement("div");
  titleEl.style.fontWeight = "700";
  titleEl.style.margin = "0 0 6px";
  titleEl.textContent = lesson.title || "Lesson";
  frag.appendChild(titleEl);
  // Key points
  if (Array.isArray(lesson.key_points) && lesson.key_points.length) {
    const ul = document.createElement("ul");
    ul.style.paddingLeft = "18px";
    ul.style.margin = "6px 0 10px";
    lesson.key_points.forEach(pt => {
      const li = document.createElement("li");
      li.innerHTML = `<span class="kp">${escapeHtml(String(pt))}</span>`;
      li.addEventListener("click", () => li.classList.toggle("hi"));
      ul.appendChild(li);
    });
    frag.appendChild(ul);
  }

  // Optional code block (simple)
  if (lesson.code?.text) {
    const pre = document.createElement("pre");
    pre.className = "lesson-code";
    pre.textContent = String(lesson.code.text || "");
    frag.appendChild(pre);
  }

  // Optional standalone waveform
  if (lesson.waveform) {
    const w = renderWaveformSVG(lesson.waveform);
    if (w) frag.appendChild(w);
  }

  // Nested items (e.g., spelling, quiz, diagrams, etc.)
  if (Array.isArray(lesson.items)) {
    lesson.items.forEach(sub => {
      if (!sub || typeof sub !== "object") return;
      const k = String(sub.kind || "").toLowerCase();

      if (k === "spelling" && (sub.word || sub.letters)) {
        frag.appendChild(renderSpellingBoard({
          word: (sub.word || (sub.letters || []).join("") || "").toUpperCase(),
          letters: (sub.letters || (String(sub.word || "").toUpperCase().split("")))
        }));
        return;
      }

if (k === "icon_grid" || k === "icons") {
  frag.appendChild(renderIconGrid({
    count: Number(sub.data?.count ?? sub.count ?? 1),
    emoji: sub.data?.emoji || sub.emoji || "🔵",
    columns: Number(sub.data?.columns ?? sub.columns ?? 5) // ← use 'columns'
  }));
  return;
}

      if (k === "ten_frame") {
        if (sub.data?.emoji || sub.data?.iconUrl) {
          frag.appendChild(renderIconGrid({
            count: Number(sub.data?.count ?? 0) + Number(sub.data?.second_count ?? 0),
            emoji: sub.data?.emoji || "",
            cols: 5
          }));
        } else {
          frag.appendChild(renderTenFrame({
            count: Number(sub.data?.count ?? sub.count ?? 0),
            second_count: Number(sub.data?.second_count ?? sub.second_count ?? 0),
            title: sub.title || "Ten Frame"
          }));
        }
        return;
      }

      if (k === "number_line") {
        const svg = renderNumberLineSVG({
          min: Number(sub.data?.min ?? sub.min ?? 0),
          max: Number(sub.data?.max ?? sub.max ?? 10),
          tick: Number(sub.data?.tick ?? sub.tick ?? 1),
          path: Array.isArray(sub.data?.path) ? sub.data.path : (Array.isArray(sub.path) ? sub.path : [])
        });
        if (svg) frag.appendChild(svg);
        return;
      }

      if (k === "diagram" || k === "mermaid") {
        const txt = sub.data?.mermaid || (Array.isArray(sub.items) ? sub.items.join("\n") : "");
        renderMermaid(txt).then(node => { if (node) frag.appendChild(node); });
        return;
      }

      // Fallback: render sub board via JSON path
      if (k) {
        // Reuse the main renderer for any other kinds
        const holder = document.createElement("div");
        // Pass through as if it were a top-level board
        try { renderBoardFromJSON(sub); } catch {}
        return;
      }
    });
  }

  // Toolbar (PDF) – keep existing
  let tb = document.getElementById("lessonToolbar");
  if (!tb) {
    tb = document.createElement("div");
    tb.id = "lessonToolbar";
    tb.style.margin = "8px 0 0";
    tb.innerHTML = `<button id="saveLessonPdf" class="btn">Save Lesson PDF</button>`;
    frag.appendChild(tb);
    document.getElementById("saveLessonPdf")?.addEventListener("click", exportBoardToPDF);
  }

  return frag;
}
function renderTenFrame(data = {}) {
  const { count = 0, second_count = 0, title, object, sprite } = data;
  const svgNS = "http://www.w3.org/2000/svg";
  const W = 420, H = 160, PAD = 24;
  const cols = 5, rows = 2;
  const cw = (W - PAD*2) / cols, ch = (H - PAD*2) / rows;
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.style.width = "100%";
  svg.style.height = "auto";
  svg.style.background = "#0f1d46";
  svg.style.border = "1px solid #283056";
  svg.style.borderRadius = "8px";

  // grid boxes
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const rect = document.createElementNS(svgNS, "rect");
      rect.setAttribute("x", PAD + c*cw);
      rect.setAttribute("y", PAD + r*ch);
      rect.setAttribute("width", cw);
      rect.setAttribute("height", ch);
      rect.setAttribute("fill", "none");
      rect.setAttribute("stroke", "var(--border)");
      rect.setAttribute("stroke-width", "2");
      svg.appendChild(rect);
    }
  }

  // painter: circle OR image
  const spriteUrl = sprite || iconUrlFor(object);
  const placeItem = (i, tint = "#90e0ef") => {
    const r = Math.floor(i / cols);
    const c = i % cols;
    const x = PAD + c*cw, y = PAD + r*ch;

    if (spriteUrl) {
      const img = document.createElementNS(svgNS, "image");
      // inset to fit nicely inside the cell
      const pad = Math.min(cw, ch) * 0.18;
      img.setAttributeNS(null, "href", spriteUrl);
      img.setAttribute("x", x + pad);
      img.setAttribute("y", y + pad);
      img.setAttribute("width", cw - pad*2);
      img.setAttribute("height", ch - pad*2);
      img.setAttribute("preserveAspectRatio", "xMidYMid meet");
      svg.appendChild(img);
    } else {
      // fallback dot
      const cx = x + cw/2;
      const cy = y + ch/2;
      const circle = document.createElementNS(svgNS, "circle");
      circle.setAttribute("cx", cx);
      circle.setAttribute("cy", cy);
      circle.setAttribute("r", Math.min(cw, ch) * 0.22);
      circle.setAttribute("fill", tint);
      svg.appendChild(circle);
    }
  };

  const a = Math.max(0, Math.min(10, Number(count) || 0));
  const b = Math.max(0, Math.min(10 - a, Number(second_count) || 0));
  for (let i = 0; i < a; i++) placeItem(i, "#90e0ef");     // first amount
  for (let i = a; i < a + b; i++) placeItem(i, "#f8c555"); // second amount

  return svg;
}
function renderBoardFromText(text) {
  if (!boardContent) return;
  ensureBoardToolbar();                 // keep toolbar
  snapshotBoardIfAny("Previous Board");// save before overwrite

  const s = String(text || "").trim();
  if (!s) return;

  // Track topic (unchanged)
  try {
    const t = currentTopicFromBoard(null, s);
    if (t) window.__CURRENT_TOPIC__ = t;
    if (isChild() && studyMode && t) updateMastery(t, "seen");
  } catch {}

  // Pictures (also hides preview if none)
  const img = parseImageFromText(s);
  setBoardImageFromURL(img);

  // --- 1) TWO-OPERAND OBJECT ADDITION FIRST (show BOTH sets)
  const objAdd = parseObjectAdditionFromText(s);
  if (objAdd) {
    boardContent.innerHTML = "";
    const { a, b, object } = objAdd;
    const title = `Add ${a} + ${b} ${object}${(a + b) !== 1 && !/s$/.test(object) ? "s" : ""}`;
    const node = renderTenFrame({ count: a, second_count: b, title, object });
    boardContent.appendChild(node);
    recordLessonSection(title, boardContent);
    try { positionInkOverBoard(); } catch {}
    return;
  }

  // --- 2) K-Mode “counting nouns” (single number) → icon grid
  if (isChild() && studyMode) {
    const spec = parseCountingFromText(s);
    if (spec && (spec.emoji || spec.imageUrl || spec.count)) {
      boardContent.innerHTML = "";

      const title = document.createElement("div");
      title.style.cssText = "font-weight:600;margin:0 0 8px";
      title.textContent = "Counting " + (spec.noun?.endsWith("s") ? spec.noun : (spec.noun || "objects") + "s");
      boardContent.appendChild(title);

      boardContent.appendChild(renderIconGrid({
        count: spec.count,
        columns: 5,
        emoji: spec.emoji || "",
        imageUrl: spec.imageUrl || ""
      }));
      recordLessonSection(title.textContent, boardContent);
      try { positionInkOverBoard(); } catch {}
      return;
    }
  }

  // --- 3) Generic counting (single number) as a fallback
  const cnt = parseCountingFromText(s);
  if (cnt) {
    boardContent.innerHTML = "";

    const title = document.createElement("div");
    title.style.cssText = "font-weight:600;margin:0 0 8px";
    title.textContent = "Counting " + (cnt.noun?.endsWith("s") ? cnt.noun : (cnt.noun || "objects") + "s");
    boardContent.appendChild(title);

    boardContent.appendChild(renderIconGrid({
      count: cnt.count,
      columns: 5,
      emoji: cnt.emoji || "",
      imageUrl: cnt.imageUrl || ""
    }));
    recordLessonSection(title.textContent, boardContent);
    try { positionInkOverBoard(); } catch {}
    return;
  }

  // --- 4) Math / LaTeX
  if (containsMath(s)) {
    boardContent.innerHTML = "";
    renderMathToBoard(s);
    recordLessonSection("Math Notes", boardContent);
    try { positionInkOverBoard(); } catch {}
    return;
  }

  // --- 5) Shapes
  const shape = parseShapeInstruction(s);
  if (shape) {
    boardContent.innerHTML = "";
    boardContent.appendChild(renderShapeSVG(shape));
    recordLessonSection("Shape", boardContent);
    try { positionInkOverBoard(); } catch {}
    return;
  }

  // --- 6) Fenced code & Mermaid
  const fence = parseCodeFence(s);
  if (fence) {
    boardContent.innerHTML = "";
    if (fence.language === "mermaid") {
      renderMermaid(fence.code).then(node => {
        if (node) {
          boardContent.appendChild(node);
          recordLessonSection("Diagram", boardContent);
        }
      });
    } else {
      boardContent.appendChild(
        renderCodeBlock({ language: fence.language, code: fence.code, title: "Code Example" })
      );
      recordLessonSection("Code Example", boardContent);
    }
    try { positionInkOverBoard(); } catch {}
    return;
  }

  // --- 7) Spelling
  const spell = parseSpellingFromText(s);
  if (spell) {
    boardContent.innerHTML = "";
    boardContent.appendChild(renderSpellingBoard(spell));
    recordLessonSection("Spelling Notes", boardContent);
    try { positionInkOverBoard(); } catch {}
    return;
  }

  // --- 8) Poem / verse
  if (looksLikePoem(s)) {
    boardContent.innerHTML = "";
    boardContent.appendChild(renderPoem(s));
    recordLessonSection("Poem Notes", boardContent);
    try { positionInkOverBoard(); } catch {}
    return;
  }

  // --- 9) Text fallbacks
  if (/\n/.test(s)) {
    const pre = document.createElement("pre");
    pre.style.margin = "0";
    pre.style.whiteSpace = "pre-wrap";
    pre.textContent = s;
    boardContent.innerHTML = "";
    boardContent.appendChild(pre);
    recordLessonSection("Notes", boardContent);
    try { positionInkOverBoard(); } catch {}
    return;
  }

  // Bullet steps from sentences
  const bits = s.split(/(?<=[.!?])\s+/).filter(Boolean).slice(0, 12);
  const ol = document.createElement("ol");
  ol.style.margin = "0";
  ol.style.paddingLeft = "18px";
  bits.forEach(b => {
    const li = document.createElement("li");
    li.textContent = b;
    ol.appendChild(li);
  });
  boardContent.innerHTML = "";
  boardContent.appendChild(ol);
  recordLessonSection("Steps", boardContent);
}
async function startSilenceTimer() {
  clearSilenceTimer();
  if (!voiceEnabled) return;

  const { ms, max } = getSilenceProfile();
  silenceTimer = setTimeout(async () => {
    try {
      if (!listening || talking || document.hidden || nudgesSent >= max) return;

      // Do not auto-nudge or auto-advance while awaiting a learner answer
      if (typeof isAwaitingResponse === "function" && isAwaitingResponse()) {
        startSilenceTimer(); // keep the watchdog alive, but don't interrupt
        return;
      }

      // Child mode adaptivity remains (but respects awaiting above)
      if (isChild() && studyMode) {
        if (childFlow.phase === "explaining") { startSilenceTimer(); return; }
        if (childFlow.awaiting) {
          const prompt = "Your turn—what do you think?";
          appendBubble("coach", prompt);
          history.push({ sender: "coach", text: prompt });
          lastCoach = prompt;
          nudgesSent++;
          if (voiceEnabled) await speakInChunks(prompt);
          startSilenceTimer();
          return;
        }
      }

if (!canAutoAdvanceBoard?.()) { startSilenceTimer(); return; }

if (!ENABLE_PROACTIVE_CHAT) {
  // Local, gentle nudge — do NOT call backend or touch the board.
  const nudge = "Your turn—what do you think?";
  if (shouldShowCoach(nudge)) {
    appendBubble("coach", nudge);
    history.push({ sender: "coach", text: nudge });
    lastCoach = nudge;
    if (voiceEnabled) await speakInChunks(nudge);
  }
  nudgesSent++;
  startSilenceTimer();
  return;
}
    } catch {}
  }, ms);
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { stopFlow(); } else if (!listening && voiceEnabled) { /* optional: require a tap */ }
});
window.addEventListener("beforeunload", () => { try { stopFlow(); } catch {} });

// ---- iOS audio unlock + WebAudio resume ----
let iosAudioPrimed = false;
async function warmupIOSAudio() {
  if (iosAudioPrimed) return;
  try {
    if (audioEl) {
      audioEl.setAttribute?.("playsinline", "");
      audioEl.preload = "auto";
      audioEl.muted = false;
      audioEl.volume = 1.0;
    }

    await ensureAudioContext();

    // Use the SAME unlocked context created by ensureAudioContext()
    const ACx = audioCtx || window.__SUNNY_AC__;
    if (!ACx) {
      console.warn("[iOS] No unlocked AudioContext yet");
      return;
    }

    // brief silent buffer to keep route open
    const frames = Math.max(1, Math.floor(ACx.sampleRate * 0.2));
    const buf = ACx.createBuffer(1, frames, ACx.sampleRate);
    const src = ACx.createBufferSource();
    src.buffer = buf;
    src.connect(ACx.destination);
    try { src.start(0); } catch {}
    src.onended = () => { try { src.disconnect(); } catch {} };

    // tiny <audio> prime to satisfy media policy on some iOS versions
    if (audioEl) {
      const SILENCE_MP3 = "data:audio/mpeg;base64,//uQZAAAAAAAAAAAAAAAAAAAAAAAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAARCABkAGQDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAGgAAAA";
      const prev = audioEl.src;
      audioEl.muted = true;
      audioEl.src = SILENCE_MP3;
      try { await audioEl.play(); } catch {}
      try { audioEl.pause(); } catch {}
      audioEl.currentTime = 0;
      audioEl.src = prev || "";
      audioEl.muted = false;
    }

    iosAudioPrimed = true;
  } catch (e) {
    console.warn("[iOS] warmup failed (will still try to speak later):", e);
  }
}
/* ======================================
   B09. Small helpers & message rendering
   ====================================== */
function learnerKey() {
  const first = (firstNameEl?.value || "anon").trim().toLowerCase();
  const age   = Number(ageEl?.value || 0);
  return `${first || "anon"}_${age || 0}`;
}
// Load the learner profile ONLY if the caller is the signed-in user.
// Falls back to an in-memory default profile when not signed in or blocked by rules.
async function loadLearnerProfile(uid) {
  const authUid = auth.currentUser?.uid || null;

  if (!uid || !authUid || uid !== authUid) {
    console.warn("[profile] Skipping load — not signed in or UID mismatch", { uid, authUid });
    userProfile = {
      age: Number(ageEl?.value || 0),
      assessed_v1: false,
      mastery: {},
      goals: [],
      prefs: {}
    };
    return;
  }
  try {
    const key = learnerKey();
    const ref = doc(db, "users", uid, "learners", key);
    const snap = await getDoc(ref);

    userProfile = snap.exists()
      ? snap.data()
      : { age: Number(ageEl?.value || 0), assessed_v1: false, mastery: {}, goals: [], prefs: {} };

    console.debug("[profile] Loaded", { path: `users/${uid}/learners/${key}`, exists: snap.exists() });
  } catch (e) {
    // Most common: permission-denied when rules don’t allow this user
    console.error("[profile] getDoc failed", { code: e?.code, message: e?.message, uid: authUid });
    if (e?.code === "permission-denied") {
      setStatus("Can’t load profile (permissions). Check Firestore rules.");
    }
    // fall back to a safe in-memory profile
    userProfile = {
      age: Number(ageEl?.value || 0),
      assessed_v1: false,
      mastery: {},
      goals: [],
      prefs: {}
    };
  }
}
// Save the learner profile ONLY if signed in; no-op otherwise.
// Logs permission issues but does not crash the app.
async function saveLearnerProfile() {
  const uid = auth.currentUser?.uid || null;
  if (!uid) {
    console.warn("[profile] Skipping save — no signed-in user");
    return;
  }
  try {
    const key = learnerKey();
    await setDoc(doc(db, "users", uid, "learners", key), userProfile, { merge: true });
    console.debug("[profile] Saved", { path: `users/${uid}/learners/${key}` });
  } catch (e) {
    console.error("[profile] setDoc failed", { code: e?.code, message: e?.message });
    if (e?.code === "permission-denied") {
      setStatus("Can’t save profile (permissions). Check Firestore rules.");
    }
  }
}

function slugTopic(s="") {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function currentTopicFromBoard(board, reply) {
  if (board?.title) return slugTopic(board.title);
  const m = String(reply || "").match(/\b(addition to 10|counting to 20|phonics|letter sounds|shapes|fractions|cvc words?)\b/i);
  return m ? slugTopic(m[0]) : null;
}

// Keep your updateMastery(topic, outcome) exactly as-is; it already
// ---------------- Mastery tracking (backward compatible) ----------------

// Tunables
const MASTER_MIN_ATTEMPTS   = 3;   // need at least this many graded tries
const MASTER_STREAK_OK      = 2;   // 2-in-a-row correct is enough to master
const MASTER_MIN_ACCURACY   = 0.80; // guardrail: overall accuracy gate for mastery
const REVIEW_SOON_HOURS     = 6;   // after a wrong answer, bring it back soon
const REVIEW_EASY_GROWTH    = 1.7; // correct answers grow the interval ~x1.7

/**
 * Update mastery for a topic.
 * Backward compatible:
 * - updateMastery(topic, "correct"|"wrong")
 * Extended (optional):
 * - updateMastery(topic, "correct", {source:"quiz", difficulty:2, seconds:14})
 * - updateMastery(topic, { correct:true, source:"board", difficulty:1 })
 */
function updateMastery(topic, outcomeOrMeta, maybeMeta) {
  if (!topic) return;

  // Normalize inputs
  let outcome = typeof outcomeOrMeta === "string" ? outcomeOrMeta : (
    outcomeOrMeta && typeof outcomeOrMeta === "object" && outcomeOrMeta.correct === true ? "correct" : "wrong"
  );
  const meta = (typeof outcomeOrMeta === "object" && !Array.isArray(outcomeOrMeta))
    ? (outcomeOrMeta || {})
    : (maybeMeta || {});

  const now = Date.now();
  const m = userProfile.mastery || {};
  const entry = m[topic] || {
    // counters
    seen: 0, attempts: 0, correct: 0, wrong: 0,
    // streaks
    correct_streak: 0, wrong_streak: 0,
    // spaced repetition
    interval_days: 0, ease: 2.5, next_review_at: 0,
    // status
    mastered: false, last: 0, first: now,
    // misc
    last_outcome: null, last_source: null, last_difficulty: null, total_seconds: 0
  };

  // bookkeeping
  entry.seen += 1;
  entry.attempts += 1;
  entry.last = now;
  entry.last_source = meta.source || entry.last_source || null;
  entry.last_difficulty = (meta.difficulty != null ? Number(meta.difficulty) : entry.last_difficulty);
  if (meta.seconds) entry.total_seconds += Number(meta.seconds) || 0;

  // outcome updates
  if (outcome === "correct") {
    entry.correct += 1;
    entry.correct_streak = (entry.correct_streak || 0) + 1;
    entry.wrong_streak = 0;

    // grow interval (very simple SR: 0→1→~2→~3→~5… days)
    entry.interval_days = entry.interval_days ? Math.round(entry.interval_days * REVIEW_EASY_GROWTH) + 1 : 1;
    entry.next_review_at = now + entry.interval_days * 86400000;

  } else { // "wrong"
    entry.wrong += 1;
    entry.wrong_streak = (entry.wrong_streak || 0) + 1;
    entry.correct_streak = 0;

    // reset interval and review soon
    entry.interval_days = 0;
    entry.next_review_at = now + REVIEW_SOON_HOURS * 3600000;
    entry.mastered = false; // a miss un-masters the skill (until reconfirmed)
  }

  entry.last_outcome = outcome;

  // rolling accuracy
  entry.accuracy = entry.correct / Math.max(1, entry.attempts);

  // mastery decision:
  // master if: enough attempts AND (2-in-a-row OR good accuracy with some streak)
  if (
    entry.attempts >= MASTER_MIN_ATTEMPTS &&
    (
      entry.correct_streak >= MASTER_STREAK_OK ||
      (entry.accuracy >= MASTER_MIN_ACCURACY && entry.correct_streak >= 1)
    )
  ) {
    entry.mastered = true;
    // if newly mastered, push review further out
    if (entry.interval_days < 3) {
      entry.interval_days = 3;
      entry.next_review_at = now + entry.interval_days * 86400000;
    }
  }

  // persist
  m[topic] = entry;
  userProfile.mastery = m;
  saveLearnerProfile().catch(()=>{});
}

// One-line helper to grade from UI or backend results
function onGraded(topic, isCorrect){
  try { updateMastery(topic, isCorrect ? "correct" : "wrong"); } catch {}
}
window.onGraded = onGraded;

// ---------------- Topic map + gap selection ----------------

// Expandable topic map for a typical 5-year-old. Feel free to grow.
const TOPICS_5Y = {
  math: [
    "count-to-10","count-to-20",
    "addition-to-5","addition-to-10",
    "number-line-0-10","shapes-basic"
  ],
  reading: [
    "phonemic-awareness","letter-sounds-a-z",
    "cvc-words","sight-words-1"
  ],
  writing: [
    "letter-formation-uppercase","letter-formation-lowercase",
    "write-name"
  ],
  logic: [
    "same-different","simple-patterns","sort-by-attribute"
  ]
};

/**
 * Returns a prioritized list of topics that need attention.
 * Order: never-seen first, then low-accuracy / recent wrongs, then not-yet-mastered.
 */
function getSkillGapsForBackend(limit = 20){
  const m = userProfile.mastery || {};
  const all = Object.values(TOPICS_5Y).flat();

  // Score: higher = bigger gap
  function gapScore(s){
    if (!s) return 100; // never seen → top priority
    if (s.mastered) return -1; // drop mastered ones
    let score = 0;
    // recent wrongs matter
    if ((s.wrong_streak || 0) >= 1) score += 20 * Math.min(3, s.wrong_streak);
    // low accuracy matters
    const acc = (s.correct || 0) / Math.max(1, s.attempts || 0);
    if ((s.attempts || 0) >= 2) {
      if (acc < 0.5) score += 30;
      else if (acc < 0.7) score += 18;
      else if (acc < 0.8) score += 10;
    }
    // stale review window (past due) nudges priority
    if (s.next_review_at && s.next_review_at < Date.now()) score += 6;
    // fewer attempts → still learning
    if ((s.attempts || 0) < MASTER_MIN_ATTEMPTS) score += 4;
    return score;
  }

  const ranked = all
    .map(t => ({ topic: t, s: m[t], score: gapScore(m[t]) }))
    .filter(x => x.score >= 0) // drop mastered
    .sort((a,b) => b.score - a.score)
    .slice(0, limit);

  return ranked.map(x => x.topic);
}

// ---------- Helpers ----------
// ==== PATCH[BOARD_EMOJI_OVERLAY_HELPER] START ====
// CHANGE: If the board shows no emoji after render, overlay an emoji grid.
// WHY: Some renderers show counters only; we want apples/stars visible.

function boardHasEmoji(){
  try {
    const root = document.getElementById("studyBoard");
    if (!root) return false;
    const nodes = root.querySelectorAll("#studyBoard *");
    for (const n of nodes) {
      if (/[\p{Extended_Pictographic}]/u.test(n.textContent || "")) return true;
    }
    return false;
  } catch { return false; }
}

function ensureEmojiOverlayIfMissing(reply){
  try {
    const root = document.getElementById("studyBoard");
    if (!root) return;
    if (boardHasEmoji()) return; // already has emoji, nothing to do

    const prior = (typeof window.__BOARD_STATE__ === "object") ? window.__BOARD_STATE__ : null;
    const recon = (typeof reconcileStudyBoardFromCoach === "function")
      ? reconcileStudyBoardFromCoach(reply, prior)
      : null;
    if (!recon) return;

    // Render emoji grid at top of board
    if (typeof ensureAutoIconGrid === "function") {
      let wrap = document.getElementById("boardAutoIcons");
      if (!wrap) {
        wrap = document.createElement("div");
        wrap.id = "boardAutoIcons";
        const first = root.firstChild;
        if (first) root.insertBefore(wrap, first);
        else root.appendChild(wrap);
      } else {
        wrap.innerHTML = "";
      }
      ensureAutoIconGrid({ title: recon.title, icon: recon.icon, count: recon.count });
    }
  } catch (e) {
    console.warn("[board overlay] failed:", e);
  }
}
// ==== PATCH[BOARD_EMOJI_OVERLAY_HELPER] END ====

// ==== PATCH[BOARD_ICON_FALLBACK_RENDERER] START ====
// CHANGE: DOM fallback now renders N icons PLUS 3 quick-answer chips (N-1, N, N+1).
// WHY: Make the board immediately instructive and tappable without JSON.

function ensureAutoIconGrid({ title, icon, count }) {
  try {
    const root = document.getElementById("studyBoard");
    if (!root) return false;

    // Container
    let wrap = document.getElementById("boardAutoIcons");
    if (!wrap) {
      wrap = document.createElement("div");
      wrap.id = "boardAutoIcons";
      wrap.style.margin = "8px 12px 0";
      root.appendChild(wrap);
    } else {
      wrap.innerHTML = "";
    }

    // Title (small)
    if (title) {
      const h = document.createElement("div");
      h.textContent = title;
      h.style.fontSize = "14px";
      h.style.opacity = "0.85";
      h.style.marginBottom = "6px";
      wrap.appendChild(h);
    }

    // Icon grid
    const grid = document.createElement("div");
    grid.style.display = "grid";
    grid.style.gridTemplateColumns = "repeat(auto-fit, minmax(32px, 40px))";
    grid.style.gap = "8px 10px";
    for (let i = 0; i < Math.max(0, count|0); i++) {
      const s = document.createElement("div");
      s.setAttribute("data-auto-icon", "1");
      s.style.fontSize = "28px";
      s.style.lineHeight = "1.2";
      s.style.userSelect = "none";
      s.textContent = icon || "🍎";
      grid.appendChild(s);
    }
    wrap.appendChild(grid);

    // Prompt + quick-answer row (only when count is small & no existing board items)
    const n = Math.max(0, count|0);
    if (n >= 1 && n <= 12) {
      const prompt = document.createElement("div");
      prompt.textContent = "How many in total? Tap the answer.";
      prompt.style.margin = "10px 0 6px";
      prompt.style.fontSize = "13px";
      prompt.style.opacity = "0.9";
      wrap.appendChild(prompt);

      const row = document.createElement("div");
      row.style.display = "flex";
      row.style.flexWrap = "wrap";
      row.style.gap = "8px";

      // Candidate options: n-1, n, n+1 (clamp to >=0, unique)
      const candidates = Array.from(new Set([Math.max(0, n-1), n, n+1]));
      for (const c of candidates) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = String(c);
        btn.setAttribute("data-board-item", String(c));
        btn.setAttribute("aria-label", `Answer ${c}`);
        btn.style.padding = "6px 10px";
        btn.style.borderRadius = "999px";
        btn.style.border = "none";
        btn.style.cursor = "pointer";
        btn.style.fontSize = "14px";
        btn.style.background = "var(--chip-bg, #1e3a8a)";
        btn.style.color = "white";

        btn.addEventListener("click", () => {
          // Build a minimal JSON so server can grade (client-side marks correct option)
          const items = candidates.map(v => ({ id: String(v), label: String(v), correct: v === n }));
          window.__LAST_BOARD_JSON__ = {
            kind: "quiz",
            title: title || "Count the apples",
            icon: icon || "🍎",
            count: n,
            items,
            prompt: "Tap the correct total."
          };
          try { handleBoardSelect?.(String(c)); } catch {}
          try { handleBoardAction?.("submit"); } catch {}
          try { if (listening && voiceEnabled) ensureSRStart(20); } catch {}
        });

        row.appendChild(btn);
      }
      wrap.appendChild(row);
    }

    // Keep SR alive on board touches
    ["pointerdown","pointerup","click","focusin","input","touchend"].forEach(evt=>{
      wrap.addEventListener(evt, () => { try { if (listening && voiceEnabled) ensureSRStart(20); } catch {} }, { passive:true });
    });

    return true;
  } catch (e) {
    console.warn("[board fallback] render failed:", e);
    return false;
  }
}
// ==== PATCH[BOARD_ICON_FALLBACK_RENDERER] END ====

// WHY: Ensure board reflects final total across narration (fixes single-operand bug).

(function(){
  if (!window.__BOARD_STATE__) window.__BOARD_STATE__ = { icon: "🍎", noun: "apples", count: 0, title: "" };

  function pickEmojiFromText(txt){
    const m = String(txt||"").match(/[\p{Extended_Pictographic}]/u);
    return m ? m[0] : null;
  }
  function pickNounFromText(txt){
    const t = String(txt||"").toLowerCase();
    if (/\b(apples?)\b/.test(t)) return "apples";
    if (/\b(stars?)\b/.test(t))  return "stars";
    if (/\b(blocks?)\b/.test(t)) return "blocks";
    if (/\b(hearts?)\b/.test(t)) return "hearts";
    return null;
  }
  function extractBaseCount(txt){
    const m = String(txt||"").toLowerCase().match(/\b(\d+)\s+(apples?|stars?|blocks?|hearts?)\b/);
    return m ? { base: parseInt(m[1],10), noun: m[2].replace(/s\b/,"s") } : null;
  }
  function sumAll(re, txt){
    let s = 0, m;
    const t = String(txt||"").toLowerCase();
    while ((m = re.exec(t))) s += parseInt(m[1],10) || 0;
    return s;
  }
  function parseOps(txt){
    const t = String(txt||"").toLowerCase();
    const add = sumAll(/\b(?:add|plus|\+|more|increase(?:\s+by)?)\s*(\d+)\b/g, t) +
                sumAll(/\b(\d+)\s*(?:more)\b/g, t);
    const sub = sumAll(/\b(?:minus|remove|take\s*away|less|decrease(?:\s+by)?)\s*(\d+)\b/g, t);
    const totalMatch = t.match(/\b(?:total|altogether|in\s+total)\s*(?:is|=)?\s*(\d+)\b/) ||
                       t.match(/\b(\d+)\s+(?:in\s+total|total|altogether)\b/);
    const total = totalMatch ? parseInt(totalMatch[1],10) : null;
    return { add, sub, total };
  }
  function readCurrentIconCountFromDOM(){
    const root = document.getElementById("studyBoard");
    if (!root) return null;
    const auto = root.querySelectorAll("#boardAutoIcons [data-auto-icon='1']");
    if (auto && auto.length) return auto.length;
    const maybe = root.querySelectorAll("#studyBoard span, #studyBoard div");
    let emojis = 0;
    maybe.forEach(n => { if (/[\p{Extended_Pictographic}]/u.test(n.textContent||"")) emojis++; });
    return emojis || null;
  }

  window.reconcileStudyBoardFromCoach = function(reply, priorBoard){
    try {
      const state = window.__BOARD_STATE__;
      const txt   = String(reply||"");
      const emoji = pickEmojiFromText(txt) || pickEmojiFromText(state.title) || state.icon || "🍎";
      const noun  = pickNounFromText(txt) || state.noun || "apples";

      const baseFromText = extractBaseCount(txt);
      let count = (typeof priorBoard?.count === "number") ? priorBoard.count
               : (readCurrentIconCountFromDOM() ?? null);
      if (count == null) count = (baseFromText?.base != null) ? baseFromText.base
                          : (typeof state.count === "number" ? state.count : 0);

      const { add, sub, total } = parseOps(txt);
      if (total !== null) count = total;
      else count = Math.max(0, (count|0) + (add|0) - (sub|0));

      state.icon  = emoji;
      state.noun  = noun;
      state.count = count;
      state.title = txt.slice(0, 72);

      return { kind: "icons", title: noun ? (`Adding ${noun[0].toUpperCase()}${noun.slice(1)}`) : "Adding", icon: emoji, count };
    } catch (e) {
      console.warn("[board reconcile] failed:", e);
      return null;
    }
  };
})();
// ==== PATCH[BOARD_RECONCILE_FROM_REPLY] END ====
// ==== PATCH[BOARD_INTERACT_WIRING] START ====
// CHANGE: Enable click/select/submit on Study Board and keep SR alive.
// WHY: Make board interactive without breaking voice UX.

function wireBoardInteractions(){
  const root = document.getElementById("studyBoard");
  if (!root || root.dataset.interactWired === "1") return;
  root.dataset.interactWired = "1";

  const resume = () => { try { if (listening && voiceEnabled) ensureSRStart(20); } catch {} };

  root.addEventListener("click", (e)=>{
    const act  = e.target.closest?.("[data-board-action]");
    const item = e.target.closest?.("[data-board-item]");
    if (item) { handleBoardSelect?.(item.dataset.boardItem); resume(); }
    if (act)  { handleBoardAction?.(act.dataset.boardAction); resume(); }
  }, { passive:true });

  ["pointerdown","pointerup","touchend","input","focusin"].forEach(ev=>{
    root.addEventListener(ev, resume, { passive:true });
  });
}

document.addEventListener("DOMContentLoaded", wireBoardInteractions);
try { new MutationObserver(wireBoardInteractions).observe(document.body, { childList:true, subtree:true }); } catch {}
// ==== PATCH[BOARD_INTERACT_WIRING] END ====
// ==== PATCH[BOARD_INTERACT_HANDLERS] START ====
// CHANGE: Translate board interactions into board_event → /chat and update board.
// WHY: Make the Study Board truly interactive and round-trip with server.

function currentBoardSnapshot(){
  const snap = window.__BOARD_STATE__ ? { ...window.__BOARD_STATE__ } : {};
  try { if (window.__LAST_BOARD_JSON__) Object.assign(snap, window.__LAST_BOARD_JSON__); } catch {}
  return snap;
}

async function sendBoardEvent(evt){
  try {
    const payload = { board_event: { ...evt } };
    if (evt.includeState) payload.board_event.board_state = currentBoardSnapshot();

    // callChat should already exist and return { reply, board, ... }
    const data = await callChat(payload);

    // Merge memory/progress (assessment/memory/mastery)
    try { await mergeMemoryAndProgressFromResponse?.(data); } catch {}

    // Prefer server board JSON (JSON wins)
    if (data?.board) {
      try {
        renderBoardFromJSON?.(data.board);
        window.__LAST_BOARD_JSON__ = data.board;
      } catch (e) {
        console.warn("[board_event] render JSON failed; falling back:", e);
      }
    } else if (data?.reply) {
      // Try reconcile → fallback icon grid
      const recon = window.reconcileStudyBoardFromCoach?.(data.reply, window.__BOARD_STATE__);
      if (recon) {
        try {
          renderBoardFromJSON?.(recon);
          window.__LAST_BOARD_JSON__ = recon;
        } catch {
          ensureAutoIconGrid?.({ title: recon.title, icon: recon.icon, count: recon.count });
        }
      }
    }

    // Keep emoji overlay consistent
    try { ensureEmojiOverlayIfMissing?.(data?.reply || ""); } catch {}
    // (TTS of server 'reply' should happen via your existing chat pipeline, if desired)
  } catch (e) {
    console.warn("[board_event] send failed:", e);
  }
}

function handleBoardSelect(id){
  try {
    // Optimistic selection in local JSON (single-select UX)
    const json = window.__LAST_BOARD_JSON__;
    if (json?.items) json.items = json.items.map(x => ({ ...x, selected: (x.id === id) }));
    window.__LAST_BOARD_JSON__ = json;
  } catch {}
  return sendBoardEvent({ type:"select", target_id:id, includeState:true });
}

function handleBoardAction(action){
  return sendBoardEvent({ type: action, includeState:true });
}
// ==== PATCH[BOARD_INTERACT_HANDLERS] END ====
function updateModelLabel(data) {
  if (!modelEl || !data) return;
  const model =
    data.model_used ||
    data.model ||
    data.modelName ||           // future-proofing if you add this later
    modelEl.textContent.replace(/^Model:\s*/i, "") || "gpt-4o"; // keep last known or default
  modelEl.textContent = `Model: ${model}`;
}

function applyExpect(expect){
  if (!expect) return;
  try { setAwaitingResponse(true); } catch {}
  try { if (isChild() && studyMode) childFlow.awaiting = true; } catch {}
  // You can extend this later (e.g., highlight input widgets by type)
}
// ==== PATCH[EXPECT_APPLY_NORMALIZE] START ====
// Ensure applyExpect exists and normalizes the shape we use in SR → board answers.
if (typeof window.applyExpect !== "function") {
  window.applyExpect = function(ex) {
    try {
      if (!ex || typeof ex !== "object") { window.__EXPECT__ = null; return; }
      const out = { type: ex.type || null, topic: ex.topic || null };
      if (out.type === "choice" && Array.isArray(ex.choices)) {
        out.choices = ex.choices.map(c =>
          typeof c === "string" ? c : (c?.label ?? c?.text ?? c?.id ?? String(c))
        );
      } else if (out.type === "number") {
        out.choices = null;
      }
      window.__EXPECT__ = out;
    } catch {
      window.__EXPECT__ = null;
    }
  };
}
// ==== PATCH[EXPECT_APPLY_NORMALIZE] END ====
function isVisible(el) {
  if (!el) return false;
  const s = window.getComputedStyle(el);
  return s.display !== "none" && s.visibility !== "hidden" && s.opacity !== "0";
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// ==== REPLACED: APPEND_BUBBLE picks a visible container ====
function appendBubble(sender, text) {
  let container = document.getElementById("messages");
  if (!container || container.offsetParent === null) container = logEl;
  const div = document.createElement("div");
  div.className = `bubble ${sender === "you" ? "you" : "coach"}`;
  div.innerHTML = `<b>${sender === "you" ? "You" : "Sunny"}:</b> ${escapeHtml(text)}`;
  container.appendChild(div);
  container.scrollTop = container.scrollHeight;
}

/* ===========================================
   B10. Mode toggles (Study/Interpreter/Tutor)
        + Voice toggle and board visibility
   =========================================== */

function updateBoardVisibility(){
  const onMobile = MOBILE_MQ.matches;
  if (onMobile) {
    showBoard(!!studyMode);
  } else {
    showBoard(true);
  }
}
MOBILE_MQ.addEventListener?.("change", updateBoardVisibility);

function toggleBtn(btn, onLabel, offLabel, flag) {
  if (!btn) return flag;
  flag = !flag;
  btn.textContent = flag ? onLabel : offLabel;
  btn.setAttribute("aria-pressed", flag ? "true" : "false");
  return flag;
}

studyBtn?.addEventListener("click", () => {
  const prev = studyMode;                           // ← get old value
  studyMode = toggleBtn(studyBtn, "Study: ON", "Study", studyMode);
  updateBoardVisibility();
  if (isChild()) showBoard(studyMode);
  const wasOn = studyMode;
// ...toggle...
if (!prev && studyMode && lastCoach) {
  renderBoardFromText(lastCoach);
}
});

interpreterBtn?.addEventListener("click", () => {
  interpreterMode = toggleBtn(interpreterBtn, "Interpreter: ON", "Interpreter", interpreterMode);
});

tutorBtn?.addEventListener("click", () => {
  tutorMode = toggleBtn(tutorBtn, "Tutor: ON", "Tutor", tutorMode);
});

voiceBtn?.addEventListener("click", () => {
  userToggledVoice = true;
  setVoiceEnabled(!voiceEnabled);
});
// ==== PATCH[MODE_TOGGLE_HANDLERS] END ====


function setStatus(s) { if (statusEl) statusEl.textContent = s; }
function sleep(ms){ return new Promise(r=>setTimeout(r, ms)); }

/* =================================================================
   B11. Study Board helpers & renderers (ten-frame, scenes, spelling)
   ================================================================= */

let inkEnabled = false;
let inkCanvas = null;
let inkCtx = null;
let isInking = false;
let lastInk = { x: 0, y: 0 };
// Submit an answer coming from the Study Board UI.
// Shows feedback, updates mastery, triggers normal chat turn flow, and restarts SR.
async function submitBoardAnswer(answerText, meta = {}) {
  try {
    window.lastUserAction = Date.now();
    // allow board to update on the coach reply
    window.boardPinned = false;

    // Echo a tiny "You" bubble (optional)
    appendBubble("you", String(answerText));

    const data = await callChat({
      user_text: String(answerText),
      include_seed: false,
      source: "board_answer",
      // let the backend know what we answered to (optional, but useful)
      question_meta: meta || {}
    });

    const reply = (data.reply ?? data.text ?? "").trim();
    if (reply) {
      appendBubble("coach", reply);
      history.push({ sender: "coach", text: reply });
      lastCoach = reply;

      // Prefer JSON board; else heuristic text board
      let didJSON = !!(data.board && renderBoardFromJSON(data.board));
      if (!didJSON && shouldUpdateBoard(answerText, reply)) {
        renderBoardFromText(reply);
        didJSON = true;
      }
      if (didJSON && typeof markBoardUpdate === "function") markBoardUpdate();

      if (voiceEnabled) {
        await speakInChunks(reply);
        startSilenceTimer();
      }
    }
  } catch (e) {
    console.warn("[submitBoardAnswer] failed:", e);
    setStatus("Answer failed — try again?");
  } finally {
    // Make sure SR is alive even if no speech happened
    if (voiceEnabled) ensureSRStart(0);
  }
}
// Always use this version, even if another copy exists earlier
window.clearBoardOnly = function clearBoardOnly() {
  if (!window.boardContent) return;
  try {
    boardContent.innerHTML = "";
    // also clear any board title you store on the wrapper
    const wrap = document.getElementById("studyBoard");
    wrap?.setAttribute("data-title", "");
    // if you show the preview image, hide it
    window.boardPreviewWrap && (boardPreviewWrap.style.display = "none");
    window.boardPreview?.removeAttribute?.("src");
    // clear the "pinned" state so next coach message may draw again
    window.boardPinned = false;
    window.markBoardUpdate && markBoardUpdate();
  } catch (e) {
    console.warn("clearBoardOnly failed:", e);
  }
};

// (Re)wire the three board buttons defensively
(function wireBoardButtonsOnce(){
  if (window.__WIRED_BOARD_BTNS__) return;
  window.__WIRED_BOARD_BTNS__ = true;

  const $ = (id) => document.getElementById(id);
  $("btnBoardClear")?.addEventListener("click", window.clearBoardOnly);
  $("btnInkClear")?.addEventListener("click", window.clearInk || (()=>{}));
  $("btnDrawToggle")?.addEventListener("click", window.toggleDraw || (function(){
    // tiny fallback if you don't already have a toggle
    window.drawEnabled = !window.drawEnabled;
    const b = $("btnDrawToggle");
    if (b) b.textContent = window.drawEnabled ? "Draw: ON" : "Draw";
    window.positionInkOverBoard && positionInkOverBoard();
  }));
})();

let boardArchive = null;

function ensureBoardArchive() {
  if (!window.ENABLE_INLINE_ARCHIVE) return;        // <— no UI container
  if (!studyBoard) return;
  if (boardArchive && boardArchive.parentNode) return;
  boardArchive = document.getElementById("boardArchive");
  if (!boardArchive) {
    boardArchive = document.createElement("div");
    boardArchive.id = "boardArchive";
    boardArchive.style.cssText = "display:flex;flex-direction:column;gap:8px;margin:0 0 12px 0;";
    if (boardContent && boardContent.parentNode === studyBoard) {
      studyBoard.insertBefore(boardArchive, boardContent);
    } else {
      studyBoard.insertBefore(boardArchive, studyBoard.firstChild || null);
    }
  }
}

function archiveCurrentBoard(label = "Previous Board") {
  // Keep the logging you already do elsewhere; just skip inline UI.
  if (!window.ENABLE_INLINE_ARCHIVE) return;
  ensureBoardArchive();
  if (!boardArchive || !boardContent) return;
  const html = (boardContent.innerHTML || "").trim();
  if (!html) return;

  const when = new Date().toLocaleTimeString();
  const details = document.createElement("details");
  details.className = "arch";
  details.open = false;
  details.style.cssText = "background:#0b1231;border:1px solid #283056;border-radius:10px;padding:8px";

  const summary = document.createElement("summary");
  summary.textContent = `${label} — ${when}`;
  summary.style.cssText = "cursor:pointer;font-weight:600;outline:none";
  details.appendChild(summary);

  const body = document.createElement("div");
  body.className = "arch-body";
  body.style.cssText = "margin-top:8px";
  body.innerHTML = html;
  details.appendChild(body);

  boardArchive.prepend(details);
  while (boardArchive.children.length > 10) boardArchive.lastElementChild?.remove();
}
// One-time cleanup if you already have old buttons on screen:
try { document.getElementById("boardArchive")?.remove(); } catch {}

// Keep the last 10 board renderings for quick restore (survives refresh)
const RECENTS_MAX = 0;
let __recentBoards = [];

// Restore on load
try {
  const rawRec = localStorage.getItem("sunny.board.recents");
  if (rawRec) __recentBoards = JSON.parse(rawRec) || [];
} catch {}

function pushRecentBoard(title, html) {
  const item = { title: String(title || "Board"), html: String(html || ""), ts: Date.now() };
  __recentBoards.unshift(item);
  if (__recentBoards.length > RECENTS_MAX) __recentBoards.length = RECENTS_MAX;
  try { localStorage.setItem("sunny.board.recents", JSON.stringify(__recentBoards)); } catch {}
  renderRecentsStrip();
}

function ensureRecentsStrip() {
  if (!studyBoard) return null;
  let strip = document.getElementById("boardRecents");
  if (strip) return strip;

  strip = document.createElement("div");
  strip.id = "boardRecents";
  strip.style.cssText = "margin:8px 0 4px;display:flex;gap:8px;overflow-x:auto;";

  // place the strip just ABOVE the board content for visibility
  if (boardContent && boardContent.parentNode) {
    boardContent.parentNode.insertBefore(strip, boardContent);
  } else {
    studyBoard.appendChild(strip);
  }
  return strip;
}

function renderRecentsStrip() {
  const strip = ensureRecentsStrip();
  if (!strip) return;
  strip.innerHTML = "";
  __recentBoards.forEach((sec, idx) => {
    const btn = document.createElement("button");
    btn.className = "btn btn-small";
    const when = new Date(sec.ts).toLocaleTimeString();
    btn.textContent = `${sec.title || "Board"} • ${when}`;
    btn.addEventListener("click", () => {
      snapshotBoardIfAny("Before Restore (Recents)");
      if (boardContent) {
        boardContent.innerHTML = sec.html;
        markBoardUpdate();
      }
    });
    strip.appendChild(btn);
  });
}
// Render strip immediately if we had recents
if (__recentBoards.length) { setTimeout(renderRecentsStrip, 0); }

// Snapshots, Toolbar, and History panel for Study Board
// Hard-disable the old "last 10 boards" feature (no buttons, no saving).
(() => {
  // 1) Forget any old saved items
  try { localStorage.removeItem("sunny.board.recents"); } catch {}

  // 2) Remove strip if it was already injected
  document.addEventListener("DOMContentLoaded", () => {
    try { document.getElementById("boardRecents")?.remove(); } catch {}
  });

  // 3) Shadow any earlier helpers to no-ops
  window.__recentBoards = [];
  window.pushRecentBoard = function(){ /* disabled */ };
  window.ensureRecentsStrip = function(){
    const el = document.getElementById("boardRecents");
    if (el) el.remove();
    return null;
  };
  window.renderRecentsStrip = function(){
    const el = document.getElementById("boardRecents");
    if (el) el.remove();
  };
})();
function snapshotBoardIfAny(label = "") {
  if (!boardContent) return;
  const html = (boardContent.innerHTML || "").trim();
  if (!html) return;
  const wrap = document.createElement("div");
  wrap.innerHTML = html;
  const title = label || (window.__CURRENT_TOPIC__ ? window.__CURRENT_TOPIC__.replace(/-/g, " ") : "Board Snapshot");
  recordLessonSection(title, wrap);
}
function exportAllSectionsPDF() {
  try {
    const w = window.open("", "_blank", "noopener");
    if (!w) { alert("Popup blocked — allow popups to save PDF."); return; }
    const items = Array.isArray(__lessonLog) ? __lessonLog.slice() : [];
    const blocks = items.map(sec => {
      const when = new Date(sec.ts || Date.now()).toLocaleString();
      const h    = String(sec.title || "Lesson");
      const html = String(sec.html || "");
      return `<section style="page-break-inside:avoid;margin:0 0 24px">
        <h2 style="font:600 18px system-ui;margin:0 0 8px">${escapeHtml(h)}</h2>
        <div style="font:14px system-ui;color:#000">${html}</div>
        <div style="font:12px system-ui;color:#666;margin-top:6px">${escapeHtml(when)}</div>
      </section>`;
    }).join("\n");

    const full = `
      <html><head><title>Sunny Lesson (Session)</title>
      <style>
        @media print{@page{margin:14mm}}
        body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:24px;background:#fff;color:#000}
        h1{font-size:20px;margin:0 0 12px}
        h2{font-size:18px}
        svg{max-width:100%}
        .muted{color:#666;font-size:12px}
      </style></head>
      <body>
        <h1>Sunny Lesson – Session Log</h1>
        <div class="muted">${items.length} section(s)</div>
        ${blocks || "<p>(No sections saved yet.)</p>"}
      </body></html>`;
    w.document.open(); w.document.write(full); w.document.close();
    try { w.focus(); } catch {}
    try { w.print(); } catch {}
  } catch (e) {
    console.warn("Export all PDF failed:", e);
  }
}

// Ensure studyBoard is positioned so absolute children place correctly
if (studyBoard && getComputedStyle(studyBoard).position === "static") {
  studyBoard.style.position = "relative";
}

function ensureInkLayer() {
  if (!studyBoard || !boardContent) return null;
  if (inkCanvas && inkCanvas.isConnected) return inkCanvas;

  inkCanvas = document.createElement("canvas");
  inkCanvas.id = "inkCanvas";
  inkCanvas.style.position = "absolute";
  inkCanvas.style.pointerEvents = "none"; // toggled on when enabled
  inkCanvas.style.top = "0";
  inkCanvas.style.left = "0";
  inkCanvas.style.width = "0px";
  inkCanvas.style.height = "0px";
  inkCanvas.style.background = "transparent";
  inkCanvas.style.zIndex = "5"; // above board content, below modals
  studyBoard.appendChild(inkCanvas);
  inkCtx = inkCanvas.getContext("2d");
  positionInkOverBoard();
  return inkCanvas;
}

function devicePixelRatioSafe() {
  return Math.max(1, Math.min(3, window.devicePixelRatio || 1));
}

function positionInkOverBoard() {
  if (!studyBoard || !boardContent) return;
  if (!inkCanvas) return;

  const hostRect = studyBoard.getBoundingClientRect();
  const boardRect = boardContent.getBoundingClientRect();

  const left = boardRect.left - hostRect.left + studyBoard.scrollLeft;
  const top  = boardRect.top  - hostRect.top  + studyBoard.scrollTop;

  const cssW = Math.max(1, boardContent.clientWidth);
  const cssH = Math.max(1, boardContent.clientHeight);

  inkCanvas.style.left = `${left}px`;
  inkCanvas.style.top = `${top}px`;
  inkCanvas.style.width = `${cssW}px`;
  inkCanvas.style.height = `${cssH}px`;

  const dpr = devicePixelRatioSafe();
  inkCanvas.width  = Math.round(cssW * dpr);
  inkCanvas.height = Math.round(cssH * dpr);

  if (inkCtx) {
    inkCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    inkCtx.lineCap = "round";
    inkCtx.lineJoin = "round";
    inkCtx.lineWidth = 3;
    inkCtx.strokeStyle = "#90e0ef";
  }
}
function inkPointFromEvent(e) {
  const rect = inkCanvas.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const y = e.clientY - rect.top;
  return { x, y };
}

function inkPointerDown(e) {
  if (!inkEnabled || !inkCtx) return;
  e.preventDefault();
  isInking = true;
  const p = inkPointFromEvent(e);
  lastInk = p;
  inkCtx.beginPath();
  inkCtx.moveTo(p.x, p.y);
  lastUserAction = Date.now();
}

function inkPointerMove(e) {
  if (!inkEnabled || !isInking || !inkCtx) return;
  e.preventDefault();
  const p = inkPointFromEvent(e);
  inkCtx.lineTo(p.x, p.y);
  inkCtx.stroke();
  lastInk = p;
}

function inkPointerUp(e) {
  if (!inkEnabled || !inkCtx) return;
  e.preventDefault();
  isInking = false;
}

function wireInkEvents() {
  if (!inkCanvas) return;
  // Use pointer events for mouse/pen/touch
  inkCanvas.addEventListener("pointerdown", inkPointerDown);
  inkCanvas.addEventListener("pointermove", inkPointerMove);
  window.addEventListener("pointerup", inkPointerUp);
}

function unwireInkEvents() {
  if (!inkCanvas) return;
  inkCanvas.removeEventListener("pointerdown", inkPointerDown);
  inkCanvas.removeEventListener("pointermove", inkPointerMove);
  window.removeEventListener("pointerup", inkPointerUp);
}

function enableInkDrawing() {
  ensureInkLayer();
  if (!inkCanvas) return;
  inkEnabled = true;
  inkCanvas.style.pointerEvents = "auto";
  wireInkEvents();
  positionInkOverBoard();
}

function disableInkDrawing() {
  inkEnabled = false;
  isInking = false;
  if (inkCanvas) inkCanvas.style.pointerEvents = "none";
  unwireInkEvents();
}

// keep ink layer aligned on resize/zoom/board changes
window.addEventListener("resize", () => { positionInkOverBoard(); });

function ensureBoardToolbar() {
  if (!studyBoard) return;

  let tb = document.getElementById("boardBottomToolbar");
  if (!tb) {
    tb = document.createElement("div");
    tb.id = "boardBottomToolbar";
    // bottom bar look
    tb.style.cssText = `
      display:flex; gap:8px; align-items:center; flex-wrap:wrap;
      margin:12px 0 0; padding-top:10px; border-top:1px solid #283056;
      position:relative;
    `;
    tb.innerHTML = `
      <button class="btn" id="btnBoardSavePdf">Save PDF</button>
      <button class="btn" id="btnBoardSaveAll">Save ALL (PDF)</button>
      <button class="btn" id="btnBoardHistory">History</button>
      <span style="flex:1 1 auto"></span>
      <button class="btn" id="btnDrawToggle">Draw</button>
      <button class="btn" id="btnInkClear">Clear Ink</button>
      <button class="btn" id="btnBoardClear">Clear</button>
    `;
  }

  // Ensure toolbar sits *after* boardContent (bottom of the board)
  if (studyBoard && tb.parentNode !== studyBoard) {
    studyBoard.appendChild(tb);
  } else if (studyBoard && studyBoard.lastElementChild !== tb) {
    studyBoard.appendChild(tb);
  }

  // Wire once
  if (!tb.__wired) {
    tb.__wired = true;

    document.getElementById("btnBoardSavePdf")?.addEventListener("click", exportBoardToPDF);
    document.getElementById("btnBoardSaveAll")?.addEventListener("click", exportAllSectionsPDF);
    document.getElementById("btnBoardHistory")?.addEventListener("click", toggleHistoryPanel);

    // Draw / Clear Ink (uses your existing ink helpers if present)
    // ==== PATCH[INK_BUTTON_WIRING] START ====
// after you create tb.innerHTML and insert the toolbar:
document.getElementById("btnDrawToggle")?.addEventListener("click", () => {
  inkEnabled ? disableInkDrawing() : enableInkDrawing();
  // simple UI affordance
  const b = document.getElementById("btnDrawToggle");
  if (b) b.textContent = inkEnabled ? "Draw: ON" : "Draw";
});

document.getElementById("btnInkClear")?.addEventListener("click", () => {
  clearInk();
});

document.getElementById("btnBoardClear")?.addEventListener("click", () => {
  snapshotBoardIfAny("Before Clear"); // no-op if you disabled history
  clearBoardOnly();
});
// ==== PATCH[INK_BUTTON_WIRING] END ====
  }
}

function toggleHistoryPanel() {
  const existing = document.getElementById("lessonHistoryModal");
  if (existing) { existing.remove(); return; }

  const modal = document.createElement("div");
  modal.id = "lessonHistoryModal";
  modal.style.cssText = `
    position:fixed; inset:0; background:rgba(0,0,0,0.45); z-index:9999;
    display:flex; align-items:center; justify-content:center; padding:20px;
  `;
  const box = document.createElement("div");
  box.style.cssText = "max-width:840px; width:96%; max-height:80vh; overflow:auto; background:#0b1231; border:1px solid #283056; border-radius:12px; padding:14px";

  const hdr = document.createElement("div");
  hdr.style.cssText = "display:flex;align-items:center;justify-content:space-between;margin:0 0 10px";
  hdr.innerHTML = `<div style="font-weight:700">Lesson History</div>
    <div style="display:flex;gap:8px">
      <button class="btn" id="btnHistExportAll">Save ALL (PDF)</button>
      <button class="btn" id="btnHistClose">Close</button>
    </div>`;
  box.appendChild(hdr);

  const list = document.createElement("div");
  list.style.cssText = "display:grid;grid-template-columns:1fr;gap:10px";
  const items = Array.isArray(__lessonLog) ? __lessonLog.slice().reverse() : [];
  if (!items.length) {
    list.innerHTML = `<div style="opacity:.8">No saved sections yet.</div>`;
  } else {
    items.forEach((sec, idx) => {
      const card = document.createElement("div");
      card.style.cssText = "background:#0f1d46;border:1px solid #283056;border-radius:10px;padding:10px";
      const when = new Date(sec.ts || Date.now()).toLocaleString();
      card.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px">
          <div><div style="font-weight:600">${escapeHtml(sec.title || "Lesson")}</div>
          <div style="font-size:12px;opacity:.8">${escapeHtml(when)}</div></div>
          <div style="display:flex;gap:6px">
            <button class="btn btn-small view">View</button>
            <button class="btn btn-small insert">Insert to Board</button>
          </div>
        </div>
      `;
      const preview = document.createElement("div");
      preview.style.cssText = "margin-top:8px;max-height:200px;overflow:auto;background:#0b1231;border:1px solid #283056;border-radius:8px;padding:8px";
      preview.innerHTML = String(sec.html || "");
      card.appendChild(preview);

      card.querySelector(".view")?.addEventListener("click", () => {
        const sub = window.open("", "_blank", "noopener,width=900,height=700");
        if (!sub) return;
        sub.document.open();
        sub.document.write(`<html><head><title>${escapeHtml(sec.title||"Lesson")}</title></head><body>${sec.html||""}</body></html>`);
        sub.document.close();
      });

      card.querySelector(".insert")?.addEventListener("click", () => {
        if (!boardContent) return;
        snapshotBoardIfAny("Before Restore");
        boardContent.innerHTML = String(sec.html || "");
        modal.remove();
      });

      list.appendChild(card);
    });
  }
  box.appendChild(list);
  modal.appendChild(box);
  modal.addEventListener("click", (e) => { if (e.target === modal) modal.remove(); });
  modal.querySelector("#btnHistClose")?.addEventListener("click", () => modal.remove());
  modal.querySelector("#btnHistExportAll")?.addEventListener("click", exportAllSectionsPDF);
  document.body.appendChild(modal);
}

function resetConversationState() {
  history = [];
  lastCoach = "";
  boardPinned = false;
  try { localStorage.removeItem("sunny.lesson.log"); } catch {}
  if (boardContent) boardContent.innerHTML = "";
  if (boardPreviewWrap) { boardPreviewWrap.style.display = "none"; }
  if (boardPreview) { boardPreview.removeAttribute("src"); }
}

// Steps and Quiz renderers ===
function renderSteps(items=[], title="Steps"){
  const wrap = document.createElement("div");
  const h = document.createElement("div");
  h.textContent = title;
  h.style.fontWeight = "600";
  h.style.margin = "0 0 8px";
  wrap.appendChild(h);

  const ol = document.createElement("ol");
  ol.style.margin = "0"; ol.style.paddingLeft = "18px";
  (items||[]).forEach(s => { const li=document.createElement("li"); li.textContent=String(s); ol.appendChild(li); });
  wrap.appendChild(ol);
  return wrap;
}
async function notifyChatOfAnswer(userTxt) {
  try {
    const data = await callChat({ user_text: userTxt, include_seed: false, source: "quiz_answer" });
    const reply = (data.reply ?? data.text ?? "").trim();

    if (reply) {
      appendBubble("coach", reply);
      history.push({ sender: "coach", text: reply });
      lastCoach = reply;

      const didJSON = !!(data.board && renderBoardFromJSON(data.board));
      if (!didJSON) {
        // If the reply implies a new visual, force-board immediately (bypass dwell)
        if (wantsNewBoardFromReply(reply)) {
          renderBoardFromText(reply);
        } else if (shouldUpdateBoard("", reply)) {
          renderBoardFromText(reply);
        }
      }
      markBoardUpdate();

      if (voiceEnabled) await speakInChunks(reply);
    }
  } catch (e) {
    console.warn("[quiz] notifyChatOfAnswer failed:", e);
  } finally {
    // Make sure SR/silence are in a good state after the interaction
    if (voiceEnabled) {
      startSilenceTimer();
      ensureSRStart(0);
    }
  }
}

// ==== PATCH[QUIZ_AWAITING_SAFE_SUBMIT] START ====
function renderQuizCard(quiz){
  // quiz: { question, choices:[...], answerIndex, rationale }
  const card = document.createElement("div");
  card.style.cssText = "background:#0b1231;border:1px solid #283056;border-radius:10px;padding:12px;";

  const q = document.createElement("div");
  q.textContent = String(quiz.question || "Question");
  q.style.fontWeight = "600";
  q.style.marginBottom = "8px";
  card.appendChild(q);

  // Mark "awaiting answer" as soon as the quiz is shown
  try { setAwaitingResponse(true); } catch {}
  try { if (isChild() && studyMode) { childFlow.awaiting = true; } } catch {}

  const list = document.createElement("div");
  (quiz.choices || []).forEach((c, idx) => {
    const b = document.createElement("button");
    b.className = "btn";
    b.style.margin = "4px 6px 4px 0";
    b.textContent = c;

    b.addEventListener("click", async () => {
      // prevent double clicks
      list.querySelectorAll("button").forEach(x => x.disabled = true);

      const correct = (idx === (quiz.answerIndex|0));

      // mastery bookkeeping (unchanged)
      try {
        const topic = window.__CURRENT_TOPIC__ || currentTopicFromBoard({ title: quiz?.question }, null);
        if (isChild() && studyMode) updateMastery(topic, correct ? "correct" : "wrong");
      } catch {}

      // feedback
      const fb = document.createElement("div");
      fb.style.marginTop = "8px";
      fb.textContent = correct ? "✅ Correct! Great job." : "❌ Not quite. Let's review…";
      card.appendChild(fb);
      if (!correct && quiz.rationale) {
        const r = document.createElement("div");
        r.style.marginTop = "6px";
        r.textContent = quiz.rationale;
        card.appendChild(r);
      }

      // short audio cue
      if (voiceEnabled) {
        const say = correct ? "Great job! That's correct." : "Almost. Let me show you how on the board.";
        try { await speakInChunks(say); } catch {}
      }

      // we got an answer — stop awaiting
      try { setAwaitingResponse(false); } catch {}
      try { if (isChild() && studyMode) { childFlow.awaiting = false; } } catch {}

      // submit the answer text back into the tutor flow
      const answerText = String(c);
      try {
        if (isChild() && studyMode && typeof handleChildAnswer === "function") {
          await handleChildAnswer(answerText);
        } else {
          await chatTurn(answerText);
        }
      } catch (e) {
        console.warn("[quiz] submit failed", e);
      }
    }, { once: true });

    list.appendChild(b);
  });

  card.appendChild(list);
  return card;
}
// ==== PATCH[QUIZ_AWAITING_SAFE_SUBMIT] END ====

function renderShapesScene(spec = {}) {
  const svgNS = "http://www.w3.org/2000/svg";
  const W = Number(spec.width ?? 420);
  const H = Number(spec.height ?? 240);

  // Inner margin so strokes don’t hit/cross the edge
  const SAFE = Math.max(8, Number(spec.safePad ?? 12));

  // Helpers — values <=1 are treated as normalized (0..1), otherwise pixels.
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  const normP = (v, axis) => {                 // position (x/y)
    const size = axis === "x" ? W : H;
    const n = Number(v);
    if (!isFinite(n)) return SAFE;
    if (n <= 1) return SAFE + n * (size - 2 * SAFE);
    return clamp(n, SAFE, size - SAFE);
  };

  const normLen = (v, axis) => {               // length (w/h)
    const size = axis === "x" ? W : H;
    const n = Number(v);
    if (!isFinite(n)) return 0;
    if (n <= 1) return Math.max(0, n * (size - 2 * SAFE));
    return clamp(n, 0, size - 2 * SAFE);
  };

  const normRx = (v) => {                      // ellipse rx
    const max = W / 2 - SAFE;
    const n = Number(v);
    if (!isFinite(n)) return Math.max(0, max * 0.4);
    if (n <= 1) return clamp(n * max, 0, max);
    return clamp(n, 0, max);
  };

  const normRy = (v) => {                      // ellipse ry
    const max = H / 2 - SAFE;
    const n = Number(v);
    if (!isFinite(n)) return Math.max(0, max * 0.4);
    if (n <= 1) return clamp(n * max, 0, max);
    return clamp(n, 0, max);
  };

  const normR = (v) => {                       // circle r
    const max = Math.min(W, H) / 2 - SAFE;
    const n = Number(v);
    if (!isFinite(n)) return Math.max(0, max * 0.9);
    if (n <= 1) return clamp(n * max, 0, max);
    return clamp(n, 0, max);
  };

  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
  svg.style.width = "100%";
  svg.style.height = "auto";
  svg.style.background = spec.bg || "#0f1d46";
  svg.style.border = "1px solid #283056";
  svg.style.borderRadius = "8px";

  // optional grid
  if (spec.grid) {
    const step = Number(spec.grid.step ?? 20);
    const color = spec.grid.color || "#18224f";
    for (let x = SAFE; x <= W - SAFE; x += step) {
      const l = document.createElementNS(svgNS, "line");
      l.setAttribute("x1", x); l.setAttribute("x2", x);
      l.setAttribute("y1", SAFE); l.setAttribute("y2", H - SAFE);
      l.setAttribute("stroke", color); l.setAttribute("stroke-width", "1");
      svg.appendChild(l);
    }
    for (let y = SAFE; y <= H - SAFE; y += step) {
      const l = document.createElementNS(svgNS, "line");
      l.setAttribute("x1", SAFE); l.setAttribute("x2", W - SAFE);
      l.setAttribute("y1", y);    l.setAttribute("y2", y);
      l.setAttribute("stroke", color); l.setAttribute("stroke-width", "1");
      svg.appendChild(l);
    }
  }

  const shapes = Array.isArray(spec.shapes) ? spec.shapes : [];
  const strokeDefault = spec.stroke || "var(--border)";
  const fillDefault   = spec.fill   || "none";

  const styleEl = (el, s = {}) => {
    el.setAttribute("stroke", s.stroke || strokeDefault);
    el.setAttribute("stroke-width", s.strokeWidth ?? s["stroke-width"] ?? 3);
    el.setAttribute("fill", s.fill ?? fillDefault);
    if (s.dash) el.setAttribute("stroke-dasharray", s.dash);
    if (s.opacity != null) el.setAttribute("opacity", s.opacity);
    el.setAttribute("vector-effect", "non-scaling-stroke"); // keep stroke crisp
    return el;
  };

  for (const s of shapes) {
    const t = String(s.type || "").toLowerCase();
    let el = null;

    if (t === "circle") {
      el = document.createElementNS(svgNS, "circle");
      el.setAttribute("cx", normP(s.cx ?? s.x ?? 0.5, "x"));
      el.setAttribute("cy", normP(s.cy ?? s.y ?? 0.5, "y"));
      el.setAttribute("r",  normR(s.r  ?? s.radius ?? 0.9)); // allow normalized
      styleEl(el, s);

    } else if (t === "ellipse") {
      el = document.createElementNS(svgNS, "ellipse");
      el.setAttribute("cx", normP(s.cx ?? 0.5, "x"));
      el.setAttribute("cy", normP(s.cy ?? 0.5, "y"));
      el.setAttribute("rx", normRx(s.rx ?? 0.4));
      el.setAttribute("ry", normRy(s.ry ?? 0.25));
      styleEl(el, s);

    } else if (t === "rect" || t === "rectangle" || t === "square") {
      el = document.createElementNS(svgNS, "rect");
      const w = t === "square" ? normLen(s.side ?? s.w ?? s.width ?? 0.4, "x")
                                : normLen(s.w ?? s.width ?? 0.4, "x");
      const h = t === "square" ? w : normLen(s.h ?? s.height ?? 0.25, "y");
      let x = normP(s.x ?? 0.5, "x");
      let y = normP(s.y ?? 0.5, "y");
      if ((s.anchor ?? "center") === "center") { x -= w / 2; y -= h / 2; }
      x = clamp(x, SAFE, W - SAFE - w);
      y = clamp(y, SAFE, H - SAFE - h);
      el.setAttribute("x", x); el.setAttribute("y", y);
      el.setAttribute("width", w); el.setAttribute("height", h);
      if (s.rx) el.setAttribute("rx", s.rx);
      styleEl(el, s);

    } else if (t === "line") {
      el = document.createElementNS(svgNS, "line");
      el.setAttribute("x1", normP(s.x1, "x")); el.setAttribute("y1", normP(s.y1, "y"));
      el.setAttribute("x2", normP(s.x2, "x")); el.setAttribute("y2", normP(s.y2, "y"));
      styleEl(el, s);

    } else if (t === "arc") {
      const cx = normP(s.cx ?? 0.5, "x"), cy = normP(s.cy ?? 0.5, "y");
      const r  = normR(s.r ?? 0.4);
      const a0 = (Number(s.startAngle) || 0)   * Math.PI/180;
      const a1 = (Number(s.endAngle)   || 180) * Math.PI/180;
      const large = Math.abs(a1 - a0) > Math.PI ? 1 : 0;
      const sweep = a1 > a0 ? 1 : 0;
      const x0 = cx + r * Math.cos(a0), y0 = cy + r * Math.sin(a0);
      const x1 = cx + r * Math.cos(a1), y1 = cy + r * Math.sin(a1);
      el = document.createElementNS(svgNS, "path");
      el.setAttribute("d", `M ${x0} ${y0} A ${r} ${r} 0 ${large} ${sweep} ${x1} ${y1}`);
      styleEl(el, s);
      el.setAttribute("fill", "none");

    } else if (t === "polygon" || t === "polyline") {
      el = document.createElementNS(svgNS, t);
      const pts = (s.points || []).map(([px, py]) => {
        // If looks normalized, map with padding.
        const nx = (typeof px === "number" && px <= 1) ? normP(px, "x") : clamp(px, SAFE, W - SAFE);
        const ny = (typeof py === "number" && py <= 1) ? normP(py, "y") : clamp(py, SAFE, H - SAFE);
        return `${nx},${ny}`;
      }).join(" ");
      el.setAttribute("points", pts);
      styleEl(el, s);
      if (t === "polyline" && !s.fill) el.setAttribute("fill", "none");
    } else if (t === "path") {
      // Path is passed through; recommend authoring with margin in mind
      el = document.createElementNS(svgNS, "path");
      el.setAttribute("d", s.d || "");
      styleEl(el, s);

    } else if (t === "text" || t === "label") {
      el = document.createElementNS(svgNS, "text");
      el.setAttribute("x", normP(s.x ?? 0.5, "x"));
      el.setAttribute("y", normP(s.y ?? 0.1, "y"));
      el.setAttribute("text-anchor", s.anchorX || "middle");
      el.setAttribute("dominant-baseline", s.anchorY || "middle");
      el.setAttribute("fill", s.fill || "var(--text)");
      el.setAttribute("font-size", s.fontSize || 16);
      el.textContent = String(s.text ?? s.label ?? "");
    }

    if (el) svg.appendChild(el);
  }
  return svg;
}

function isGatekeepingPrompt(text){
  const t = (text || "").toLowerCase();
  return /\b(say (yes|ok)|tell me (yes|ok)|are you ready|should we start|do you want to (continue|learn)|give me (a )?thumbs? up|tap ok)\b/.test(t);
}

let gateAutoTries = 0;
let __nudgeSeq = 0;

async function autoContinueGate(){
  if (typeof isAwaitingResponse === "function" && isAwaitingResponse()) return;
  if (!canAutoAdvanceBoard()) return;
  if (!isChild() || !studyMode) return;
  if (gateAutoTries >= 2) return;
  gateAutoTries++;

  const myNudge = ++__nudgeSeq;

  try{
    const data = await callChat({
      user_text: "yes, please continue.",
      include_seed: false,
      source: "auto_yes_child"
    });
    if (myNudge !== __nudgeSeq) return;

    const reply = (data.reply ?? data.text ?? "").trim();
    if (!reply) return;

    // Bubble first
    appendBubble("coach", reply);
    history.push({ sender: "coach", text: reply });
    lastCoach = reply;

    // Board after bubble
    const didJSON = !!(data.board && renderBoardFromJSON(data.board));
    if (!didJSON) renderBoardFromText(reply);
    markBoardUpdate();

    if (voiceEnabled) {
      await speakInChunks(reply);
      startSilenceTimer();
    }
  } catch(e){
    console.warn("auto-continue failed", e);
  }
}

function renderNumberLineSVG(spec){
  if (!spec) return null;
  const { min=0, max=10, tick=1, path=[] } = spec;
  const svgNS = "http://www.w3.org/2000/svg";
  const W = 420, H = 120, L = 30, R = W-20, Y = 70;
  const scale = (v) => L + ( (v - min) / (max - min) ) * (R - L);

  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.style.width = "100%";
  svg.style.height = "auto";
  svg.style.background = "#0f1d46";
  svg.style.border = "1px solid #283056";
  svg.style.borderRadius = "8px";

  // axis
  const axis = document.createElementNS(svgNS, "line");
  axis.setAttribute("x1", L); axis.setAttribute("x2", R);
  axis.setAttribute("y1", Y); axis.setAttribute("y2", Y);
  axis.setAttribute("stroke", "var(--border)"); axis.setAttribute("stroke-width", "2");
  svg.appendChild(axis);

  // ticks + labels
  for (let v = min; v <= max; v += tick){
    const x = scale(v);
    const t = document.createElementNS(svgNS, "line");
    t.setAttribute("x1", x); t.setAttribute("x2", x);
    t.setAttribute("y1", Y-8); t.setAttribute("y2", Y+8);
    t.setAttribute("stroke", "var(--border)");
    svg.appendChild(t);

    const lab = document.createElementNS(svgNS, "text");
    lab.setAttribute("x", x); lab.setAttribute("y", Y+24);
    lab.setAttribute("text-anchor", "middle");
    lab.setAttribute("fill", "var(--text)");
    lab.setAttribute("font-size", "12");
    lab.textContent = String(v);
    svg.appendChild(lab);
  }

  // hops (simple arrows)
  (path || []).forEach((seg, i) => {
    const x1 = scale(seg.from), x2 = scale(seg.to);
    const line = document.createElementNS(svgNS, "line");
    line.setAttribute("x1", x1); line.setAttribute("x2", x2);
    line.setAttribute("y1", Y-26); line.setAttribute("y2", Y-26);
    line.setAttribute("stroke", "#90e0ef"); line.setAttribute("stroke-width", "3");
    svg.appendChild(line);

    // arrow head
    const ah = document.createElementNS(svgNS, "polygon");
    const dir = x2 >= x1 ? 1 : -1;
    const ax = x2, ay = Y-26;
    ah.setAttribute("points", `${ax},${ay} ${ax-6*dir},${ay-4} ${ax-6*dir},${ay+4}`);
    ah.setAttribute("fill", "#90e0ef");
    svg.appendChild(ah);

    if (seg.label){
      const lab = document.createElementNS(svgNS, "text");
      lab.setAttribute("x", (x1+x2)/2); lab.setAttribute("y", Y-36);
      lab.setAttribute("text-anchor", "middle");
      lab.setAttribute("fill", "#90e0ef"); lab.setAttribute("font-size", "12");
      lab.textContent = seg.label;
      svg.appendChild(lab);
    }
  });

  return svg;
}
// ==== PATCH[EXPECT_ANSWER_BRIDGE_DECIMALS] START ====
// REPLACE maybeAnswerFromText with this version (supports arbitrary integers & decimals, EN+VI).
function maybeAnswerFromText(userText) {
  try {
    const ex = (window.__EXPECT__ || null);
    if (!ex) return false;

    const raw = (userText || "").trim();
    if (!raw) return false;

    // Normalize prefixes and trailing punctuation
    let cleaned = raw.toLowerCase().trim()
      .replace(/^(the\s+answer\s+is|answer\s*[:\-]?|the\s*answer|đáp\s*án\s*là|dap\s*an\s*la|chọn|chon|option|lựa\s*chọn|lua\s*chon)\s*/i, "")
      .replace(/[，。､、,.;!?\s]+$/,"")
      .replace(/\u2212/g, "-") // Unicode minus → '-'
      .trim();

    // Strip diacritics (keep original too for exact matches)
    const stripDia = s => { try { return s.normalize("NFD").replace(/\p{Diacritic}/gu, ""); } catch { return s; } };
    const cleanedNoDia = stripDia(cleaned);

// ==== PATCH[EXPECT_ANSWER_EVENT_SHAPE] START ====
// Ensure we emit a proper board_event with type:"answer" and include the board_state.
function sendAns(payload){
  try {
    const state = (typeof window.__BOARD_STATE__ === "object") ? window.__BOARD_STATE__ : null;
    const evt = { type: "answer", ...payload, board_state: state };
    if (typeof window.sendBoardEvent === "function") { window.sendBoardEvent(evt); return; }
    if (typeof window.notifyChatOfAnswer === "function") { window.notifyChatOfAnswer(evt); return; }
  } catch {}
}
// ==== PATCH[EXPECT_ANSWER_EVENT_SHAPE] END ====
    // --- Numeric string parser with locale-aware separators (., ,) ---
    function parseNumericToken(str) {
      if (!str) return null;
      // keep spaces/underscores inside numbers but normalize them away
      let s = str.replace(/[\s_]+/g, "");
      const hasDot = s.includes(".");
      const hasComma = s.includes(",");

      if (hasDot && hasComma) {
        // Assume '.' is decimal, ',' is thousands → drop commas
        s = s.replace(/,/g, "");
      } else if (hasComma && !hasDot) {
        // If only ',' present, treat single ',' with 1–2 digits after it as decimal separator; else thousands
        const last = s.lastIndexOf(",");
        const digitsAfter = last >= 0 ? s.length - last - 1 : 0;
        if (last >= 0 && digitsAfter > 0 && digitsAfter <= 2) {
          s = s.replace(",", ".");                // decimal comma (e.g., 12,5)
        } else {
          s = s.replace(/,/g, "");                // thousands commas
        }
      }
      // Now s should be parseable as JS float
      const n = Number.parseFloat(s);
      return Number.isFinite(n) ? n : null;
    }

    // --- English number words → float (supports "minus", "point"/"dot") ---
    function parseEnglishNumberWords(s) {
      if (!s) return null;
      s = s.replace(/-/g, " ").replace(/\band\b/g, " ").trim();
      // Split around decimal marker
      const decIdx = s.search(/\b(point|dot)\b/);
      let intPart = s, fracPart = "";
      if (decIdx >= 0) {
        intPart = s.slice(0, decIdx).trim();
        fracPart = s.slice(decIdx).replace(/\b(point|dot)\b/, "").trim();
      }

      const SMALL = {
        "zero":0,"one":1,"two":2,"three":3,"four":4,"five":5,"six":6,"seven":7,"eight":8,"nine":9,
        "ten":10,"eleven":11,"twelve":12,"thirteen":13,"fourteen":14,"fifteen":15,"sixteen":16,"seventeen":17,"eighteen":18,"nineteen":19
      };
      const TENS = { "twenty":20,"thirty":30,"forty":40,"fifty":50,"sixty":60,"seventy":70,"eighty":80,"ninety":90 };
      const SCALES = { "hundred":100,"thousand":1e3,"million":1e6,"billion":1e9,"trillion":1e12 };

      let total = 0, group = 0, seen = false, sign = 1;
      for (const tok of intPart.split(/\s+/)) {
        if (!tok) continue;
        if (tok === "negative" || tok === "minus") { sign = -1; seen = true; continue; }
        if (SMALL.hasOwnProperty(tok)) { group += SMALL[tok]; seen = true; continue; }
        if (TENS.hasOwnProperty(tok))  { group += TENS[tok];  seen = true; continue; }
        if (tok === "hundred") { group = (group || 1) * 100; seen = true; continue; }
        if (SCALES.hasOwnProperty(tok)) { total += (group || 1) * SCALES[tok]; group = 0; seen = true; continue; }
        // ignore other words
      }
      if (!seen && !fracPart) return null;
      let value = sign * (total + group);

      if (fracPart) {
        // Fraction can be read digit-by-digit: "point five two" -> .52
        const DIG = { "zero":0,"oh":0,"o":0,"one":1,"two":2,"three":3,"four":4,"five":5,"six":6,"seven":7,"eight":8,"nine":9 };
        let fracDigits = "";
        for (const tok of fracPart.split(/\s+/)) {
          if (!tok) continue;
          if (/^\d+$/.test(tok)) { fracDigits += tok; continue; }
          if (DIG.hasOwnProperty(tok)) { fracDigits += String(DIG[tok]); continue; }
          // Stop at unknown tokens
          break;
        }
        if (fracDigits) {
          value += (sign * parseInt(fracDigits, 10)) / Math.pow(10, fracDigits.length);
        }
      }
      return Number.isFinite(value) ? value : null;
    }

    // --- Vietnamese number words → float (supports "âm/trừ", "phẩy/chấm") ---
    function parseVietnameseNumberWords(s) {
      if (!s) return null;
      const t = stripDia(s).replace(/-/g, " ").trim(); // normalize
      // Split around decimal marker
      const decIdx = t.search(/\b(phay|phay.|cham|cham.)\b/);
      let intPart = t, fracPart = "";
      if (decIdx >= 0) {
        intPart = t.slice(0, decIdx).trim();
        fracPart = t.slice(decIdx).replace(/\b(phay|phay.|cham|cham.)\b/, "").trim();
      }

      const DIGIT = {
        "khong":0,"mot":1,"hai":2,"ba":3,"bon":4,"tu":4,"nam":5,"lam":5,"sau":6,"bay":7,"tam":8,"chin":9
      };
      const IGNORE = new Set(["le","linh","va"]); // lẻ/linh/và
      const TEN = "muoi";          // mười / mươi (heuristic)
      const HUNDRED = "tram";      // trăm
      const THOUSAND = ["nghin","ngan"]; // nghìn/ngàn
      const MILLION = "trieu";     // triệu
      const BILLION = "ty";        // tỷ

      let total = 0, group = 0, seen = false, sign = 1;
      for (const tok of intPart.split(/\s+/)) {
        if (!tok) continue;
        if (tok === "am" || tok === "tru") { sign = -1; seen = true; continue; }
        if (IGNORE.has(tok)) continue;

        if (DIGIT.hasOwnProperty(tok)) { group += DIGIT[tok]; seen = true; continue; }
        if (tok === TEN) {
          // if already have units, treat as "mươi" (×10); otherwise "mười" (+10)
          group = group > 0 ? group * 10 : group + 10;
          seen = true; continue;
        }
        if (tok === HUNDRED) { group = (group || 1) * 100; seen = true; continue; }
        if (THOUSAND.includes(tok)) { total += (group || 1) * 1_000; group = 0; seen = true; continue; }
        if (tok === MILLION)        { total += (group || 1) * 1_000_000; group = 0; seen = true; continue; }
        if (tok === BILLION)        { total += (group || 1) * 1_000_000_000; group = 0; seen = true; continue; }
      }
      if (!seen && !fracPart) return null;
      let value = sign * (total + group);

      if (fracPart) {
        // Read digits after decimal: "phẩy năm hai" -> .52
        const DIG = { "khong":0,"khong.":0,"mot":1,"hai":2,"ba":3,"bon":4,"tu":4,"nam":5,"lam":5,"sau":6,"bay":7,"tam":8,"chin":9 };
        let fracDigits = "";
        for (const tok of fracPart.split(/\s+/)) {
          if (!tok) continue;
          if (/^\d+$/.test(tok)) { fracDigits += tok; continue; }
          const d = DIG[tok];
          if (typeof d === "number") { fracDigits += String(d); continue; }
          // Stop at unknown tokens
          break;
        }
        if (fracDigits) {
          value += (sign * parseInt(fracDigits, 10)) / Math.pow(10, fracDigits.length);
        }
      }
      return Number.isFinite(value) ? value : null;
    }

    // === NUMBER answers (accept any integer/decimal) ===
    if (ex.type === "number") {
      // Try explicit numeric token first
      let n = parseNumericToken(cleaned);

      // If not found, try EN/VI words
      if (n === null || !Number.isFinite(n)) {
        n = parseEnglishNumberWords(cleaned);
        if (n === null) n = parseVietnameseNumberWords(cleaned);
        if (n === null) n = parseVietnameseNumberWords(cleanedNoDia);
      }

      if (Number.isFinite(n)) {
        sendAns({ kind:"answer", value:n, topic: ex.topic || null });
        return true;
      }
    }

    // === CHOICE answers (indices must be integers) ===
    if (ex.type === "choice" && Array.isArray(ex.choices) && ex.choices.length) {
      // Numeric index 1..N
      const idxNum = cleaned.match(/\b(\d{1,3})\b/);
      if (idxNum) {
        const idx1 = parseInt(idxNum[1], 10);
        if (Number.isInteger(idx1) && idx1 >= 1 && idx1 <= ex.choices.length) {
          sendAns({ kind:"answer", value: ex.choices[idx1-1], index: idx1-1, topic: ex.topic || null });
          return true;
        }
      }
      // Single letter A..Z (accept "b", "b)", "b.")
      const letterOnly = cleaned.match(/^[a-z](?:\)|\.)?$/);
      if (letterOnly) {
        const code = letterOnly[0].toUpperCase().charCodeAt(0) - 65; // A=0
        if (code >= 0 && code < ex.choices.length) {
          sendAns({ kind:"answer", value: ex.choices[code], index: code, topic: ex.topic || null });
          return true;
        }
      }
      // EN/VI number words → index (integers only)
      let wordIdx = parseEnglishNumberWords(cleaned);
      if (wordIdx === null) wordIdx = parseVietnameseNumberWords(cleaned);
      if (wordIdx === null) wordIdx = parseVietnameseNumberWords(cleanedNoDia);
      if (Number.isInteger(wordIdx) && wordIdx >= 1 && wordIdx <= ex.choices.length) {
        sendAns({ kind:"answer", value: ex.choices[wordIdx-1], index: wordIdx-1, topic: ex.topic || null });
        return true;
      }
      // Exact match of a choice text
      const found = ex.choices.findIndex(c => String(c).toLowerCase() === cleaned);
      if (found >= 0) {
        sendAns({ kind:"answer", value: ex.choices[found], index: found, topic: ex.topic || null });
        return true;
      }
    }
  } catch {}
  return false;
}
// ==== PATCH[EXPECT_ANSWER_BRIDGE_DECIMALS] END ====
// [B18] helper
async function renderWaveDrom(container, spec) {
  await ensureWaveDromLoaded();
  try {
    const el = document.createElement("script");
    el.type = "WaveDrom";
    el.textContent = JSON.stringify(spec);
    container.appendChild(el);
    window.WaveDrom.ProcessAll();
  } catch (e) {
    const svg = renderWaveformSVG(spec);
    if (svg) container.appendChild(svg);
  }
}

function recordLessonSection(title, node){
  try {
    const section = {
      title: String(title || "Lesson"),
      html: node?.innerHTML || "",
      ts: Date.now()
    };
    __lessonLog.push(section);
    // NEW: keep a quick-access copy of the last 10
    pushRecentBoard(section.title, section.html);

    localStorage.setItem(
      "sunny.lesson.log",
      JSON.stringify(__lessonLog).slice(0, 500000)
    );
  } catch (e) {
    console.warn("recordLessonSection failed:", e);
  }
}

(function patchBoardToolbarButtons(){
  const tb = document.getElementById("boardTopToolbar");
  if (!tb) return;
  if (!tb.querySelector("#btnDrawToggle")) {
    const drawBtn = document.createElement("button");
    drawBtn.className = "btn";
    drawBtn.id = "btnDrawToggle";
    drawBtn.textContent = "Draw";
    tb.appendChild(drawBtn);
  }
  if (!tb.querySelector("#btnInkClear")) {
    const clrBtn = document.createElement("button");
    clrBtn.className = "btn";
    clrBtn.id = "btnInkClear";
    clrBtn.textContent = "Clear Ink";
    tb.appendChild(clrBtn);
  }
})();
// Simple ink layer over #boardContent
let drawEnabled = false;
let drawCanvas = null, drawCtx = null;
let drawing = false, lastX = 0, lastY = 0;
let drawStrokeWidth = 3;

function ensureDrawOverlay() {
  if (!boardContent) return null;
  if (getComputedStyle(boardContent).position === "static") {
    boardContent.style.position = "relative"; // non-invasive: keep layout, enable abs child
  }
  if (drawCanvas) return drawCanvas;

  drawCanvas = document.createElement("canvas");
  drawCanvas.id = "boardDraw";
  drawCanvas.style.cssText = "position:absolute;inset:0;touch-action:none;z-index:5;pointer-events:none;";
  boardContent.appendChild(drawCanvas);
  drawCtx = drawCanvas.getContext("2d");

  const resize = () => {
    const dpr = window.devicePixelRatio || 1;
    const { width, height } = boardContent.getBoundingClientRect();
    drawCanvas.style.width = width + "px";
    drawCanvas.style.height = height + "px";
    drawCanvas.width = Math.max(1, Math.floor(width * dpr));
    drawCanvas.height = Math.max(1, Math.floor(height * dpr));
    drawCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawCtx.lineCap = "round";
    drawCtx.lineJoin = "round";
    drawCtx.strokeStyle = "#f8c555";
    drawCtx.lineWidth = drawStrokeWidth;
  };
  resize();

  // keep sized with board
  const ro = new ResizeObserver(resize);
  try { ro.observe(boardContent); } catch {}

  const pos = (e) => {
    const r = drawCanvas.getBoundingClientRect();
    const x = (e.touches ? e.touches[0].clientX : e.clientX) - r.left;
    const y = (e.touches ? e.touches[0].clientY : e.clientY) - r.top;
    return { x, y };
  };

  const start = (e) => {
    if (!drawEnabled) return;
    lastUserAction = Date.now();
    drawing = true;
    const p = pos(e);
    lastX = p.x; lastY = p.y;
    e.preventDefault();
  };
  const move = (e) => {
    if (!drawing || !drawEnabled) return;
    const p = pos(e);
    drawCtx.beginPath();
    drawCtx.moveTo(lastX, lastY);
    drawCtx.lineTo(p.x, p.y);
    drawCtx.stroke();
    lastX = p.x; lastY = p.y;
    e.preventDefault();
  };
  const end = () => { drawing = false; };

  drawCanvas.addEventListener("pointerdown", start);
  drawCanvas.addEventListener("pointermove", move);
  drawCanvas.addEventListener("pointerup", end);
  drawCanvas.addEventListener("pointerleave", end);
  drawCanvas.addEventListener("touchstart", start, { passive: false });
  drawCanvas.addEventListener("touchmove", move, { passive: false });
  drawCanvas.addEventListener("touchend", end);

  return drawCanvas;
}

function setDrawEnabled(on) {
  ensureDrawOverlay();
  drawEnabled = !!on;
  if (drawCanvas) drawCanvas.style.pointerEvents = drawEnabled ? "auto" : "none";
  const btn = document.getElementById("btnDrawToggle");
  if (btn) {
    btn.textContent = drawEnabled ? "Draw: ON" : "Draw";
    btn.setAttribute("aria-pressed", drawEnabled ? "true" : "false");
  }
}

function clearInk() {
  if (!drawCanvas || !drawCtx) return;
  drawCtx.clearRect(0, 0, drawCanvas.width, drawCanvas.height);
}

document.getElementById("btnDrawToggle")?.addEventListener("click", () => {
  setDrawEnabled(!drawEnabled);
});
document.getElementById("btnInkClear")?.addEventListener("click", clearInk);

// Make sure overlay exists once the page is ready / board first shown
setTimeout(() => { ensureDrawOverlay(); }, 0);


// LESSON & WAVEFORM RENDERERS + PDF EXPORT + SESSION LOG
function renderWaveformSVG(spec = {}) {
  const svgNS = "http://www.w3.org/2000/svg";
  const W = spec.width || 640, H = spec.height || 200, L = 120, R = W - 20, T = 26, rowH = 28;
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.style.width = "100%"; svg.style.height = "auto";
  svg.style.background = "#0f1d46"; svg.style.border = "1px solid #283056"; svg.style.borderRadius = "8px";

  if (spec.title) {
    const tt = document.createElementNS(svgNS,"text");
    tt.setAttribute("x", 12); tt.setAttribute("y", 16);
    tt.setAttribute("fill","var(--text)"); tt.setAttribute("font-size","12");
    tt.textContent = spec.title; svg.appendChild(tt);
  }

  const ticks = Number(spec.ticks ?? 16);
  const scale = (n) => L + (R - L) * (n / ticks);

  // time axis
  const axis = document.createElementNS(svgNS,"line");
  axis.setAttribute("x1", L); axis.setAttribute("x2", R);
  axis.setAttribute("y1", H - 24); axis.setAttribute("y2", H - 24);
  axis.setAttribute("stroke", "var(--border)"); svg.appendChild(axis);

  (spec.signals || []).forEach((sig, idx) => {
    const y = T + idx * rowH;

    // label
    const lab = document.createElementNS(svgNS,"text");
    lab.setAttribute("x", 12); lab.setAttribute("y", y + 4);
    lab.setAttribute("fill", "var(--text)"); lab.setAttribute("font-size", "12");
    lab.textContent = sig.name || `Sig ${idx+1}`; svg.appendChild(lab);

    const arr = Array.isArray(sig.values) ? sig.values.slice() :
                String(sig.samples || "").trim().split(/\s+/).map(x => x === "1" ? 1 : 0);
    let x = L, last = arr[0] ? y - 8 : y + 8;

    for (let i = 0; i < arr.length; i++) {
      const nx = scale(i + 1);
      const ny = arr[i] ? y - 8 : y + 8;

      const vline = document.createElementNS(svgNS,"line");
      vline.setAttribute("x1", x); vline.setAttribute("y1", last);
      vline.setAttribute("x2", x); vline.setAttribute("y2", ny);
      vline.setAttribute("stroke", "#90e0ef"); vline.setAttribute("stroke-width", "2");
      svg.appendChild(vline);

      const hline = document.createElementNS(svgNS,"line");
      hline.setAttribute("x1", x); hline.setAttribute("y1", ny);
      hline.setAttribute("x2", nx); hline.setAttribute("y2", ny);
      hline.setAttribute("stroke", "#90e0ef"); hline.setAttribute("stroke-width", "2");
      svg.appendChild(hline);

      x = nx; last = ny;
    }
  });

  // highlight windows (e.g., CS active low)
  (spec.highlights || []).forEach(win => {
    const x1 = scale(win.from || 0), x2 = scale(win.to || 0);
    const rect = document.createElementNS(svgNS,"rect");
    rect.setAttribute("x", x1); rect.setAttribute("y", 10);
    rect.setAttribute("width", Math.max(0, x2 - x1)); rect.setAttribute("height", H - 40);
    rect.setAttribute("fill", (win.fill || "#f8c555")); rect.setAttribute("opacity", win.opacity ?? 0.12);
    svg.insertBefore(rect, svg.firstChild);
  });

  return svg;
}

let __lessonSessionId = null;
let __lessonLog = [];
// ==== PATCH[BOARD_LOG_RESTORE_ON_LOAD] START ====
// Restore previous session log so History survives refresh
try {
  const raw = localStorage.getItem("sunny.lesson.log");
  if (raw) __lessonLog = JSON.parse(raw);
} catch (e) {
  console.warn("lesson log restore failed:", e);
}
// ==== PATCH[BOARD_LOG_RESTORE_ON_LOAD] END ====

function initLessonSession(){
  const nowId = String(Date.now());
  __lessonSessionId = nowId;
  __lessonLog = []; // clear for a new session
  try {
    localStorage.setItem("sunny.lesson.sessionId", nowId);
    localStorage.removeItem("sunny.lesson.log");
  } catch {}
}
function logLessonSection(section){
  try {
    __lessonLog.push(section);
    localStorage.setItem("sunny.lesson.log", JSON.stringify(__lessonLog).slice(0, 500000));
  } catch {}
}


function exportBoardToPDF(){
  try{
    const w = window.open("", "_blank", "noopener");
    if (!w) { alert("Popup blocked — allow popups to save PDF."); return; }
    const html = `
      <html><head><title>Sunny Lesson</title>
      <style>
        body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif; padding:24px; background:#fff; color:#000;}
        .lesson-code{background:#f5f7fb;border:1px solid #ccd6f6;border-radius:8px;padding:12px;white-space:pre-wrap;}
        .kp.hi{background:#fff3bf;}
        svg{max-width:100%;}
      </style></head><body>${boardContent.innerHTML}</body></html>`;
    w.document.open(); w.document.write(html); w.document.close();
    w.focus(); w.print();
  } catch (e) {
    console.warn("PDF export failed:", e);
  }
}
//-----------------------------------------------------------------
// [B38a] Fenced code parser
function parseCodeFence(text){
  const m = String(text || "").match(/```([a-z0-9+_-]*)\n([\s\S]*?)```/i);
  if (!m) return null;
  return { language: (m[1] || "").toLowerCase(), code: m[2] || "" };
}

// Lazy-load WaveDrom once
let __waveLoading = null;
async function ensureWaveDromLoaded() {
  if (window.WaveDrom?.ProcessAll) return true;
  if (__waveLoading) { await __waveLoading; return !!window.WaveDrom?.ProcessAll; }
  __waveLoading = new Promise((resolve)=>{
    const skin = document.createElement("script");
    skin.src = "https://wavedrom.com/releases/current/skins/default.js";
    const core = document.createElement("script");
    core.src = "https://wavedrom.com/releases/current/WaveDrom.min.js";
    core.onload = () => resolve(true);
    core.onerror = () => resolve(false);
    document.head.appendChild(skin);
    document.head.appendChild(core);
  });
  await __waveLoading;
  return !!window.WaveDrom?.ProcessAll;
}
function parseSpellingFromText(text){
  const s = (text || "").trim();

  // 1) Try: “let’s spell 'cat'” / “spell: cat”
  let m = s.match(/spell(?:ing)?[^A-Za-z]*["'“”]?([A-Za-z]{2,})["'“”]?/i);
  let word = m ? m[1] : null;

  // 2) Try: letter sequences like "C - A - T" or "C A T"
  let letters = null;
  const lines = s.split(/\r?\n|(?<=\.)\s+/); // scan by line/sentence
  for (const line of lines) {
    const parts = line
      .trim()
      .split(/[-–—,\s]+/g)
      .filter(Boolean);
    if (parts.length >= 3 && parts.every(p => /^[A-Za-z]$/.test(p))) {
      letters = parts.map(ch => ch.toUpperCase());
      break;
    }
  }

  if (!word && letters) word = letters.join("");
  if (word && !letters) letters = word.toUpperCase().split("");

  if (!word || !letters) return null;
  return { word: word.toUpperCase(), letters };
}
// Replaces renderSpellingBoard to fit letters between ruled lines and center nicely.
function renderSpellingBoard(spell){
  const { word, letters } = spell;

  const wrap = document.createElement("div");
  wrap.className = "spell-board";

  // Title
  const title = document.createElement("div");
  title.className = "spell-title";
  title.textContent = `Let’s spell: ${word}`;
  wrap.appendChild(title);
  // SVG trace board
  const svgNS = "http://www.w3.org/2000/svg";
  const SVG_W = 1000, SVG_H = 260;
  const PADX = 40;
  const linesY = [70, 120, 170]; // top/mid/base
  const innerW = SVG_W - PADX * 2;
  const availH = linesY[2] - linesY[0]; // vertical band height where glyphs must live
  // Choose a font-size that fits inside ruled lines
  const fontSize = Math.min(Math.round(availH * 0.84), 140);
  // Baseline: push a bit above the base line so caps sit inside band
  const yBaseline = (linesY[0] + linesY[2]) / 2 + Math.round(fontSize * 0.30);
  // Estimate spacing so the word fits the inner width without overflow
  const L = letters.length;
  const glyphW = fontSize * 0.62;                 // average cap width ≈ 0.6–0.65 em
  const slack  = innerW * 0.92 - L * glyphW;      // 8% side margins
  const spacing = Math.max(6, Math.min(28, Math.floor(slack / Math.max(1, L - 1))));
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", `0 0 ${SVG_W} ${SVG_H}`);
  svg.classList.add("spell-trace");
  svg.style.width = "100%";
  svg.style.height = "auto";
  // Ruled lines (top/mid/baseline)
  linesY.forEach((y, i) => {
    const ln = document.createElementNS(svgNS, "line");
    ln.setAttribute("x1", String(PADX));
    ln.setAttribute("x2", String(SVG_W - PADX));
    ln.setAttribute("y1", String(y));
    ln.setAttribute("y2", String(y));
    ln.setAttribute("stroke", i === 2 ? "#90e0ef" : "#283056");
    ln.setAttribute("stroke-width", i === 2 ? "3" : "2");
    if (i === 1) ln.setAttribute("stroke-dasharray", "6 6");
    svg.appendChild(ln);
  });

  // Under-fill
  const fill = document.createElementNS(svgNS, "text");
  fill.setAttribute("x", String(SVG_W / 2));
  fill.setAttribute("y", String(yBaseline));
  fill.setAttribute("text-anchor", "middle");
  fill.setAttribute("dominant-baseline", "alphabetic");
  fill.setAttribute("font-size", String(fontSize));
  fill.setAttribute("font-family", "system-ui, -apple-system, Segoe UI, Roboto, sans-serif");
  fill.setAttribute("fill", "#0b1231");
  fill.style.letterSpacing = `${spacing}px`;
  fill.textContent = word;
  svg.appendChild(fill);

  // Stroke outline on top
  const outline = document.createElementNS(svgNS, "text");
  outline.setAttribute("x", String(SVG_W / 2));
  outline.setAttribute("y", String(yBaseline));
  outline.setAttribute("text-anchor", "middle");
  outline.setAttribute("dominant-baseline", "alphabetic");
  outline.setAttribute("font-size", String(fontSize));
  outline.setAttribute("font-family", "system-ui, -apple-system, Segoe UI, Roboto, sans-serif");
  outline.setAttribute("fill", "none");
  outline.setAttribute("stroke", "var(--border)");
  outline.setAttribute("stroke-width", "6");
  outline.setAttribute("paint-order", "stroke");
  outline.style.letterSpacing = `${spacing}px`;
  outline.textContent = word;
  svg.appendChild(outline);

  wrap.appendChild(svg);

  // Letter tiles row
  const tiles = document.createElement("div");
  tiles.className = "spell-tiles";
  letters.forEach(L => {
    const t = document.createElement("div");
    t.className = "tile";
    t.innerHTML = `<div class="tile-letter">${L}</div>`;
    tiles.appendChild(t);
  });
  wrap.appendChild(tiles);

  return wrap;
}
// ==== PATCH[SPELLING_FITLINES] END ====

function showBoard(on){
  if (!studyBoard) return;
  studyBoard.hidden = !on; // show when true, hide when false
}

function showAvatar(on){
  if (!avatarCanvas) return;
  avatarCanvas.style.display = on ? "block" : "none";
}

function setBoardPreviewFromFile(file){
  if (!boardPreview || !boardPreviewWrap) return;
  if (file && file.type.startsWith("image/")){
    const url = URL.createObjectURL(file);
    boardPreview.onload = () => { try{ URL.revokeObjectURL(url); } catch{} };
    boardPreview.src = url;
    boardPreviewWrap.style.display = "block";
  } else {
    boardPreviewWrap.style.display = "none";
    boardPreview.removeAttribute("src");
  }
}
// ==== PATCH[BOARD_EXPLAIN_HELPERS] START ====
// Extract a simple "A + B" addition from prior board/question text.
// Works for prompts like "2+3=?", "What is 4 + 5?".
function _extractAdditionFromText(txt) {
  if (!txt) return null;
  const m = String(txt).match(/(-?\d+)\s*\+\s*(-?\d+)/);
  if (!m) return null;
  const a = parseInt(m[1], 10), b = parseInt(m[2], 10);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return { a, b, ans: a + b };
}

// Try to find an addition problem inside a prior quiz/style board JSON.
function _extractAdditionFromBoard(prior) {
  try {
    if (!prior || typeof prior !== "object") return null;
    // 1) Direct problem field
    const p = prior?.data?.problem || prior?.title || "";
    const direct = _extractAdditionFromText(p);
    if (direct) return direct;

    // 2) Walk quiz items
    if (prior.kind === "quiz" && Array.isArray(prior.items)) {
      for (const it of prior.items) {
        const q = it?.q || it?.question || "";
        const got = _extractAdditionFromText(q);
        if (got) return got;
      }
    }
  } catch {}
  return null;
}

// Build a tiny math_steps board showing kid-friendly counting.
function _buildAdditionStepsBoard({ a, b, ans }) {
  const steps = [];
  // Step 1: show the problem
  steps.push({ step: `Bài toán: ${a} + ${b}` });
  // Step 2: count up from the bigger number (kid-friendly)
  const start = Math.max(a, b), add = Math.min(a, b);
  steps.push({ step: `Bắt đầu từ số lớn hơn: ${start}` });
  steps.push({ step: `Đếm thêm ${add} số: ${Array.from({length:add},(_,i)=>start+i+1).join(", ")}` });
  steps.push({ step: `Kết quả: ${ans}` });

  return {
    kind: "math_steps",
    title: "Làm thế nào để cộng",
    items: steps,
    data: { problem: `${a} + ${b}`, answer: String(ans) }
  };
}
// ==== PATCH[BOARD_EXPLAIN_HELPERS] END ====
// End of Study Board helpers

/* ===================================================
   B12. Teaching renderers (images, math, shapes, poem)
   =================================================== */

// ==== TEACHING RENDERERS (images, math, shapes, poems) ====
// Dynamic loaders: highlight.js (code) + Mermaid (diagrams) ===
let __hljsLoading = null;
async function ensureHLJSLoaded(){
  if (window.hljs) return true;
  if (__hljsLoading) { await __hljsLoading; return !!window.hljs; }

  __hljsLoading = new Promise((resolve)=>{
    const css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = "https://cdn.jsdelivr.net/npm/highlight.js@11.10.0/styles/github-dark.min.css";
    document.head.appendChild(css);

    const js = document.createElement("script");
    js.src = "https://cdn.jsdelivr.net/npm/highlight.js@11.10.0/build/highlight.min.js";
    js.defer = true;
    js.onload = () => resolve(true);
    js.onerror = () => resolve(false);
    document.head.appendChild(js);
  });

  await __hljsLoading;
  return !!window.hljs;
}
let __mermaidLoading = null;
async function ensureMermaidLoaded(){
  if (window.mermaid?.render) return true;
  if (__mermaidLoading) { await __mermaidLoading; return !!window.mermaid?.render; }
  __mermaidLoading = new Promise((resolve)=>{
    const js = document.createElement("script");
    js.src = "https://cdn.jsdelivr.net/npm/mermaid@10.9.1/dist/mermaid.min.js";
    js.defer = true;
    js.onload = () => {
      try { window.mermaid.initialize({ startOnLoad:false, theme:"dark" }); } catch {}
      resolve(true);
    };
    js.onerror = () => resolve(false);
    document.head.appendChild(js);
  });
  await __mermaidLoading;
  return !!window.mermaid?.render;
}
// [B38] === Language-agnostic code renderer with optional highlighting ===
function renderCodeBlock({language="", code="", title="", highlights=[]} = {}){
  const shell = document.createElement("div");
  shell.style.background = "#0b1231";
  shell.style.border = "1px solid #283056";
  shell.style.borderRadius = "10px";
  shell.style.padding = "10px";
  shell.style.fontFamily = "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace";
  shell.style.fontSize = "13px";
  shell.style.lineHeight = "1.45";

  if (title){
    const h = document.createElement("div");
    h.textContent = title;
    h.style.fontWeight = "600";
    h.style.margin = "0 0 8px";
    h.style.fontFamily = "system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
    shell.appendChild(h);
  }

  const pre = document.createElement("pre");
  const codeEl = document.createElement("code");
  codeEl.textContent = (code || "").replace(/\t/g, "  ");
  if (language) codeEl.className = `language-${language.toLowerCase()}`;
  pre.style.margin = "0";
  pre.appendChild(codeEl);
  shell.appendChild(pre);

  // Async highlight (no-op if library not available)
  ensureHLJSLoaded().then((ok)=>{
    if (ok && window.hljs && codeEl) {
      try { window.hljs.highlightElement(codeEl); } catch {}
    }
  });

  if (Array.isArray(highlights) && highlights.length){
    const box = document.createElement("div");
    box.style.marginTop = "10px";
    box.style.padding = "10px";
    box.style.background = "#0f1d46";
    box.style.border = "1px solid #283056";
    box.style.borderRadius = "8px";
    const h2 = document.createElement("div");
    h2.textContent = "Key Points";
    h2.style.fontWeight = "600";
    h2.style.marginBottom = "6px";
    box.appendChild(h2);
    const ul = document.createElement("ul");
    ul.style.margin = "0"; ul.style.paddingLeft = "18px";
    highlights.forEach(k => { const li=document.createElement("li"); li.textContent=String(k); ul.appendChild(li); });
    box.appendChild(ul);
    shell.appendChild(box);
  }

  return shell;
}
// [B39] === Mermaid renderer (flowcharts, sequence, state, class, etc.) ===
async function renderMermaid(diagramText){
  const ok = await ensureMermaidLoaded();
  if (!ok) return document.createTextNode(diagramText);
  const id = "mmd_" + Math.random().toString(36).slice(2);
  const container = document.createElement("div");
  container.style.background = "#0b1231";
  container.style.border = "1px solid #283056";
  container.style.borderRadius = "10px";
  container.style.padding = "10px";
  try {
    const { svg } = await window.mermaid.render(id, diagramText);
    container.innerHTML = svg;
  } catch (e) {
    const pre = document.createElement("pre");
    pre.textContent = diagramText;
    container.appendChild(pre);
  }
  return container;
}
// -- Images (Markdown ![](...), data:image, or plain URL ending with .png/.jpg/.gif/.webp/.svg)
function parseImageFromText(text){
  if (!text) return null;
  const s = String(text);
  const md = s.match(/!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/);
  if (md) return md[1];
  const data = s.match(/data:image\/(?:png|jpe?g|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]+/i);
  if (data) return data[0];
  const url = s.match(/https?:\/\/[^\s)]+?\.(?:png|jpe?g|gif|webp|svg)(\?[^\s)]*)?/i);
  if (url) return url[0];
  return null;
}
function setBoardImageFromURL(url){
  if (!boardPreview || !boardPreviewWrap) return;
  if (!url || !/^https?:\/\/|^data:image\//i.test(url)) {
    boardPreviewWrap.style.display = "none";
    boardPreview.removeAttribute("src");
    return;
  }
  boardPreview.src = url;
  boardPreviewWrap.style.display = "block";
}

// -- Math / LaTeX (supports $...$, $$...$$, \[...\], \(...\))
let __katexLoading = null;
async function ensureKatexLoaded(){
  if (window.katex && window.renderMathInElement) return true;
  if (__katexLoading) { await __katexLoading; return !!(window.katex && window.renderMathInElement); }
  __katexLoading = new Promise((resolve) => {
    const css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = "https://cdn.jsdelivr.net/npm/katex@0.16.10/dist/katex.min.css";
    document.head.appendChild(css);

    const js = document.createElement("script");
    js.src = "https://cdn.jsdelivr.net/npm/katex@0.16.10/dist/katex.min.js";
    js.defer = true;

    const auto = document.createElement("script");
    auto.src = "https://cdn.jsdelivr.net/npm/katex@0.16.10/dist/contrib/auto-render.min.js";
    auto.defer = true;

    auto.onload = () => resolve(true);
    auto.onerror = () => resolve(false);
    js.onload = () => document.head.appendChild(auto);
    js.onerror = () => resolve(false);

    document.head.appendChild(js);
  });
  await __katexLoading;
  return !!(window.katex && window.renderMathInElement);
}
function containsMath(text){
  return /(\$\$[\s\S]+?\$\$)|(\$[^$]+?\$)|\\\[|\\\(|\\begin\{(align|equation|gather)\}/.test(text || "");
}
function renderMathToBoard(text){
  boardContent.innerHTML = "";
  const block = document.createElement("div");
  block.className = "math-block";
  block.textContent = text;            // keep delimiters for auto-render
  boardContent.appendChild(block);
  ensureKatexLoaded().then((ok) => {
    if (ok && window.renderMathInElement) {
      try {
        window.renderMathInElement(boardContent, {
          delimiters: [
            { left: "$$", right: "$$", display: true },
            { left: "\\[", right: "\\]", display: true },
            { left: "\\(", right: "\\)", display: false },
            { left: "$",  right: "$",  display: false }
          ],
          throwOnError: false
        });
      } catch {}
    }
  });
}
// -- Shapes / Drawing (basic: circle, square, rectangle, triangle + optional sizes)
function parseShapeInstruction(text){
  const t = (text || "").toLowerCase();
  let type = null;
  if (/\bdraw\b/.test(t) || /\bshape\b/.test(t) || /\bdiagram\b/.test(t)) {
    if (/\bcircle\b/.test(t))     type = "circle";
    else if (/\bsquare\b/.test(t))    type = "square";
    else if (/\brectangle\b/.test(t)) type = "rectangle";
    else if (/\btriangle\b/.test(t))  type = "triangle";
  }
  if (!type) return null;

  const num = (m, d) => (m && parseFloat(m[1])) || d;
  const r    = num(t.match(/radius\s+(\d{1,3})/), 60);
  const side = num(t.match(/side\s+(\d{1,3})/), 120);
  const w    = num(t.match(/width\s+(\d{1,3})/), 160);
  const h    = num(t.match(/height\s+(\d{1,3})/), 100);
  return { type, r, side, w, h };
}
function renderShapeSVG(spec){
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", "0 0 400 240");
  svg.style.width = "100%";
  svg.style.height = "auto";
  svg.style.background = "#0f1d46";
  svg.style.border = "1px solid #283056";
  svg.style.borderRadius = "8px";

  // grid
  const grid = document.createElementNS(svgNS, "g");
  for (let x = 0; x <= 400; x += 20) {
    const line = document.createElementNS(svgNS, "line");
    line.setAttribute("x1", x); line.setAttribute("y1", 0);
    line.setAttribute("x2", x); line.setAttribute("y2", 240);
    line.setAttribute("stroke", "#18224f"); line.setAttribute("stroke-width", "1");
    grid.appendChild(line);
  }
  for (let y = 0; y <= 240; y += 20) {
    const line = document.createElementNS(svgNS, "line");
    line.setAttribute("x1", 0); line.setAttribute("y1", y);
    line.setAttribute("x2", 400); line.setAttribute("y2", y);
    line.setAttribute("stroke", "#18224f"); line.setAttribute("stroke-width", "1");
    grid.appendChild(line);
  }
  svg.appendChild(grid);

  const draw = document.createElementNS(svgNS, "g");
  draw.setAttribute("stroke", "var(--border)");
  draw.setAttribute("fill", "none");
  draw.setAttribute("stroke-width", "3");
  const cx = 200, cy = 120;
  const { type, r, side, w, h } = spec;
  let shape;
  if (type === "circle") {
    shape = document.createElementNS(svgNS, "circle");
    shape.setAttribute("cx", cx); shape.setAttribute("cy", cy); shape.setAttribute("r", r);
  } else if (type === "square") {
    shape = document.createElementNS(svgNS, "rect");
    shape.setAttribute("x", cx - side/2); shape.setAttribute("y", cy - side/2);
    shape.setAttribute("width", side); shape.setAttribute("height", side);
  } else if (type === "rectangle") {
    shape = document.createElementNS(svgNS, "rect");
    shape.setAttribute("x", cx - w/2); shape.setAttribute("y", cy - h/2);
    shape.setAttribute("width", w); shape.setAttribute("height", h);
  } else if (type === "triangle") {
    const s = side, hh = s * Math.sqrt(3) / 2;
    const p1 = `${cx},${cy - hh/2}`, p2 = `${cx - s/2},${cy + hh/2}`, p3 = `${cx + s/2},${cy + hh/2}`;
    shape = document.createElementNS(svgNS, "polygon");
    shape.setAttribute("points", `${p1} ${p2} ${p3}`);
  }
  if (shape) draw.appendChild(shape);
  svg.appendChild(draw);

  const label = document.createElementNS(svgNS, "text");
  label.setAttribute("x", 12); label.setAttribute("y", 24);
  label.setAttribute("fill", "var(--text)"); label.setAttribute("font-size", "14");
  label.textContent = spec.type.toUpperCase();
  svg.appendChild(label);

  return svg;
}
// -- Poems (haiku/poem/limerick — or multiple short lines)
function looksLikePoem(text){
  const t = (text || "");
  if (/haiku|poem|poetry|limerick|acrostic|couplet/i.test(t)) return true;
  const lines = t.split(/\n/).filter(x => x.trim());
  const shortLines = lines.filter(l => l.trim().length <= 60);
  return lines.length >= 3 && (shortLines.length / lines.length) >= 0.6;
}
function renderPoem(text){
  const wrap = document.createElement("div");
  wrap.style.whiteSpace = "pre-wrap";
  wrap.style.fontStyle = "italic";
  wrap.style.lineHeight = "1.5";
  wrap.style.fontSize = "16px";
  wrap.textContent = (text || "").trim();
  return wrap;
}
/* ==========================================
   B13. Mode application & age-based defaults
   ========================================== */
// Helpers to classify mode by age
function isChild(){ return (currentAge|0) < 13; }
function isTeen(){ return (currentAge|0) >= 13 && (currentAge|0) < 18; }
function isAdult(){ return (currentAge|0) >= 18; }

// Set voice button UI + state transitions
function setVoiceEnabled(flag){
  voiceEnabled = !!flag;
  if (voiceBtn){
    voiceBtn.setAttribute("aria-pressed", voiceEnabled ? "true" : "false");
    voiceBtn.textContent = voiceEnabled ? "Voice: ON" : "Voice";
  }
  if (!voiceEnabled){
    cancelSpeech();
    stopSR();                 // mic OFF
    clearSilenceTimer();      // no auto-nudges
    setStatus("Voice off");
  } else {
    setStatus(`Listening… (${currentLang})`);
    ensureSRStart(20);
  }
}
// Initialize defaults based on age (respect manual voice toggle)
function initDefaultsForAge(ageVal){
  currentAge = Number(ageVal || 18);
  if (!userToggledVoice){
    if (isChild()) setVoiceEnabled(true);
    else if (isTeen()) setVoiceEnabled(false);
    else setVoiceEnabled(true); // adult default ON
  }
  if (isChild()){
  studyMode = true; 
  showBoard(true);
  studyBtn.textContent = "Study: ON";
  studyBtn.setAttribute("aria-pressed","true");
  } else if (isTeen()){
  studyMode = true; 
  showBoard(true);   // ← label not updated here
  } else {
  studyMode = true; 
  showBoard(true);   // ← label not updated here
  }
}
function applyModeUI(){
  initDefaultsForAge(currentAge);
  updateBoardVisibility();
}
/* =============================
   B14. Camera / File helpers
   ============================= */
let camStream = null;
function openCameraModal() {
  if (!navigator.mediaDevices?.getUserMedia) {
    alert("Camera not supported in this browser.");
    return;
  }
  cameraModal.style.display = "flex";
  navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false })
    .then(stream => {
      camStream = stream;
      cameraVideo.srcObject = stream;
      captureBtn.style.display = "inline-block";
      retakeBtn.style.display = "none";
      sendSnapshotBtn.style.display = "inline-block";
    })
    .catch(err => {
      console.error(err);
      alert("Could not access camera.");
      cameraModal.style.display = "none";
    });
}
function closeCameraModal() {
  if (camStream) {
    camStream.getTracks().forEach(t => t.stop());
    camStream = null;
  }
  cameraVideo.srcObject = null;
  cameraModal.style.display = "none";
}

function captureFrame() {
  const w = cameraVideo.videoWidth;
  const h = cameraVideo.videoHeight;
  if (!w || !h) return;

  cameraCanvas.width  = w;
  cameraCanvas.height = h;
  const ctx = cameraCanvas.getContext("2d");
  ctx.drawImage(cameraVideo, 0, 0, w, h);

  captureBtn.style.display = "none";
  retakeBtn.style.display = "inline-block";
  sendSnapshotBtn.style.display = "inline-block";
}
function dataURLToBlob(dataURL) {
  const [head, data] = dataURL.split(',');
  const mime = head.match(/:(.*?);/)[1];
  const bin = atob(data);
  const arr = new Uint8Array(bin.length);
  for (let i=0; i<bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mime });
}
async function sendFileToAnalyze(file, userPrompt = "Please help me with this.") {
  nudgesSent = 0;
  lastUserAction = Date.now();

  const form = new FormData();
  form.append("file", file);
  const uid  = auth.currentUser?.uid || "";
  const name = `${firstNameEl?.value || ""} ${lastNameEl?.value || ""}`.trim() || "Friend";
  const age  = Number(ageEl?.value || 18);
  const mode = age < 13 ? "child" : age < 18 ? "teen" : "adult";
  form.append("uid", uid);
  form.append("name", name);
  form.append("age", age);
  form.append("mode", mode);
  form.append("prompt", userPrompt);
  form.append("lang", currentLang);

  setBoardPreviewFromFile(file);   // keep the inline preview

  setStatus("Analyzing…");
  try {
    const res = await fetch("/analyze", { method: "POST", body: form });
    if (!res.ok) throw new Error(await res.text());

    const data  = await res.json();
    const reply = (data.text || "I’ve received the file.").trim();
    // ==== PATCH[CALL_MERGE_PROGRESS_ANALYZE] START ====
    // ==== PATCH[MERGE_HOOK_ANALYZE] START ====
    try { await mergeMemoryAndProgressFromResponse?.(data); } catch {}
    // ==== PATCH[MERGE_HOOK_ANALYZE] END ====
    // ==== PATCH[CALL_MERGE_PROGRESS_ANALYZE] END ====
    // 1) Coach bubble first
    appendBubble("coach", reply);
    history.push({ sender: "coach", text: reply });
    lastCoach = reply;

    // 2) Start TTS but DO NOT await, so visuals can render immediately
    if (voiceEnabled) {
      speakInChunks(reply).then(() => {
        setStatus("Listening…");
        startSilenceTimer();
      });
    } else {
      setStatus("Voice off");
    }

    // 3) Then render the Study Board (JSON wins; text fallback if allowed)
    let didBoard = false;
    if (data.board) {
      didBoard = !!renderBoardFromJSON(data.board);
    } else if (shouldUpdateBoard(userPrompt, reply)) {
      renderBoardFromText(reply);
      didBoard = true;
    }

    if (didBoard) {
      boardPinned = true;
      markBoardUpdate();
      try { positionInkOverBoard?.(); } catch {}
    }

  } catch (e) {
    console.error(e);
    appendBubble("coach", "I couldn't analyze that file right now.");
    setStatus("Ready");
  }
}

/* =================================
   B15. Board heuristics & thresholds
   ================================= */
function wantsNewBoardFromReply(text = "") {
  const t = String(text || "").toLowerCase().trim();
  if (!t) return false;
  // short “ok/yes/ready” acknowledgements should NOT replace the board
  if (t.length <= 40 && /\b(ok|okay|yes|yep|ready|sounds good|great)\b/.test(t)) return false;
  // prefer updating when the reply implies visuals/steps/diagram/quiz/code/math
  return /(\b(draw|show|steps?|board|diagram|quiz|lesson|practice)\b)|```|\\\(|\\\[|\$/.test(t) || t.includes("\n");
}
// ==== PATCH[WANTS_NEW_BOARD] END ====

function getSilenceProfile(){
  if (isChild())   return { ms: 6000,  max: 6 };  // fast follow-ups, more tries
  if (isTeen())    return { ms: 10000, max: 4 };
  return            { ms: 16000, max: 3 };
}

// Only update the Study Board when we are likely teaching/structuring steps
function looksLikeTeachingText(s){
  if (!s) return false;
  const t = s.toLowerCase();

  if (t.length < 120 && /\b(hi|hello|hey)\b/.test(t)) return false;

  const numbered = /(^|\s)(\d+[\.\)]|•|-)\s/.test(s);
  const stepWords = /\b(step|steps|first,|next,|then,|finally|plan|checkpoints|practice|homework|exercise|solve|how to|study|spell|spelling|letters|phonics|blend|segment|syllable|sound it out)\b/i.test(t);
  const multi = (s.match(/[\.\?\!]\s/g)||[]).length >= 2 || s.includes('\n');

  return numbered || stepWords || multi;
}

function shouldUpdateBoard(userText, reply){
if (isAwaitingResponse()) return false;
if (boardPinned && (Date.now() - boardLastUpdatedAt) < MIN_BOARD_DWELL_MS) {
  return false; // recently updated & pinned → don't overwrite
}
  if (interpreterMode) return true;
  // 👶 Always mirror to the board for young kids in Study mode
  if (isChild() && studyMode) return true;
  return looksLikeTeachingText(userText) || looksLikeTeachingText(reply);
}

const childFlow = { phase: "idle", awaiting: false, lastQuestionAt: 0 };

function isQuestion(s){ return /\?\s*$/.test(String(s||"").trim()); }
function estimateExplainMs(text){
  const w = (String(text||"").match(/\S+/g) || []).length;
  return Math.min(20000, Math.max(3000, w * 250)); // 250ms/word
}

function onCoachReplyForKid(reply){
  if (!isChild() || !studyMode) return;
  if (isQuestion(reply)) {
    childFlow.phase = "question";
    childFlow.awaiting = true;
    childFlow.lastQuestionAt = Date.now();
  } else {
    childFlow.phase = "explaining";
    childFlow.awaiting = false;
    const ms = estimateExplainMs(reply);
    setTimeout(() => { if (childFlow.phase === "explaining") childFlow.phase = "idle"; }, ms);
  }
}

async function handleChildAnswer(userTxt){
  // Backend evaluates; if wrong, it should return a teaching reply + board JSON
  const data = await callChat({ user_text: userTxt, include_seed: false, source: "child_answer" });
  const reply = (data.reply ?? data.text ?? "").trim();
  // ==== PATCH[CALL_MERGE_PROGRESS_CHILD] START ====
  try { await mergeMemoryAndProgressFromResponse?.(data); } catch {}
  // ==== PATCH[CALL_MERGE_PROGRESS_CHILD] END ====
  if (reply) {
    appendBubble("coach", reply);
    history.push({ sender: "coach", text: reply });
    lastCoach = reply;
    if ((data.board && renderBoardFromJSON(data.board)) || shouldUpdateBoard(userTxt, reply)) {
      if (!data.board) renderBoardFromText(reply);
    }
    if (voiceEnabled) await speakInChunks(reply);
  }
  childFlow.awaiting = false;
  startSilenceTimer();
}
// ==== PATCH[BOARD_HEURISTICS] END ====


/* ===========================
   B16. Backend call wrapper(s)
   =========================== */

// ---------- Backend calls ----------
async function callChat({ user_text = "", include_seed = false, no_reply = false, source } = {}) {
  const user = auth.currentUser;

  const name = `${firstNameEl?.value || ""} ${lastNameEl?.value || ""}`.trim() || "Emily";
  const age = Number(ageEl?.value || 5);
  const mode = age < 13 ? "child" : age < 18 ? "teen" : "adult";
  const sex  = (sexEl?.value || "").trim() || "unknown";
  const isKid = age < 13;
  const masteredTopics = Object.entries(userProfile.mastery || {})
    .filter(([,v]) => v && v.mastered)
    .map(([k]) => k)
    .slice(0, 20);

  // NEW: proactive objective + flags for young learners in Study mode
  const proactive = age <= 7 && studyMode;
  let objective = proactive
    ? "Proactive, step-by-step teaching for a 4–6 year old. Do NOT wait for verbal confirmation; keep going with tiny steps, visuals, and board-friendly content."
    : "gentle warm-up assessment";

  // Child Assessment
// ==== PATCH[ASSESSMENT_FLAG] ====================================
  const assessmentNeeded = needsAssessment();  
  if (assessmentNeeded) {
    objective =
      "Initial kid assessment across Reading, Writing, Math, Logic, Science, Social skills, and General knowledge. " +
      "Make it playful and oral, 3–5 tiny questions per area with quick visuals on the board, immediate praise + gentle tips.";
  }
  console.debug("[callChat] objective", {
    assessmentNeeded,
    proactive: (age <= 7 && studyMode),
    chosen: assessmentNeeded ? "assessment_v1" : ((age <= 7 && studyMode) ? "proactive_teaching" : "warmup")
  });
// ==== /PATCH[ASSESSMENT_FLAG] ===================================
const capabilityParity = false; // chatGPT capability parity (adults only for now)
  const payload = {
    user_text,
    include_seed,
    uid: user?.uid || null,
    name,
    age,
    mode,
    objective,
    history,
    no_reply,
    source,
    lang: currentLang,
    sex,
    study: studyMode,
    interpreter: interpreterMode,
    tutor: tutorMode,
    proactive_teach: (age <= 7 && studyMode),
    no_wait_confirm: (age <= 7 && studyMode),
    // 👇 key change
    kid_mastery: isKid ? (userProfile.mastery || {}) : {},
    prefs: { ...(userProfile.prefs || {}), avoid_topics: masteredTopics },
    memory: isKid ? "" : (userProfile.memory_summary || ""), // keep adult memory separate
    goals:  isKid ? [] : (userProfile.goals || [])
    };

  const res = await fetch("/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) throw new Error("chat failed");
  return res.json();
}
/* ==============================================
   B17. TTS helpers (voices, cancel, speak paths)
   ============================================== */

// ---------- TTS helpers ----------
// once, near your TTS helpers
// Put near the top of app.js (once)
let __voicesReady = false;
function ensureVoicesReady(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const have = window.speechSynthesis?.getVoices?.();
    if (have && have.length) { __voicesReady = true; return resolve(); }
    const timer = setTimeout(() => resolve(), timeoutMs);
    window.speechSynthesis?.addEventListener?.("voiceschanged", () => {
      clearTimeout(timer);
      __voicesReady = true;
      resolve();
    }, { once: true });
    // Nudge voices enumeration on Safari
    try { window.speechSynthesis?.getVoices?.(); } catch {}
  });
}

function detectVietnamese(text) {
  if (/[ạảãáàâấầẩẫậăắằẳẵặđêếềểễệôốồổỗộơớờởỡợưứừửữự]/i.test(text)) return true;
  const t = (text || "").toLowerCase();
  return /\b(xin chao|cam on|vui long|khong|duoc|anh|chi|em|toi|ban|bai|hoc|gia su|bai tap)\b/.test(t);
}

let ttsToken = 0;          // increments on each new playback
let ttsController = null;
let ttsUrl = null;
function cancelSpeech() {
  ttsToken++; // invalidate any in-flight onended callbacks

  // NEW: stop WA source if present
  if (waSource) {
    try { waSource.onended = null; } catch {}
    try { waSource.stop(0); } catch {}
    try { waSource.disconnect(); } catch {}
    waSource = null;
  }
  // Also stop the legacy iOS WebAudio source if it exists
  if (typeof ttsSource !== "undefined" && ttsSource) {
    try { ttsSource.onended = null; } catch {}
    try { ttsSource.stop(0); } catch {}
    try { ttsSource.disconnect(); } catch {}
    ttsSource = null;
  }
  try { window.speechSynthesis?.cancel?.(); } catch {}
  try {
    const el = document.getElementById("ttsAudio");
    if (el) { el.pause(); el.removeAttribute("src"); el.load?.(); }
  } catch {}
  if (ttsUrl) {
  const u = ttsUrl; ttsUrl = null;
  setTimeout(() => { try { URL.revokeObjectURL(u); } catch {} }, 5000); // revoke later, safely
}
  try { ttsController?.abort?.(); } catch {}
  talking = false;
}

async function speakWeb(text) {
  if (!voiceEnabled) return;                         // respect global toggle
  const t = (text ?? "").trim();
  if (!t) return;
  if (!("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined") {
    // No Web Speech available—nothing more we can do here.
    return;
  }

  try {
    await ensureVoicesReady();

    const u = new SpeechSynthesisUtterance(t);
    u.lang = (typeof currentLang === "string" && currentLang) ? currentLang : "en-US";

    // Pick a matching voice if possible
    const voices = window.speechSynthesis.getVoices?.() || [];
    const base   = u.lang.split("-")[0];
    const match  = voices.find(v => v.lang === u.lang) || voices.find(v => v.lang?.startsWith(base));
    if (match) u.voice = match;

    // Keep SR/duplex state in sync with the other TTS paths
    squelchDuringTTS();    // <— ADD
    talking = true;
    stopSR();                 
    setStatus?.("Speaking…");

    await new Promise((resolve) => {
      const finish = () => resolve();
      const safety = setTimeout(finish, 12000);      // safety for iOS not firing onend

      u.onend   = () => { clearTimeout(safety); finish(); };
      u.onerror = () => { clearTimeout(safety); finish(); };

      try { window.speechSynthesis.cancel(); } catch {}
      try { window.speechSynthesis.speak(u); } catch { clearTimeout(safety); finish(); }
    });
  } catch (e) {
    console.error("Web Speech fallback failed:", e);
  } finally {
    // Cooldown + SR resume mirror other paths
    talking = false;
    releaseSquelch();  
    cooldown = true;
    const cd = getTTSCooldown();
    setTimeout(() => { cooldown = false; ensureSRStart?.(0); }, cd);
    setStatus?.(voiceEnabled ? `Listening… (${currentLang})` : "Voice off");
  }
}
// speak function (requires: let ttsController=null, let ttsUrl=null, let ttsToken=0)
async function speak(text) {
  if (!voiceEnabled) return;                      // respect global voice toggle
  const t = (text ?? "").trim();
  if (!t) return;

  cancelSpeech(); // stop anything in-flight first
  const myToken = ++ttsToken;

  ttsController = new AbortController();

  try {
    const res = await fetch("/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: t, voice: "alloy"}),
      signal: ttsController.signal
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`TTS HTTP ${res.status}${errText ? `: ${errText}` : ""}`);
    }

    const blob = await res.blob();
    const url  = URL.createObjectURL(blob);
    ttsUrl = url;                                  // remember for cleanup

    const audioNode = document.getElementById("ttsAudio");
    if (audioNode) {
      audioNode.setAttribute?.("playsinline", "");
      audioNode.muted = false;
      audioNode.volume = 1.0;
      try { audioNode.pause(); } catch {}
      audioNode.currentTime = 0;
      audioNode.src = "";

      await new Promise(r => setTimeout(r, 40));   // tiny settle for Safari

      audioNode.src = url;
      audioNode.load?.();

      try {
        await audioNode.play();
        ttsStartedAt = Date.now(); // echo guard window
      } catch (e) {
        console.warn("Audio element play() failed; falling back to Web Speech:", e);
        if (myToken === ttsToken) {
          try { URL.revokeObjectURL(url); } catch {}
          if (ttsUrl === url) ttsUrl = null;
        }
        await speakWeb(t);
        return;
      }

await new Promise((resolve) => {
  const onDone = () => {
    audioNode.removeEventListener("ended", onDone);
    audioNode.removeEventListener("pause", onDone);
    audioNode.removeEventListener("emptied", onDone);
    audioNode.removeEventListener("error", onDone);
    if (myToken === ttsToken) {
      try { URL.revokeObjectURL(url); } catch {}
      if (ttsUrl === url) ttsUrl = null;
    }
    resolve();
  };
  const timer = setTimeout(onDone, 15000); // safety timeout in case Safari never fires 'ended'
  const wrap = (fn) => (...a) => { clearTimeout(timer); fn(...a); };

  audioNode.addEventListener("ended",   wrap(onDone), { once:true });
  audioNode.addEventListener("pause",   wrap(onDone), { once:true });
  audioNode.addEventListener("emptied", wrap(onDone), { once:true });
  audioNode.addEventListener("error",   wrap(onDone), { once:true });
});

// start of Else
} else {
  await new Promise((resolve) => {
    const a = new Audio(url);
    a.setAttribute?.("playsinline", "");
    a.muted = false;
    a.volume = 1.0;

    const cleanup = () => {
      if (myToken === ttsToken) {
        try { URL.revokeObjectURL(url); } catch {}
        if (ttsUrl === url) ttsUrl = null;
      }
    };

    a.onplay = () => {           // NEW: mirror audioEl listeners
      talking = true;
      if (USE_WEB_AUDIO_TTS) stopSR();   // only pause mic on iOS
      setStatus("Speaking…");
    };
    a.onended = async () => {     // NEW: mirror cooldown + restart
      cleanup();
      talking = false;
      cooldown = true;
      const cd = getTTSCooldown();
      setTimeout(() => { cooldown = false; ensureSRStart(cd + 20); }, cd);
      resolve();
    };
    a.onerror = async () => {
      console.warn("Temp Audio() error; falling back to Web Speech");
      cleanup();
      await speakWeb(t);
      resolve();
    };

    a.play().then(() => { ttsStartedAt = Date.now(); })
             .catch(async (e) => {
                console.warn("Temp Audio() play() failed; falling back to Web Speech:", e);
                cleanup();
                await speakWeb(t);
                resolve();
             });
  });
}
// end of Else
  } catch (err) {
    if (err?.name === "AbortError" || /AbortError/i.test(String(err))) return;
    console.warn("Server TTS failed; using Web Speech fallback:", err);
    await speakWeb(t);
  }
}
// ---- Desktop mic warm-up (prompts for mic permission once) ----
let micPrimed = false;
async function warmupMicOnce() {
  if (micPrimed) return;
  if (!navigator.mediaDevices?.getUserMedia) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    setTimeout(() => stream.getTracks().forEach(t => t.stop()), 200);
    micPrimed = true;
    if (AUDIO_DEBUG) console.log("[mic] warmup ok");
  } catch (e) {
    console.warn("[mic] warmup failed:", e);
    setStatus("Mic blocked — click the lock icon → Site settings → Microphone: Allow");
  }
}
// speakWA
async function speakWA(text) {
  if (!voiceEnabled) return;
  const t = (text ?? "").trim();
  if (!t) return;
  await ensureAudioContext();   // must be the unlocked one
  cancelSpeech();
  const myToken = ++ttsToken;
  ttsController = new AbortController();
  try {
    const res = await fetch("/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: t, voice: "alloy"}),
      signal: ttsController.signal
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => "");
      throw new Error(`TTS HTTP ${res.status}${msg ? `: ${msg}` : ""}`);
    }
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (!ct.includes("audio/")) {
      const txt = await res.text().catch(() => "");
      throw new Error("Non-audio TTS response: " + txt.slice(0, 120));
    }

    const abuf = await res.arrayBuffer();
    if (ttsToken !== myToken) return;
    await playTTS_iOS(abuf, t);  // <-- uses audioCtx + ttsGain
  } catch (err) {
    if (err?.name === "AbortError") return;
    console.warn("[WA-TTS] fetch/decode failed; fallback to Web Speech:", err);
    await speakWeb(t);           // may still be muted without a gesture, but better than silence
  }
}
// Decide which speaker to use (keeps all existing call sites)
async function speakSmart(text) {
  if (USE_WEB_AUDIO_TTS) return speakWA(text);
  return speak(text);
}

function chunkTextForTTS(text, maxChars = 220) {
  const s = (text || "").trim();
  if (!s) return [];
  const sentences = s.split(/(?<=[.!?])\s+/);
  const chunks = [];
  let buf = "";
  const push = () => { if (buf.trim()) chunks.push(buf.trim()); buf = ""; };
  for (const sent of sentences) {
    if ((buf + " " + sent).trim().length <= maxChars) {
      buf = (buf ? buf + " " : "") + sent;
    } else {
      if (buf) push();
      if (sent.length <= maxChars) {
        buf = sent;
      } else {
        for (let i = 0; i < sent.length; i += maxChars) chunks.push(sent.slice(i, i + maxChars));
        buf = "";
      }
    }
  }
  if (buf) push();
  return chunks;
}

function beginTTS() {
  talking = true;
  squelchDuringTTS();     // <— NEW: hard mute SR during TTS
  stopSR();               // pause mic on ALL platforms
  ttsStartedAt = Date.now();
}

function finishTTS() {
  talking   = false;
  ttsEndedAt = Date.now();
  releaseSquelch();       // <— NEW: keep SR muted a bit after audio ends
  cooldown = true;
  const cd = getTTSCooldown();
  setTimeout(() => { cooldown = false; }, cd);
  ensureSRStart(0);       // restart SR right away; squelch still guards finals
}

async function speakInChunks(text) {
  if (!voiceEnabled) return;
  const pieces = chunkTextForTTS(text);
  for (const piece of pieces) {
    await speakSmart(piece);  // iOS uses WebAudio, others use <audio>
  }
}
/* ====================================
   B18. Chat turn pipeline & responses
   ==================================== */
// ==== PATCH[ASSESSMENT_HELPERS] START ====
// CHANGE: Add helpers for ~3-minute assessment cadence and persistence.
// WHY: Ensure an initial (or stale) assessment runs and gets recorded.

function needsAssessment(){
  try {
    const now = Date.now();
    const last = Number(userProfile?.last_assessed_at || 0);
    const stale = !last || (now - last) > (90 * 24 * 3600 * 1000); // ~90 days
    return userProfile?.assessed_v1 !== true || stale;
  } catch { return true; }
}
// ==== PATCH[ASSESSMENT_MARK_DONE] START ====
// CHANGE: Helper to mark an assessment as complete and persist.
// WHY: Complements existing needsAssessment(); avoids duplicate logic.

async function markAssessmentDone(data){
  try {
    userProfile = userProfile || {};
    userProfile.assessed_v1 = true;
    userProfile.last_assessed_at = Date.now();

    if (auth?.currentUser?.uid) {
      await setDoc(doc(db, "users", auth.currentUser.uid), {
        assessed_v1: true,
        last_assessed_at: userProfile.last_assessed_at
      }, { merge: true });
    }

    if (data?.mastery_update && typeof data.mastery_update === "object") {
      userProfile.mastery = { ...(userProfile.mastery || {}), ...data.mastery_update };
      if (auth?.currentUser?.uid) {
        await setDoc(doc(db, "users", auth.currentUser.uid), {
          mastery: userProfile.mastery
        }, { merge: true });
      }
    }

    try { localStorage.setItem("sunny.userProfile", JSON.stringify(userProfile)); } catch {}
  } catch (e) {
    console.warn("[assessment] markAssessmentDone failed:", e);
  }
}
// ==== PATCH[MERGE_MEMORY_AND_PROGRESS] START ====
// CHANGE: Merge memory/progress from backend replies and persist.
// WHY: Track progress & preferences; keep sessions smarter over time.

async function mergeMemoryAndProgressFromResponse(data){
  try {
    if (!data) return;

    // Lightweight memory: summary/goals/prefs
    if (data.memory_update && typeof data.memory_update === "object") {
      const mu = data.memory_update;
      userProfile = userProfile || {};
      if (typeof mu.memory_summary === "string" && mu.memory_summary.trim()) {
        userProfile.memory_summary = mu.memory_summary.trim();
      }
      if (Array.isArray(mu.goals_add) && mu.goals_add.length) {
        const existing = Array.isArray(userProfile.goals) ? userProfile.goals : [];
        userProfile.goals = Array.from(new Set([...existing, ...mu.goals_add]));
      }
      if (mu.prefs && typeof mu.prefs === "object") {
        userProfile.prefs = { ...(userProfile.prefs || {}), ...mu.prefs };
      }
    }

    // Mastery updates per topic
    if (data.mastery_update && typeof data.mastery_update === "object") {
      userProfile = userProfile || {};
      userProfile.mastery = { ...(userProfile.mastery || {}), ...data.mastery_update };
    }

    // Assessment completion signal
    if (data.assessment_done) {
      await markAssessmentDone(data);
    }

    // Persist to Firestore if signed in
    if (auth?.currentUser?.uid) {
      await setDoc(doc(db, "users", auth.currentUser.uid), {
        memory_summary: userProfile?.memory_summary || "",
        goals: Array.isArray(userProfile?.goals) ? userProfile.goals : [],
        prefs: userProfile?.prefs || {},
        mastery: userProfile?.mastery || {}
      }, { merge: true });
    }

    // Local backup for signed-out continuity
    try { localStorage.setItem("sunny.userProfile", JSON.stringify(userProfile)); } catch {}
  } catch (e) {
    console.warn("[progress] mergeMemoryAndProgressFromResponse failed:", e);
  }
}
// ==== PATCH[MERGE_MEMORY_AND_PROGRESS] END ====
// otherwise provide a small fallback and publish it once.
(function () {
  if (typeof window.looksLikeEcho === "function") {
    // Ensure bare name points to the installed singleton.
    // Using 'var' guarantees a global binding for existing call-sites.
    var looksLikeEcho = window.looksLikeEcho;
    if (typeof window.shouldIgnoreSRTranscript !== "function") window.shouldIgnoreSRTranscript = looksLikeEcho;
    if (typeof window.looksAliveEcho !== "function") window.looksAliveEcho = looksLikeEcho;
    return;
  }

  // Fallback predicate (kept from v2 block) – used only if singleton missing.
  var looksLikeEcho = function looksLikeEcho(transcript = "", last = "") {
    const t = String(transcript || "").toLowerCase().trim();
    if (!t) return false;
    try {
      if (typeof ttsEndedAt === "number" && (Date.now() - ttsEndedAt) <= (ECHO_WINDOW_MS || 900)) return true;
    } catch (_) {}
    const coach = String(last || "").toLowerCase().trim();
    if (!coach) return false;
    if (coach.includes(t) || t.includes(coach)) return true;
    if (t.length >= 12 && (coach.startsWith(t) || coach.endsWith(t))) return true;
    return false;
  };

  window.looksLikeEcho = looksLikeEcho;
  if (typeof window.shouldIgnoreSRTranscript !== "function") window.shouldIgnoreSRTranscript = looksLikeEcho;
  if (typeof window.looksAliveEcho !== "function") window.looksAliveEcho = looksLikeEcho;
})();

async function chatTurn(userText){
  boardPinned = false;
  // ==== PATCH[CHATTURN_SPEECH_ANSWER_SHORTCIRCUIT] START ====
// If the utterance is a direct answer to the current board, handle locally and skip /chat.
try {
  const txt = (userText || "").trim();
  if (txt && window.__EXPECT__ && maybeAnswerFromText(txt)) {
    // maybeAnswerFromText dispatched the board event already; keep UI stable.
    setStatus(voiceEnabled ? `Listening… (${currentLang})` : "Ready");
    return;
  }
} catch {}
// ==== PATCH[CHATTURN_SPEECH_ANSWER_SHORTCIRCUIT] END ====
  try { if (userText) setAwaitingResponse(false); } catch {}
  nudgesSent = 0;
  try {
  if (maybeAnswerFromText(userText)) {
    setStatus(voiceEnabled ? `Listening… (${currentLang})` : "Voice off");
    return; // handled via board event; do NOT call /chat
  }
} catch {}
  try {
    setStatus("Thinking…");
    const data  = await callChat({ user_text: userText, include_seed: false });
    // ==== PATCH[CALL_MERGE_PROGRESS_CHAT] START ====
    try { await mergeMemoryAndProgressFromResponse?.(data); } catch {}
    // ==== PATCH[CALL_MERGE_PROGRESS_CHAT] END ====
    updateModelLabel(data);

    const reply  = ((data && (data.reply ?? data.text)) || "").trim();
    const phase  = data?.phase || (data?.board ? "teach" : "talk");
    const intent = data?.intent || (data?.board ? "teach" : "chat");
    const expect = data?.expect || null;     // e.g., { type:"number", topic:"addition-to-5" }
    const board  = data?.board || null;
    applyExpect?.(expect);

    if (modelEl) modelEl.textContent = `Model: ${data?.model_used || data?.model || "?"}`;

    try {
      const asked = /\?\s*$/.test(reply) ||
                    /\b(your turn|can you|try this|answer this|what is|how many)\b/i.test(reply);
      if (asked || expect) {
        setAwaitingResponse(true);
        if (isChild() && studyMode) childFlow.awaiting = true;
      }
    } catch {}

    // 1) Bubble FIRST
    if (reply) {
      appendBubble("coach", reply);
      history.push({ sender: "coach", text: reply });
      lastCoach = reply;
      try { onCoachReplyForKid?.(reply); } catch {}

      // 2) Start TTS but DON'T await (lets visuals update immediately)
      // ==== PATCH[CHAT_ORDER_ENFORCE] START ====
      // CHANGE: Defer starting TTS until after Study Board render.
      // WHY: Enforce bubble → board → TTS per v5.3 (prevents audio-first jank).
      const __pendingTTS = () => { try {
        if (voiceEnabled) speakInChunks(reply).then(() => startSilenceTimer());
      } catch {} };
      // ==== PATCH[CHAT_ORDER_ENFORCE] END ====

      // 3) THEN render the Study Board (JSON wins)
      // ==== PATCH[BOARD_RENDER_SINGLE_SOURCE] START ====
      // CHANGE: Make Study Board visuals match Sunny's narration by prioritizing JSON.
      // WHY: Prevent mismatches between board content and GPT reply text.
      let didBoard = false;

      try {
        if (board) {
          // Always trust explicit board JSON
          didBoard = !!renderBoardFromJSON(board);
        } else {
          // Only reconcile if GPT clearly wants a board
          const wantsNew =
            (typeof wantsNewBoardFromReply === "function")
              ? wantsNewBoardFromReply(reply)
              : /\b(draw|show|steps?|board|diagram|quiz|lesson|practice)\b/i.test(reply) ||
                /```|\\\(|\\\[|\$/.test(reply);

          if (wantsNew && shouldUpdateBoard(userText, reply)) {
            const prior = (typeof window.__BOARD_STATE__ === "object") ? window.__BOARD_STATE__ : null;
            const recon = (typeof reconcileStudyBoardFromCoach === "function")
              ? reconcileStudyBoardFromCoach(reply, prior)
              : null;

            if (recon) {
              didBoard = !!renderBoardFromJSON(recon);
            }
          }
        }

        if (didBoard) {
          boardPinned = true;
          markBoardUpdate();
          try { positionInkOverBoard?.(); } catch {}
          try { ensureEmojiOverlayIfMissing?.(reply); } catch {}
        }
      } catch (e) {
        console.warn("[chatTurn] board render failed:", e);
      }
      // ==== PATCH[BOARD_RENDER_SINGLE_SOURCE] END ====
      // ==== PATCH[SHOW_EXPLAIN_BOARD_FALLBACK] START ====
// If Sunny promised to "show how" but no board came, synthesize a tiny steps board.
try {
  const wantsExplain = /\b(let me show|i'?ll show|here'?s how|để mình chỉ|mình sẽ chỉ)\b/i.test(reply);
  const noBoardProvided = !board && !didBoard;
  if (wantsExplain && noBoardProvided) {
    const prior = (typeof window.__BOARD_STATE__ === "object") ? window.__BOARD_STATE__ : null;
    const add = _extractAdditionFromBoard(prior);
    if (add) {
      const explainBoard = _buildAdditionStepsBoard(add);
      if (explainBoard && typeof renderBoardFromJSON === "function") {
        if (renderBoardFromJSON(explainBoard)) {
          didBoard = true;
          boardPinned = true;
          markBoardUpdate?.();
          try { positionInkOverBoard?.(); } catch {}
        }
      }
    }
  }
} catch (e) {
  console.warn("[chatTurn] explain fallback failed:", e);
}
// ==== PATCH[SHOW_EXPLAIN_BOARD_FALLBACK] END ====
      // Play TTS after board render (still inside the `if (reply)` block)
      try { __pendingTTS(); } catch {}
    } // <-- ✅ close the if (reply) block
    try {
  if (!window.__EXPECT__) {
    const b = board || (typeof window.__BOARD_STATE__ === "object" ? window.__BOARD_STATE__ : null);
    if (b && typeof b === "object") {
      const kind = String(b.kind || "").toLowerCase();
      const meta = b.meta || {};
      if (kind === "quiz" && Array.isArray(b.items) && b.items.length) {
        const choices = b.items.map(it => it?.label ?? it?.text ?? it?.id);
        window.applyExpect?.({ type: "choice", topic: meta.topic || null, choices });
      } else if (/(number|ten[_ ]?frame|icons|count)/.test(kind)) {
        // Common counting/number prompts → treat as numeric answer
        window.applyExpect?.({ type: "number", topic: meta.topic || null });
      }
    }
  }
} catch {}
    setStatus(voiceEnabled ? `Listening… (${currentLang})` : "Voice off");
  } catch (e) {
    console.error("chatTurn failed", e);
    setStatus("Ready");
  }
}
/* ============================================================
   B19. SpeechRecognition (robust lifecycle + interpreter mode)
   ============================================================ */

// ==================================================================
// ROBUST SpeechRecognition with debounced start + clean state machine
// ==================================================================
const SRCls = window.SpeechRecognition || window.webkitSpeechRecognition;
let recognizer      = null;
let srPrimed        = false;
let srPrimeAttempted = false;
let srRunning       = false;
let srStarting      = false;
let srStartTimer    = null;
let srKeepAlive     = null;
let srLastHeardAt   = 0;
// ==== LIVE INTERPRETER (throttled interims) ====
let interpDebounce = null;
let interpPending  = "";
const INTERIM_THROTTLE_MS = 450;
let ttsSquelchUntil = 0;                       // SR is ignored while Date.now() < this
const isSquelched = () => Date.now() < ttsSquelchUntil;

function squelchDuringTTS() {                  // call when TTS starts
  ttsSquelchUntil = Number.MAX_SAFE_INTEGER;   // “infinite” until we release
}
function releaseSquelch() {                    // call when TTS ends
  ttsSquelchUntil = Date.now() + ECHO_WINDOW_MS;
}

async function primeSROnce(timeoutMs = 800) {
  if (srPrimed || srPrimeAttempted || !SRCls) return;
  srPrimeAttempted = true;
  return new Promise((resolve) => {
    try {
      const r = new SRCls();
      r.lang = currentLang;
      r.continuous = false;
      r.interimResults = false;
      let done = false;
      const end = () => { if (done) return; done = true; try{ r.abort(); }catch{} resolve(); };
      r.onstart = () => { srPrimed = true; setTimeout(end, 50); };
      r.onerror = end;
      r.onend = end;
      try { r.start(); } catch { end(); }
      setTimeout(end, timeoutMs);
    } catch { resolve(); }
  });
}

async function sendInterpreterChunk(text, isFinal = false) {
  try {
    const data = await callChat({ user_text: text, include_seed: false });
    const translated = (data.reply ?? data.text ?? "").trim();
    if (isFinal && studyMode) { renderBoardFromText(translated); }
    if (!translated) return;

    // Only bubble finals to reduce spam; still speak both
    if (isFinal) {
      appendBubble("coach", translated);
      history.push({ sender: "coach", text: translated });
      lastCoach = translated;
    }
    if (voiceEnabled) {
      await speakInChunks(translated);
    }
  } catch (e) {
    console.warn("[interpreter] chunk failed", e);
  }
}

// Interim transcript HUD (helps iOS where finals can be delayed)
let asrHUD = null;
function setASRHUD(s) {
  if (!asrHUD) return;
  asrHUD.textContent = s || "";
}

function looksLikeEcho(transcript = "", lastCoach = "") {
  const now = Date.now();

  // Only consider echo while TTS is talking, or for a brief moment after it ended.
  const talkingNow = !!talking;
  const sinceEnd   = now - (ttsEndedAt || 0);
  const DROP_WINDOW_MS = 650;  // tighter than ECHO_WINDOW_MS to reduce false positives

  if (!talkingNow && !(sinceEnd >= 0 && sinceEnd <= DROP_WINDOW_MS)) {
    return false; // outside the echo window → don't suppress
  }

  // Interpreter mode wants maximum passthrough.
  if (interpreterMode) return false;

  // Normalize text
  const norm = (s) => String(s || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

  const a = norm(transcript);
  const b = norm(lastCoach);

  if (!a || !b) return false;

  // Whitelist short acknowledgments even inside the window.
  if (/^(ok(ay)?|yes|yep|uh ?huh|sure|please|go|continue|got it|alright|ready)$/i.test(a)) {
    return false;
  }

  // Very short user utterances are unlikely to be pure echo unless identical.
  if (a.length <= 6) {
    return a === b;
  }

  // Compute a simple similarity score (token Jaccard + prefix check).
  const A = new Set(a.split(" "));
  const B = new Set(b.split(" "));
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  const union = A.size + B.size - inter;
  const jaccard = union ? inter / union : 0;

  const prefixEcho = b.startsWith(a) || a.startsWith(b);
  const highCharMatch = (() => {
    // quick char overlap
    const len = Math.max(a.length, b.length);
    let same = 0;
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] === b[i]) same++;
    return same / len >= 0.9;
  })();

  // Echo if it’s almost the same utterance.
  if (jaccard >= 0.9 || highCharMatch || prefixEcho) return true;

  // Otherwise, allow it (reduces "I had to repeat 2–3 times" issue).
  return false;
}
// ==== PATCH[ECHO_GUARD_v2] END ====

function ensureSRStart(delay = 40){
  if (!SRCls) return;
  if (!listening) return;
  if (!voiceEnabled) return;
  if (USE_WEB_AUDIO_TTS && talking) {                 // ✅ only block while speaking
    if (!srStartTimer) srStartTimer = setTimeout(()=>{ srStartTimer=null; ensureSRStart(40); }, 80);
  return;
  }

  if (srRunning || srStarting) return;

  if (srStartTimer) return;
  srStartTimer = setTimeout(()=>{
    srStartTimer = null;
    realStartSR();
  }, Math.max(0, delay|0));
}

function cycleSRSoon(ms = 50){
  if (!recognizer) return;
  if (!listening) return;
  if (!voiceEnabled) return;
  if (USE_WEB_AUDIO_TTS && (talking || cooldown)) return; // iOS only
  setTimeout(() => {
    try { recognizer.stop(); } catch {}
    // onend -> ensureSRStart()
  }, ms);
}

function realStartSR(){
  if (!SRCls || !listening || !voiceEnabled) return;

  // iOS-only gate if speaking/cooldown
  if (USE_WEB_AUDIO_TTS && (talking || cooldown)) return;

  if (srRunning || srStarting) return;

  try { recognizer && recognizer.abort(); } catch {}
  recognizer = new SRCls();
  recognizer.lang = currentLang;
  recognizer.continuous = true;
  recognizer.interimResults = true;
  recognizer.maxAlternatives = 3;

  recognizer.onstart = () => {
    srPrimed = true; 
    srStarting = false;
    srRunning  = true;
    srLastHeardAt = performance.now();
    setStatus(`Listening… (${currentLang})`);
  };
  recognizer.onaudiostart = () => { srLastHeardAt = performance.now(); };
  recognizer.onaudioend   = () => { srLastHeardAt = performance.now(); };
  recognizer.onsoundstart = () => { srLastHeardAt = performance.now(); clearSilenceTimer(); };
  recognizer.onspeechend  = () => { srLastHeardAt = performance.now(); };

// ==== ROBUST onresult (finals from any slot; interim HUD) ====
  recognizer.onresult = async (ev) => {
  let finalTxt = "";
  let interimTxt = "";

//recognizer.onresult
for (let i = ev.resultIndex; i < ev.results.length; i++) {
  const r = ev.results[i];
  const alt = (r[0]?.transcript || "");   // <-- transcript (not ranscript)
  if (r.isFinal) finalTxt += (finalTxt ? " " : "") + alt;  // keep spaces between chunks
  else interimTxt = alt;
}

if (!finalTxt) {
  setASRHUD((interimTxt || "").trim());
  return; // no network calls on interims
}
setASRHUD("");
try { setAwaitingResponse(false); } catch {}
const txt = finalTxt.trim();

    if (isSquelched()) {
      if (AUDIO_DEBUG) console.log("[SR] squelched final:", txt);
      cycleSRSoon(120);
      return;
    }
    const speakingNow = talking || (audioEl && !audioEl.paused);
    lastUserAction = Date.now();
    nudgesSent = 0;               // reset nudge budget on speech
    if (!txt) { cycleSRSoon(40); return; }
    setStatus("Heard you…");

    // iOS duplex gate: if we (unexpectedly) get a result while talking/cooldown, recycle SR
    if (USE_WEB_AUDIO_TTS && talking) { cycleSRSoon(60); return; }   // ✅ allow during cooldown

    // Desktop echo guard: drop if similar to coach and very close to TTS start
     const ref = ttsEndedAt || ttsStartedAt;
     const withinEchoWindow = (Date.now() - ref) < ECHO_WINDOW_MS;     // ✅ tighter to the real end

    if (!IS_IOS && speakingNow && withinEchoWindow && looksLikeEcho(txt, lastCoach)) {
      if (AUDIO_DEBUG) console.log("[SR] dropped echo during TTS window");
      cycleSRSoon(40);
      return;
    }

    // Language auto-switch
    if (detectVietnamese(txt) && currentLang !== "vi-VN") {
      currentLang = "vi-VN";
      try { recognizer.abort(); } catch {}
      return;

    } else if (!detectVietnamese(txt) && currentLang !== "en-US") {
      if (!/[^\x00-\x7F]/.test(txt)) {
        currentLang = "en-US";
        try { recognizer.abort(); } catch {}
        return;
      }
    }

    // Always-on echo guard (catches any stray self-hear cases)
    if (looksLikeEcho(txt, lastCoach)) {
      if (AUDIO_DEBUG) console.log("[SR] dropped self-echo:", txt);
      srLastHeardAt = performance.now();
      cycleSRSoon(40);
      return;
    }

// ✅ If we're in Child Study mode and awaiting an answer, handle it FIRST and return.
if (isChild() && studyMode && (typeof childFlow !== "undefined") && childFlow.awaiting) {
  boardPinned = false;
  appendBubble("you", txt);
  history.push({ sender: "you", text: txt });
  cycleSRSoon(40);
  await handleChildAnswer(txt);
  return;
}

// ✅ Normal path: append user bubble once, then route by mode.
boardPinned = false;
appendBubble("you", txt);
history.push({ sender: "you", text: txt });

if (interpreterMode) {
  cycleSRSoon(40);
  await sendInterpreterChunk(txt, /*isFinal=*/true);
  return; // skip normal chatTurn
}

cycleSRSoon(40);
// ==== PATCH[SR_FINAL_CLEAR_AWAITING] START ====
try { setAwaitingResponse(false); } catch {}
try { if (isChild() && studyMode) { childFlow.awaiting = false; } } catch {}
nudgesSent = 0;   // reset proactive-nudge budget after a user answer
// ==== PATCH[SR_FINAL_CLEAR_AWAITING] END ====
await chatTurn(txt);
  };
  recognizer.onerror = (e) => {
    const err = e?.error || "";
    srRunning  = false;
    srStarting = false;

    if (err === "not-allowed" || err === "service-not-allowed"){
      setStatus("Mic blocked — click the lock icon → Site settings → Microphone: Allow");
      console.warn("[SR] not allowed; fix site permission");
      return;
    }
    if (err === "aborted") {
      ensureSRStart(200);
      return;
    }
    console.warn("[SR] error:", err, e?.message || "");
    ensureSRStart(err === "no-speech" ? 200 : 300);
  };

  recognizer.onend = () => {
    srRunning = false;
    srStarting = false;
    if (!listening || !voiceEnabled) return;
    ensureSRStart(60);
  };

  try {
    srStarting = true;
    recognizer.start();
  } catch {
    srStarting = false;
    ensureSRStart(250);
  }

  clearInterval(srKeepAlive);
  srKeepAlive = setInterval(() => {
    if (!recognizer || !listening || !voiceEnabled) return;
    if (((IS_IOS || USE_WEB_AUDIO_TTS) && (talking || cooldown)) || !srRunning) return;
    const idle = performance.now() - srLastHeardAt;
    if (idle > 10000) {
      try { recognizer.abort(); } catch {}
    }
  }, 3000);
}

function stopSR(){
  clearInterval(srKeepAlive);
  srKeepAlive = null;
  srRunning = false;
  srStarting = false;
  try { recognizer && recognizer.abort(); } catch {}
  recognizer = null;
  clearSilenceTimer();
}
/* ===========================================
   B20. <audio> element hooks (SR coordination)
   =========================================== */

/* We pause SR on ALL platforms during audio playback to avoid self-hear. */

audioEl?.addEventListener("play", () => {
  beginTTS();                 // sets talking=true, squelchDuringTTS(), stopSR()
  setStatus("Speaking…");
});

audioEl?.addEventListener("ended", () => {
  finishTTS();                // releases squelch + restarts SR after cooldown
});

audioEl?.addEventListener("pause", () => {
  // Some browsers fire 'pause' instead of 'ended' when src is cleared
  finishTTS();
});

audioEl?.addEventListener("error", () => {
  // If TTS errors, still release the squelch so SR can resume
  finishTTS();
});
/* =========================================
   B21. Start/Stop flow & typed message send
   ========================================= */
// Provide safe, idempotent fallbacks if these helpers are missing.
// Place this BEFORE startFlow is defined.

if (typeof window.clearLessonSections !== "function") {
  window.clearLessonSections = function clearLessonSections() {
    try {
      // Wipe the in-memory log and the persisted session log
      window.__lessonLog = Array.isArray(window.__lessonLog) ? [] : [];
      localStorage.removeItem("sunny.lesson.log");
    } catch {}
  };
}
if (typeof window.initLessonSession !== "function") {
  window.initLessonSession = function initLessonSession() {
    try {
      window.__lessonLog = [];
      localStorage.setItem("sunny.lesson.sessionId", String(Date.now()));
      localStorage.removeItem("sunny.lesson.log");
    } catch {}
  };
}
async function startFlow() {
  if (listening) return;

  // Reset session state
  resetConversationState();
  initLessonSession();
  clearLessonSections();
  listening = true;
  running   = true;
  lastUserAction = Date.now();
  nudgesSent = 0;

  // Mode & UI
  applyModeUI();
  setStatus("Starting…");
  console.info("[startFlow] begin", {
    age: currentAge, lang: currentLang,
    studyMode, interpreterMode, tutorMode, voiceEnabled
  });

  try {
    // Audio + SR priming
    await ensureAudioContext();   // iOS unlock
    await warmupMicOnce();        // mic permission warmup
    await primeSROnce();          // SR warmup
    ensureSRStart(0);             // start listening immediately
    console.debug("[startFlow] audio & SR primed");

    // ===== Seed turn from backend =====
    const seed  = await callChat({ include_seed: true });

    // ---- unpack new envelope fields safely ----
    const reply  = ((seed && (seed.reply ?? seed.text)) || "").trim();
    const phase  = seed?.phase || (seed?.board ? "teach" : "talk");
    const intent = seed?.intent || (seed?.board ? "teach" : "chat");
    const expect = seed?.expect || null;     // e.g., { type: "number", topic: "addition-to-5" }
    const board  = seed?.board || null;
    updateModelLabel(seed); 
    try { await mergeMemoryAndProgressFromResponse?.(seed); } catch {}
    try { applyExpect?.(expect); } catch {}

    if (modelEl) modelEl.textContent = `Model: ${seed?.model_used || seed?.model || "?"}`;
    console.groupCollapsed("[seed]");
    console.log("model", seed?.model_used || seed?.model || "?");
    console.log("phase/intent", phase, intent, "expect:", expect);
    console.log("board?", !!board && (board.kind || Object.keys(board||{})));
    console.groupEnd();

    if (reply) {
      // 1) Chat bubble first (driver)
      appendBubble("coach", reply);
      history.push({ sender: "coach", text: reply });
      lastCoach = reply;

      // If coach asked a question or we have an explicit expectation, mark awaiting
      try {
        const asked = /\?\s*$/.test(reply) ||
                      /\b(your turn|can you|try this|answer this|what is|how many)\b/i.test(reply);
        if (asked || expect) {
          setAwaitingResponse(true);
          if (isChild() && studyMode) childFlow.awaiting = true;
        }
      } catch {}

      // 2) Start TTS but DO NOT await — lets visuals render immediately after
      cancelSpeech();
      if (voiceEnabled) {
        speakInChunks(reply).then(() => {
          startSilenceTimer();
          setStatus(`Listening… (${currentLang})`);
        });
      } else {
        setStatus("Voice off");
      }

      // 3) Then render the Study Board (JSON wins; no premature text board)
      let didBoard = false;
      try {
        if (board) {
          didBoard = !!renderBoardFromJSON(board);
          } else {
    // First try: reconcile from coach narration (e.g., "add 3 more")
    const prior = (typeof window.__BOARD_STATE__ === "object") ? window.__BOARD_STATE__ : null;
    const recon = reconcileStudyBoardFromCoach?.(reply, prior) || null;
    if (recon && shouldUpdateBoard("", reply)) {
      didBoard = !!renderBoardFromJSON(recon);
    } else {
      // Fallback: seed text → board only when clearly lesson-like
      const wantsNew = (typeof wantsNewBoardFromReply === "function")
        ? wantsNewBoardFromReply(reply)
        : /\b(draw|show|steps?|board|diagram|quiz|lesson|practice)\b/i.test(reply) || /```|\\\(|\\\[|\$/.test(reply);
      if (shouldUpdateBoard("", reply) && wantsNew) {
        renderBoardFromText(reply);
        didBoard = true;
      }
    }
  }

        if (didBoard) {
          boardPinned = true;
          markBoardUpdate();               // start dwell window (prevents flicker)
          try { positionInkOverBoard?.(); } catch {}
  // ==== PATCH[BOARD_EMOJI_OVERLAY_HOOK_SEED] START ====
          try { ensureEmojiOverlayIfMissing?.(reply); } catch {}
  // ==== PATCH[BOARD_EMOJI_OVERLAY_HOOK_SEED] END ====
        }
      } catch (e) {
        console.warn("[startFlow] board render failed:", e);
      }

      // Auto-continue small gate prompts for kids in Study mode
      if (isChild() && studyMode && isGatekeepingPrompt(reply)) {
        console.debug("[startFlow] auto-continue gate in child study mode");
        setTimeout(autoContinueGate, 1200);
      }
    } else {
      appendBubble("coach", "I had trouble starting. Try again?");
      setStatus(voiceEnabled ? `Listening… (${currentLang})` : "Voice off");
    }

    if (voiceEnabled) ensureSRStart(20);
    console.info("[startFlow] ready", { listening, voiceEnabled, lang: currentLang });

  } catch (e) {
    console.error("[startFlow] error:", e);
    cancelSpeech();
    stopSR();
    setStatus("Idle");
    appendBubble("coach", "I had trouble starting. Try again?");
    listening = false;
    running   = false;
  }
}
function stopFlow(){
  listening = false;
  running   = false;
  cancelSpeech();
  stopSR();
  setStatus("Idle");
}

// Send typed message
async function sendTypedMessage(){
  const txt = (textEl?.value || "").trim();
  lastUserAction = Date.now();
  nudgesSent = 0;
  if (!txt) return;

  if (detectVietnamese(txt) && currentLang !== "vi-VN") {
    currentLang = "vi-VN";
    try { recognizer?.abort?.(); } catch {}
  } else if (!detectVietnamese(txt) && currentLang !== "en-US") {
    if (!/[^\x00-\x7F]/.test(txt)) {
      currentLang = "en-US";
      try { recognizer?.abort?.(); } catch {}
    }
  }
  boardPinned = false;
  appendBubble("you", txt);
  history.push({ sender: "you", text: txt });
  textEl.value = "";
  sendBtn && (sendBtn.disabled = true);
  try {
    await chatTurn(txt);
  } finally {
    sendBtn && (sendBtn.disabled = false);
    textEl?.focus();
  }
}
/* ======================================
   B22. Auth state wiring & UI transitions
   ====================================== */

// Update UI when login state changes
onAuthStateChanged(auth, async (user) => {
  const authForm    = document.getElementById("authForm");
  const signupFields= document.getElementById("signupFields");
  const loginFields = document.getElementById("login-form") || document.getElementById("loginFields");

  if (user) {
    await loadLearnerProfile(user.uid);
    resetConversationState(); 
    const uid = user.uid;
    const profileRef = doc(db, "users", uid);
    const snap = await getDoc(profileRef);
    const profile = snap.exists() ? snap.data() : {};
    userProfile = profile || {};
    emailEl && (emailEl.style.display = "none");
    passEl  && (passEl.style.display  = "none");
    loginFields  && (loginFields.style.display  = "none");
    signupFields && (signupFields.style.display = "none");

    firstNameEl && (firstNameEl.style.display = "none");
    lastNameEl  && (lastNameEl.style.display  = "none");
    ageEl       && (ageEl.style.display       = "none");
    sexEl       && (sexEl.style.display       = "none");
    langEl      && (langEl.style.display      = "none");

    loginBtn   && (loginBtn.style.display   = "none");
    signupBtn  && (signupBtn.style.display  = "none");
    logoutBtn  && (logoutBtn.style.display  = "inline-block");
    signupExtra&& (signupExtra.style.display= "none");
    authForm   && (authForm.style.display   = "none");

    currentUid  = uid;
    currentLang = profile.lang || currentLang || "en-US";

    firstNameEl && (firstNameEl.value = profile.firstName || "");
    lastNameEl  && (lastNameEl.value  = profile.lastName  || "");
    ageEl       && (ageEl.value       = profile.age       || "");
    sexEl       && (sexEl.value       = profile.sex       || "");
    if (langEl) langEl.value = profile.lang || langEl.value || "en-US";

    // NEW: initialize mode defaults by age (adult board ON by default)
    userToggledVoice = false;
    currentAge = Number(profile.age ?? ageEl?.value ?? 18);
    if (typeof userProfile.age === "number" && ageEl) ageEl.value = String(userProfile.age);
    applyModeUI();

    statusEl && (statusEl.textContent = voiceEnabled ? "Ready" : "Voice off");
    authStatusEl && (authStatusEl.textContent = `Signed in as ${profile.firstName || user.email}`);

    // Auto-start the session when signed in (with iOS gesture warmup if needed)
    if (!listening) {
      if (IS_IOS && !iosAudioPrimed) {
        setStatus("Tap anywhere to begin audio…");
        const go = async () => {
          await warmupIOSAudio();
          await startFlow();
        };
        window.addEventListener("pointerdown", go, { once: true, passive: true });
      } else {
        try { await startFlow(); } catch (e) { console.warn("auto start failed", e); }
      }
    }

  } else {
    resetConversationState(); 
    currentUid = null;

    firstNameEl && (firstNameEl.style.display = "none");
    lastNameEl  && (lastNameEl.style.display  = "none");
    ageEl       && (ageEl.style.display       = "none");
    sexEl       && (sexEl.style.display       = "none");
    langEl      && (langEl.style.display      = "none");
    emailEl     && (emailEl.style.display     = "none");
    passEl      && (passEl.style.display      = "none");

    loginBtn   && (loginBtn.style.display   = "inline-block");
    signupBtn  && (signupBtn.style.display  = "inline-block");
    logoutBtn  && (logoutBtn.style.display  = "none");
    signupExtra&& (signupExtra.style.display= "none");
    authStatusEl && (authStatusEl.textContent = "Not signed in");
    userProfile = { age: Number(ageEl?.value || 0), assessed_v1:false, mastery:{}, goals:[], prefs:{} };
    setStatus("Logged out");

    // Auto-stop when signed out.
    try { stopFlow(); } catch {}
  }
});

// Ensure auth row is visible at load
const authRow = logoutBtn?.parentElement;
if (authRow) authRow.style.display = "flex";
logoutBtn  && (logoutBtn.style.display  = "none");
loginBtn   && (loginBtn.style.display   = "inline-flex");
signupBtn  && (signupBtn.style.display  = "inline-flex");


/* ============================================
   B23. Mobile UI injections & DOM ready wiring
   ============================================ */
// ==== PATCH[BOARD_NONBLOCKING_SR] START ====
// CHANGE: Ensure Study Board interactions never block SR; quickly resume mic.
// WHY: Allow answering on the board while the app keeps listening.

function wireBoardNonBlockingSR(){
  const board = document.getElementById("studyBoard");
  if (!board || board.dataset.srWired === "1") return;
  board.dataset.srWired = "1";

  const resume = () => {
    try {
      if (listening && voiceEnabled) ensureSRStart(20);
    } catch {}
  };

  ["pointerdown","pointerup","click","focusin","input"].forEach(evt=>{
    board.addEventListener(evt, resume, { passive:true });
  });
  board.addEventListener("touchend", () => setTimeout(resume, 60), { passive:true });
}

document.addEventListener("DOMContentLoaded", wireBoardNonBlockingSR);
(new MutationObserver(wireBoardNonBlockingSR))
  .observe(document.documentElement || document.body, { childList:true, subtree:true });
// ==== PATCH[BOARD_NONBLOCKING_SR] END ====
// ======= MOBILE UI INJECTIONS (icons toolbar + mode popover + chat row layout) =======
function injectMobileUIOnce(){
  if (!MOBILE_MQ.matches) return;

  // 1) Keep Send inline at end of the text field (single row grid)
  const chatRow = sendBtn?.parentElement;
  if (chatRow && !chatRow.classList.contains("chat-row")){
    chatRow.classList.add("chat-row");
  }

  // Inject a tiny stylesheet so we don't touch your global CSS file
  if (!document.getElementById("mobile-ui-style")){
    const style = document.createElement("style");
    style.id = "mobile-ui-style";
    style.textContent = `
@media (max-width:520px){
  html,body{height:100%; overflow-x:hidden;}
  body{padding-bottom:calc(110px + env(safe-area-inset-bottom));}
  /* Chat row: input expands, Send hugs right edge */
  .chat-row{display:grid; grid-template-columns:1fr auto; gap:8px; margin-bottom:8px;}
  .chat-row input#text{min-width:0;}
  /* Hide the large button row on mobile to free space */
  #cameraUploadRow{display:none !important;}
  /* Compact toolbar (one grid line) */
  #mobileToolbar{display:grid; grid-template-columns:repeat(4,1fr); gap:8px; margin:6px 0 8px;}
  #mobileToolbar .icon-btn{
    height:44px; border-radius:10px; border:1px solid rgba(255,255,255,.2);
    background:#0b1231; color:#e0f7fa; font-size:20px; display:flex; align-items:center; justify-content:center;
  }
  /* Sticky control panel so buttons don't hide under Safari bar */
  #controlPanel{ position:sticky; bottom:0; z-index:10; padding-bottom:env(safe-area-inset-bottom); }
  /* Mode popover */
  /* Popover sits just above the toolbar, anchored to controlPanel */
  #modeMenu{
    position:absolute; left:12px; right:12px;
    bottom:56px;
    background:#0b1231; border:1px solid #283056; border-radius:12px; padding:10px;
    display:none; z-index:1001; box-shadow:0 10px 24px rgba(0,0,0,.35);
  }
  #modeMenu.open{display:grid; grid-template-columns:repeat(4,1fr); gap:10px;}
  #modeMenu .toggle{
    display:flex; flex-direction:column; align-items:center; justify-content:center;
    height:60px; border-radius:10px; border:1px solid #283056; background:#132048; color:#e0f7fa; font-size:12px;
  }
  #modeMenu .toggle[aria-pressed="true"]{ outline:2px solid #90e0ef; }
  #logoutBtn{ display:none !important; }
  /* Ensure last content never hides under sticky CP */
  #bottomSafeSpacer{height:calc(80px + env(safe-area-inset-bottom));}
}
    `;
    document.head.appendChild(style);
  }

  // 2) One-line icon toolbar (🚪, 📷, 📎, ⚙️)
  if (!document.getElementById("mobileToolbar")){
    const toolbar = document.createElement("div");
    toolbar.id = "mobileToolbar";
    toolbar.innerHTML = `
      <button id="iconLogout" class="icon-btn" aria-label="Logout" title="Logout">🚪</button>
      <button id="iconCamera" class="icon-btn" aria-label="Camera" title="Camera">📷</button>
      <button id="iconUpload" class="icon-btn" aria-label="Upload" title="Upload">📎</button>
      <button id="iconMode"   class="icon-btn" aria-haspopup="true" aria-expanded="false" title="Mode">⚙️</button>
    `;
    if (controlPanel) {
  const anchor = controlPanel.firstChild || null; // only children of controlPanel
  controlPanel.insertBefore(toolbar, anchor);
} else {
  // Fallback: just append near the bottom if #controlPanel isn't present
  document.body.appendChild(toolbar);
}
  }

  // 3) Mode popover (Study, Interpreter, Tutor, Voice)
  if (!document.getElementById("modeMenu")){
    const pop = document.createElement("div");
    pop.id = "modeMenu";
    pop.innerHTML = `
      <button id="toggleStudy"       class="toggle" aria-pressed="${studyMode}">🎓<span>Study</span></button>
      <button id="toggleInterpreter" class="toggle" aria-pressed="${interpreterMode}">🌐<span>Interp.</span></button>
      <button id="toggleTutor"       class="toggle" aria-pressed="${tutorMode}">📘<span>Tutor</span></button>
      <button id="toggleVoice"       class="toggle" aria-pressed="${voiceEnabled}">🔊<span>Voice</span></button>
    `;
    (controlPanel || document.body).appendChild(pop);
  }

  // Spacer to keep bottom controls above Safari toolbar
  if (!document.getElementById("bottomSafeSpacer")){
    const sp = document.createElement("div");
    sp.id = "bottomSafeSpacer";
    document.body.appendChild(sp);
  }

  // Wire toolbar
  $("#iconLogout")?.addEventListener("click", ()=> logoutBtn?.click());
  $("#iconCamera")?.addEventListener("click", ()=> cameraBtn?.click());
  $("#iconUpload")?.addEventListener("click", ()=> uploadBtn?.click());

  const modeBtn = $("#iconMode");
  const modeMenu = document.getElementById("modeMenu");
  modeBtn?.addEventListener("click", (e)=>{
    e.preventDefault();
    const open = !modeMenu.classList.contains("open");
    modeMenu.classList.toggle("open", open);
    modeBtn.setAttribute("aria-expanded", open ? "true" : "false");
  });

  // Close popover on outside tap / ESC
  document.addEventListener("click", (e)=>{
    const mm = document.getElementById("modeMenu");
    const mb = document.getElementById("iconMode");
    if (!mm || !mb) return;
    if (!mm.classList.contains("open")) return;
    const within = mm.contains(e.target) || mb.contains(e.target);
    if (!within) mm.classList.remove("open");
  });
  document.addEventListener("keydown", (e)=>{
    if (e.key === "Escape") document.getElementById("modeMenu")?.classList.remove("open");
  });

  // Wire popover toggles (proxy to existing buttons / logic)
  const refreshModeMenu = ()=>{
    $("#toggleStudy")?.setAttribute("aria-pressed", studyMode ? "true":"false");
    $("#toggleInterpreter")?.setAttribute("aria-pressed", interpreterMode ? "true":"false");
    $("#toggleTutor")?.setAttribute("aria-pressed", tutorMode ? "true":"false");
    $("#toggleVoice")?.setAttribute("aria-pressed", voiceEnabled ? "true":"false");
  };

  $("#toggleStudy")?.addEventListener("click", ()=>{
    studyBtn?.click();
    updateBoardVisibility();
    refreshModeMenu();
  });
  $("#toggleInterpreter")?.addEventListener("click", ()=>{
    interpreterBtn?.click();
    refreshModeMenu();
  });
  $("#toggleTutor")?.addEventListener("click", ()=>{
    tutorBtn?.click();
    refreshModeMenu();
  });
  $("#toggleVoice")?.addEventListener("click", ()=>{
    userToggledVoice = true;
    setVoiceEnabled(!voiceEnabled);   // voice off also turns mic off
    refreshModeMenu();
  });

  refreshModeMenu();
  updateBoardVisibility();
}
/* ============================
   One-time UI wiring (guarded)
   ============================ */
if (window.__SUNNY_WIRED__) {
  console.warn("Skipping duplicate UI wiring");
} else {
  window.__SUNNY_WIRED__ = true;
}
// ==== PATCH[AWAITING_STATE] START ====
// Small global "awaiting answer" flag used to pause auto-nudges and auto-continue.
 (function () {
  if (typeof window.__SUNNY_AWAITING__ !== "boolean") window.__SUNNY_AWAITING__ = false;
  let __awaitingSetAt = 0;
  const AWAITING_TTL_MS = 90_000; // 90s safety

   if (typeof window.isAwaitingResponse !== "function") {
     window.isAwaitingResponse = function () {
       try { return !!window.__SUNNY_AWAITING__; } catch (_) { return false; }
     };
   }
   if (typeof window.setAwaitingResponse !== "function") {
     window.setAwaitingResponse = function (v) {
      try { 
        window.__SUNNY_AWAITING__ = !!v; 
        if (v) {
          __awaitingSetAt = Date.now();
          lastUserAction  = Date.now();     // prevent idle pause while we wait
          clearSilenceTimer?.();            // no proactive nudges while awaiting
        } else {
          __awaitingSetAt = 0;
          startSilenceTimer?.();            // resume gentle nudges afterwards
        }
      } catch (_) {}
     };
   }

  // Watchdog: clear stale awaiting so the system can recover if something glitched
  if (!window.__AWAITING_WATCHDOG__) {
    window.__AWAITING_WATCHDOG__ = setInterval(() => {
      if (!window.isAwaitingResponse()) return;
      if (__awaitingSetAt && (Date.now() - __awaitingSetAt) > AWAITING_TTL_MS) {
        window.setAwaitingResponse(false);
      }
    }, 5000);
  }
 })();

// DOM ready
// --- Safe global helpers/defaults (prevent ReferenceError) ---
if (typeof window.$ !== "function") { window.$ = (id) => document.getElementById(id); }

// Do NOT redeclare if your app already has let/const bindings elsewhere.
// These only set window fallbacks without creating new bindings.
if (typeof window !== "undefined" && typeof window.AUDIO_DEBUG === "undefined") {
  window.AUDIO_DEBUG = false;
}
if (typeof window !== "undefined" && typeof window.ECHO_WINDOW_MS === "undefined") {
  window.ECHO_WINDOW_MS = 650;
}
/* ==== PATCH[AUTH_WIRING] START ==== */

function ensureAuthButtonWiring(){
  ["loginBtn","signupBtn"].forEach(id => {
    const el = document.getElementById(id);
    if (!el || el.dataset.warmed === "1") return;
    el.dataset.warmed = "1";
    el.addEventListener("click", () => {
      try { warmupIOSAudio?.(); } catch {}
      try { warmupMicOnce?.(); } catch {}
    }, { once:true });
  });
}
document.addEventListener("DOMContentLoaded", ensureAuthButtonWiring);
(new MutationObserver(() => ensureAuthButtonWiring()))
  .observe(document.body, { childList: true, subtree: true });
/* ==== PATCH[AUTH_WIRING] END ==== */
window.addEventListener("DOMContentLoaded", () => {
  // Prime iOS audio & mic on first gesture
  ["touchstart","pointerdown","mousedown","click"].forEach(evt => {
    window.addEventListener(evt, warmupIOSAudio, { once: true, passive: true });
  });
  ["touchstart","pointerdown","mousedown","click"].forEach(evt => {
    window.addEventListener(evt, warmupMicOnce, { once: true, passive: true });
  });
  loginBtn?.addEventListener("click",   warmupIOSAudio, { once: true });
  signupBtn?.addEventListener("click",  warmupIOSAudio, { once: true });
  sendBtn?.addEventListener("click",    warmupIOSAudio, { once: true });
  studyBtn?.addEventListener("click",   warmupIOSAudio, { once: true });
  interpreterBtn?.addEventListener("click", warmupIOSAudio, { once: true });
  tutorBtn?.addEventListener("click",   warmupIOSAudio, { once: true });

  // Interim HUD under status (safe insert)
if (!document.getElementById("asrHUD")) {
  asrHUD = document.createElement("div");
  asrHUD.id = "asrHUD";
  asrHUD.style.cssText = "margin:6px 0 0; font-size:12px; opacity:.75; min-height:1em;";

  // Prefer placing right after the status line if it exists
  const anchor = document.getElementById("statusRow") || statusEl || null;
  if (anchor && anchor.parentNode) {
    // doesn't care about parent—just place after the anchor
    anchor.insertAdjacentElement("afterend", asrHUD);
  } else if (controlPanel) {
    controlPanel.appendChild(asrHUD);
  } else {
    document.body.appendChild(asrHUD);
  }
} else {
  asrHUD = document.getElementById("asrHUD");
}
  // If #logoutBtn is missing in HTML, create it next to Login.
  if (!logoutBtn && loginBtn?.parentElement) {
    const b = document.createElement("button");
    b.id = "logoutBtn";
    b.className = "btn";
    b.textContent = "Logout";
    b.style.display = "none";
    loginBtn.parentElement.appendChild(b);
    logoutBtn = b; // update the ref
  }

  cameraBtn?.addEventListener("click", openCameraModal);
  closeCameraBtn?.addEventListener("click", closeCameraModal);

  captureBtn?.addEventListener("click", () => { captureFrame(); });
  retakeBtn?.addEventListener("click", () => {
    captureBtn.style.display = "inline-block";
    retakeBtn.style.display = "none";
    sendSnapshotBtn.style.display = "inline-block";
  });
  sendSnapshotBtn?.addEventListener("click", async () => {
    cameraCanvas.toBlob(async (blob) => {
      if (!blob) return;
      await sendFileToAnalyze(new File([blob], "snapshot.jpg", { type: "image/jpeg" }), "Explain this homework/photo.");
      closeCameraModal();
    }, "image/jpeg", 0.92);
  });

  uploadBtn?.addEventListener("click", () => fileInput?.click());
  fileInput?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBoardPreviewFromFile(file);
    await sendFileToAnalyze(file, "Please help me with this file.");
    fileInput.value = "";
  });

  const loginForm = document.getElementById("login-form");
  if (loginForm) {
    loginForm.addEventListener('submit', function (e) {
      e.preventDefault();
      console.log("Login form submitted");
    });
  }

  const loginFields  = document.getElementById("loginFields");
  const signupFields = document.getElementById("signupFields");

  // keep currentLang synced with selector
  const langSel = document.getElementById("lang") || document.getElementById("language");
  langSel?.addEventListener("change", () => {
    currentLang = langSel.value || "en-US";
    try { recognizer?.abort?.(); } catch {}
    setStatus(voiceEnabled ? `Listening… (${currentLang})` : "Voice off");
  });

  sendBtn?.addEventListener("click", (e) => {
    e.preventDefault();
    sendTypedMessage();
  });
  textEl?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      sendTypedMessage();
    }
  });

  const showInline = (el) => el && (el.style.display = "inline-block");
  const hide       = (el) => el && (el.style.display = "none");
  const setText    = (el, t) => el && (el.textContent = t);

  function unhideLoginInputs() {
    const loginFields = document.getElementById("login-form") || document.getElementById("loginFields");
    const emailEl = document.getElementById("email");
    const passEl  = document.getElementById("password");
    if (loginFields) loginFields.style.display = "flex";
    showInline(emailEl);
    showInline(passEl);
    const signupFields = document.getElementById("signupFields");
    hide(signupFields);
  }

  // Show Sign Up as a 2-row grid and CLEAR any previous values.
  function unhideSignupInputs() {
    const signupFields = document.getElementById("signupFields");
    const loginFields  = document.getElementById("login-form") || document.getElementById("loginFields");

    if (signupFields) signupFields.style.display = "grid";
    if (loginFields)  loginFields.style.display  = "none";

    [firstNameEl, lastNameEl, ageEl, sexEl, langEl,
     document.getElementById("emailSignup"),
     document.getElementById("passwordSignup")
    ].forEach(el => { if (el) el.style.display = "inline-block"; });

    if (firstNameEl) firstNameEl.value = "";
    if (lastNameEl)  lastNameEl.value  = "";
    if (ageEl)       ageEl.value       = "";
    const emailSignupEl = document.getElementById("emailSignup");
    const passSignupEl  = document.getElementById("passwordSignup");
    if (emailSignupEl) emailSignupEl.value = "";
    if (passSignupEl)  passSignupEl.value  = "";
    if (sexEl)  sexEl.selectedIndex  = 0;
    if (langEl) langEl.selectedIndex = 0;
  }

  function updateUIForSignedIn(user, profileName) {
    hide(loginFields);
    hide(signupFields);
    hide(emailEl);
    hide(passEl);
    [firstNameEl, lastNameEl, ageEl, sexEl, langEl,
     document.getElementById("emailSignup"),
     document.getElementById("passwordSignup")
    ].forEach(hide);

    showInline(logoutBtn);
    hide(loginBtn);
    hide(signupBtn);

    setText(statusEl, voiceEnabled ? "Ready" : "Voice off");
    setText(authStatusEl, `Signed in as ${profileName || user?.email || "your account"}`);
  }

  function updateUIForSignedOut() {
    hide(loginFields);
    hide(signupFields);
    hide(emailEl);
    hide(passEl);
    [firstNameEl, lastNameEl, ageEl, sexEl, langEl,
     document.getElementById("emailSignup"),
     document.getElementById("passwordSignup")
    ].forEach(hide);

    hide(logoutBtn);
    showInline(loginBtn);
    showInline(signupBtn);

    setText(statusEl, "Logged out");
    setText(authStatusEl, "Not signed in");
  }

  try {
    const savedLang = localStorage.getItem("lastPreferredLang");
    if (savedLang) {
      currentLang = savedLang;
      setStatus(voiceEnabled ? `Listening… (${currentLang})` : "Voice off");
    }
  } catch {}
  const langSelOnce = document.getElementById("lang") || document.getElementById("language");
  langSelOnce?.addEventListener("change", () => {
    try { localStorage.setItem("lastPreferredLang", langSelOnce.value || "en-US"); } catch {}
  }, { once: true });

  loginBtn?.addEventListener("click", async (e) => {
    e.preventDefault();

    const loginFields  = document.getElementById("login-form") || document.getElementById("loginFields");
    const signupFields = document.getElementById("signupFields");
    const emailEl = document.getElementById("email");
    const passEl  = document.getElementById("password");

    if (auth.currentUser) {
      updateUIForSignedIn(auth.currentUser);
      if (!listening) { try { await startFlow(); } catch {} }
      return;
    }
    if (!isVisible(loginFields)) {
      loginFields && (loginFields.style.display = "flex");
      signupFields && (signupFields.style.display = "none");
      authStatusEl && (authStatusEl.textContent = "Please sign in");
      showInline(emailEl);
      showInline(passEl);
      emailEl?.focus();
      return;
    }

    const email = emailEl?.value?.trim();
    const pass  = passEl?.value?.trim();

    if (!email) { emailEl?.focus(); return; }
    if (!pass)  { passEl?.focus();  return; }

    try {
      await signInWithEmailAndPassword(auth, email, pass);
    } catch (e) {
      const code = e?.code || "";
      if (code === "auth/user-not-found") {
        alert("No account found for this email. Please sign up.");
        loginFields  && (loginFields.style.display  = "none");
        signupFields && (signupFields.style.display = "flex");
        authStatusEl && (authStatusEl.textContent   = "Create your account");
      } else if (code === "auth/wrong-password") {
        alert("Incorrect password. Please try again.");
        passEl?.focus();
      } else if (code === "auth/invalid-email") {
        alert("Please enter a valid email address.");
        emailEl?.focus();
      } else {
        alert("Login failed: " + e.message);
      }
    }
  });

  signupBtn?.addEventListener("click", () => {
    unhideSignupInputs();
    const el = document.getElementById("authStatus");
    el && (el.textContent = "Create your account");
  });

  document.getElementById("enterLogin")?.addEventListener("click", async () => {
    const email = document.getElementById("email")?.value?.trim();
    const pass  = document.getElementById("password")?.value?.trim();
    if (!email || !pass) {
      alert("Please enter both email and password");
      unhideLoginInputs();
      return;
    }
    try {
      await signInWithEmailAndPassword(auth, email, pass);
    } catch (e) {
      const code = e?.code || "";
      if (code === "auth/user-not-found") {
        alert("No account found for this email. Please sign up.");
        unhideSignupInputs();
        const el = document.getElementById("authStatus");
        el && (el.textContent = "Create your account");
      } else if (code === "auth/wrong-password") {
        alert("Incorrect password. Please try again.");
        unhideLoginInputs();
      } else if (code === "auth/invalid-email") {
        alert("Please enter a valid email address.");
        unhideLoginInputs();
      } else {
        alert("Login failed: " + e.message);
        unhideLoginInputs();
      }
    }
  });

  const _loginForm = document.getElementById("login-form");
  if (_loginForm) {
    _loginForm.addEventListener("submit", async (e) => {
      e.preventDefault();

      const email = document.getElementById("email")?.value?.trim();
      const pass  = document.getElementById("password")?.value?.trim();
      if (!email || !pass) {
        const lf = document.getElementById("login-form") || document.getElementById("loginFields");
        if (lf) lf.style.display = "flex";
        document.getElementById("email")?.focus();
        return;
      }

      try {
        await signInWithEmailAndPassword(auth, email, pass);
      } catch (e2) {
        const code = e2?.code || "";
        if (code === "auth/user-not-found") {
          alert("No account found for this email. Please sign up.");
          const lf = document.getElementById("login-form") || document.getElementById("loginFields");
          const sf = document.getElementById("signupFields");
          if (lf) lf.style.display = "none";
          if (sf) sf.style.display = "flex";
        } else if (code === "auth/wrong-password") {
          alert("Incorrect password. Please try again.");
          document.getElementById("password")?.focus();
        } else if (code === "auth/invalid-email") {
          alert("Please enter a valid email address.");
          document.getElementById("email")?.focus();
        } else {
          alert("Login failed: " + (e2?.message || e2));
        }
      }
    });
  }

  document.getElementById("enterSignup")?.addEventListener("click", async () => {
    const email = document.getElementById("emailSignup")?.value?.trim();
    const pass  = document.getElementById("passwordSignup")?.value?.trim();
    const firstName = firstNameEl?.value?.trim();
    const lastName  = lastNameEl?.value?.trim();
    const age  = ageEl?.value?.trim();
    const sex  = sexEl?.value;
    const lang = langEl?.value;

    if (!email || !pass || !firstName || !age || !lang) {
      alert("Please fill out all required fields.");
      unhideSignupInputs();
      return;
    }

    try {
      const cred = await createUserWithEmailAndPassword(auth, email, pass);
      await setDoc(doc(db, "users", cred.user.uid), {
        firstName, lastName, age: parseInt(age, 10), sex, lang
      });
      alert("✅ Signup successful! Welcome to Sunny.");
    } catch (e) {
      alert("Signup failed: " + e.message);
      unhideSignupInputs();
    }
  });

  logoutBtn?.addEventListener("click", async () => {
    try {
      try { stopFlow(); } catch {}
      await signOut(auth);
      updateUIForSignedOut();
    } catch (e) {
      alert("Logout failed: " + e.message);
    }
  });

  if (!auth.currentUser) {
    updateUIForSignedOut();
    currentAge = Number(ageEl?.value || 18);
    applyModeUI();
  }

  // Inject compact mobile UI
  injectMobileUIOnce();
});

// Keep mobile UI consistent across rotations
MOBILE_MQ.addEventListener?.("change", ()=>{
  if (MOBILE_MQ.matches) injectMobileUIOnce();
});

/* ==================
   B24. Final status
   ================== */

setStatus("Idle");