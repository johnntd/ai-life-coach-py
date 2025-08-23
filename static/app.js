/*
static/app.js
Sunny – client app (kid/teen coach UI + fast SR + TTS handoff)
BASELINE-PRESERVING: All IDs, handlers, and previously working logic are retained.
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
*/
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

// ==== PATCH[ADD_MODE_BUTTON_REFS] START ====
// CHANGE: Only wire Study / Interpreter / Tutor, plus global Voice toggle.
const studyBtn       = document.getElementById("studyBtn");
const interpreterBtn = document.getElementById("interpreterBtn");
const tutorBtn       = document.getElementById("tutorBtn");
const voiceBtn       = document.getElementById("voiceBtn");          // NEW
// ==== PATCH[ADD_MODE_BUTTON_REFS] END ====

// ==== PATCH[BOARD_DOM_REFS] START ====
// CHANGE: references for Study Board & preview
const studyBoard       = document.getElementById("studyBoard");      // overlay board
const boardContent     = document.getElementById("boardContent");
const boardPreviewWrap = document.getElementById("boardPreviewWrap");
const boardPreview     = document.getElementById("boardPreview");
const avatarCanvas     = document.getElementById("avatarCanvas");
// ==== PATCH[BOARD_DOM_REFS] END ====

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
const ECHO_WINDOW_MS = 450; // was 1600

// ---------- Config ----------
const CONFIG = {
  SILENCE_HOLD : 350,
  MAX_UTT      : 5000,
  MIN_TALK     : 300,
  TIMESLICE    : 200,
  COOLDOWN_TTS : 700 // ==== PATCH[TTS_COOLDOWN_700] ====
};

const AUDIO_DEBUG = false;

// ---------- State ----------
let userProfile = {}; // persisted Firestore profile (includes memory fields when present)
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

// ==== INACTIVITY AUTO-PAUSE (2 min) ====
let lastUserAction = Date.now();

// Count real user gestures as “activity”
['click','keydown','touchstart','pointerdown','focus'].forEach(ev =>
  window.addEventListener(ev, () => { lastUserAction = Date.now(); }, { passive: true })
);

// When tab becomes visible again, reset the timer
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) lastUserAction = Date.now();
});

// Check every 15s; pause only if we’re actively “listening” and not speaking
const INACTIVITY_MS   = 2 * 60 * 1000;  // 2 minutes
const INACTIVITY_TICK = 15000;          // 15 seconds
setInterval(() => {
  if (listening && !talking && (Date.now() - lastUserAction) > INACTIVITY_MS) {
    stopFlow();
    setStatus("Paused for inactivity");
  }
}, INACTIVITY_TICK);

// ==== PATCH[MODE_STATE] START ====
// CHANGE: mode-aware UI + voice toggle defaults
let currentAge = Number(ageEl?.value || 18);
let voiceEnabled = true;          // global voice state (all modes)
let userToggledVoice = false;     // track manual override to not clobber later
// ==== PATCH[MODE_STATE] END ====
const MOBILE_MQ = window.matchMedia("(max-width: 520px)");
// === PATCH: AUDIO_INIT_IOS (WHAT: One-time WebAudio unlock on iOS; WHY: iOS blocks audio until a user gesture) ===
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
// --- Silence watchdog (global) ---
let silenceTimer = null;
const SILENCE_MS = 30000;                 // from 7000 → 30s
const MAX_NUDGES = 2;
let nudgesSent = 0;

function clearSilenceTimer() {
  if (silenceTimer) {
    clearTimeout(silenceTimer);
    silenceTimer = null;
  }
}

// replace startSilenceTimer():
async function startSilenceTimer() {
  clearSilenceTimer();
  if (!voiceEnabled) return;

  const { ms, max } = getSilenceProfile();

  silenceTimer = setTimeout(async () => {
    try {
      if (!listening || talking || document.hidden || nudgesSent >= max) return;

      // Tell the backend we're in proactive-kid-teaching flow
      const data = await callChat({
        user_text: "",
        include_seed: false,
        no_reply: true,
        source: "nudge_proactive"
      });

      const reply = (data.reply ?? data.text ?? "").trim();
      if (!reply) return;

      appendBubble("coach", reply);
      history.push({ sender: "coach", text: reply });
      lastCoach = reply;

      // Prefer JSON board if provided; otherwise mirror the teaching text
      if ((data.board && renderBoardFromJSON(data.board)) || shouldUpdateBoard("", reply)) {
        if (!data.board) renderBoardFromText(reply);
      }

      nudgesSent++;
      if (voiceEnabled) {
        await speakInChunks(reply);
        ensureSRStart(40);
      }
      // keep the proactive chain going
      startSilenceTimer();
    } catch {}
  }, ms);
}

// pause cost when tab not visible / leaving page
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
// ---------- Helpers ----------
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

// ==== PATCH[MODE_TOGGLE_HANDLERS] START ====
// CHANGE: Minimal toggle UX; no layout changes.

function updateBoardVisibility(){
  const onMobile = MOBILE_MQ.matches;
  if (onMobile) {
    showBoard(!!studyMode);
  } else {
    if (isChild())   showBoard(!!studyMode);
    else             showBoard(true);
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

// ==== PATCH[BOARD_HELPERS] START ====
// ==== SPELLING DETECTION + BIG BOARD RENDER ====
// ===== Ten-frame renderer =====================================================
function renderTenFrame(data = {}) {
  const { count = 0, second_count = 0, title } = data;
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

  // dots
  const putDot = (i, color) => {
    const r = Math.floor(i / cols);
    const c = i % cols;
    const cx = PAD + c*cw + cw/2;
    const cy = PAD + r*ch + ch/2;
    const circle = document.createElementNS(svgNS, "circle");
    circle.setAttribute("cx", cx);
    circle.setAttribute("cy", cy);
    circle.setAttribute("r", Math.min(cw, ch) * 0.22);
    circle.setAttribute("fill", color);
    svg.appendChild(circle);
  };

  const a = Math.max(0, Math.min(10, Number(count) || 0));
  const b = Math.max(0, Math.min(10 - a, Number(second_count) || 0));
  for (let i = 0; i < a; i++) putDot(i, "#90e0ef");     // first amount
  for (let i = a; i < a + b; i++) putDot(i, "#f8c555"); // second amount

  return svg;
}

// ===== Generic shapes scene (multi-part drawings & labels) ====================
function renderShapesScene(spec = {}) {
  const svgNS = "http://www.w3.org/2000/svg";
  const W = Number(spec.width ?? 420);
  const H = Number(spec.height ?? 240);
  const norm = (v, axis) => {
    const n = Number(v);
    return isFinite(n) ? (n <= 1 ? (axis === "x" ? W : H) * n : n) : 0;
  };

  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.style.width = "100%";
  svg.style.height = "auto";
  svg.style.background = spec.bg || "#0f1d46";
  svg.style.border = "1px solid #283056";
  svg.style.borderRadius = "8px";

  if (spec.grid) {
    const step = Number(spec.grid.step ?? 20);
    const color = spec.grid.color || "#18224f";
    for (let x = 0; x <= W; x += step) {
      const l = document.createElementNS(svgNS, "line");
      l.setAttribute("x1", x); l.setAttribute("x2", x);
      l.setAttribute("y1", 0); l.setAttribute("y2", H);
      l.setAttribute("stroke", color); l.setAttribute("stroke-width", "1");
      svg.appendChild(l);
    }
    for (let y = 0; y <= H; y += step) {
      const l = document.createElementNS(svgNS, "line");
      l.setAttribute("x1", 0); l.setAttribute("x2", W);
      l.setAttribute("y1", y); l.setAttribute("y2", y);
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
    return el;
  };

  for (const s of shapes) {
    const t = String(s.type || "").toLowerCase();
    let el = null;

    if (t === "circle") {
      el = document.createElementNS(svgNS, "circle");
      el.setAttribute("cx", norm(s.cx ?? s.x ?? 0.5, "x"));
      el.setAttribute("cy", norm(s.cy ?? s.y ?? 0.5, "y"));
      el.setAttribute("r",  norm(s.r  ?? s.radius ?? 40, "x"));
      styleEl(el, s);

    } else if (t === "ellipse") {
      el = document.createElementNS(svgNS, "ellipse");
      el.setAttribute("cx", norm(s.cx ?? 0.5, "x"));
      el.setAttribute("cy", norm(s.cy ?? 0.5, "y"));
      el.setAttribute("rx", norm(s.rx ?? 40, "x"));
      el.setAttribute("ry", norm(s.ry ?? 24, "y"));
      styleEl(el, s);

    } else if (t === "rect" || t === "rectangle" || t === "square") {
      el = document.createElementNS(svgNS, "rect");
      const w = norm(s.w ?? s.width  ?? 80, "x");
      const h = norm(s.h ?? s.height ?? 60, "y");
      let x   = norm(s.x ?? 0.5, "x");
      let y   = norm(s.y ?? 0.5, "y");
      if (s.anchor === "center") { x -= w/2; y -= h/2; }
      el.setAttribute("x", x); el.setAttribute("y", y);
      el.setAttribute("width", w); el.setAttribute("height", h);
      if (s.rx) el.setAttribute("rx", s.rx);
      styleEl(el, s);

    } else if (t === "line") {
      el = document.createElementNS(svgNS, "line");
      el.setAttribute("x1", norm(s.x1, "x")); el.setAttribute("y1", norm(s.y1, "y"));
      el.setAttribute("x2", norm(s.x2, "x")); el.setAttribute("y2", norm(s.y2, "y"));
      styleEl(el, s);

    } else if (t === "arc") {
      const cx = norm(s.cx ?? 0.5, "x"), cy = norm(s.cy ?? 0.5, "y");
      const r  = norm(s.r  ?? 40, "x");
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

    } else if (t === "path") {
      el = document.createElementNS(svgNS, "path");
      el.setAttribute("d", s.d || "");
      styleEl(el, s);

    } else if (t === "polygon" || t === "polyline") {
      el = document.createElementNS(svgNS, t);
      const pts = (s.points || []).map(p => `${norm(p[0], "x")},${norm(p[1], "y")}`).join(" ");
      el.setAttribute("points", pts);
      styleEl(el, s);
      if (t === "polyline" && !s.fill) el.setAttribute("fill", "none");

    } else if (t === "text" || t === "label") {
      el = document.createElementNS(svgNS, "text");
      el.setAttribute("x", norm(s.x ?? 0.5, "x"));
      el.setAttribute("y", norm(s.y ?? 0.5, "y"));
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
async function autoContinueGate(){
  if (!isChild() || !studyMode) return;
  if (gateAutoTries >= 2) return;        // prevent loops
  gateAutoTries++;

  try{
    const data = await callChat({
      user_text: "yes, please continue.",
      include_seed: false,
      source: "auto_yes_child"
    });

    const reply = (data.reply ?? data.text ?? "").trim();
    if (!reply) return;

    const didJSON = !!(data.board && renderBoardFromJSON(data.board));
    if (!didJSON) renderBoardFromText(reply);

    appendBubble("coach", reply);
    history.push({ sender: "coach", text: reply });
    lastCoach = reply;

    if (voiceEnabled) await speakInChunks(reply);
    startSilenceTimer();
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
// ----------------------------------------------------
function renderBoardFromJSON(board){
  if (!board || !boardContent) return false;
  try {
    const kind  = String(board.kind || "").toLowerCase();
    const data  = board.data || {};
    const items = board.items || [];

    boardContent.innerHTML = "";

    // optional title
    const title = board.title || data.title;
    if (title) {
      const t = document.createElement("div");
      t.style.fontWeight = "600";
      t.style.margin = "0 0 8px";
      t.textContent = String(title);
      boardContent.appendChild(t);
    }

    if (kind === "shapes" || kind === "scene" || (Array.isArray(data.shapes) && data.shapes.length)) {
      boardContent.appendChild(renderShapesScene(data));
      return true;
    }

    if (kind === "ten_frame") {
      boardContent.appendChild(renderTenFrame(data));
      return true;
    }

    if (kind === "number_line") {
      const spec = {
        min:  Number(data.min ?? 0),
        max:  Number(data.max ?? 10),
        tick: Number(data.tick ?? 1),
        path: Array.isArray(data.path) ? data.path : [],
      };
      const svg = renderNumberLineSVG(spec);
      if (svg) boardContent.appendChild(svg);
      return true;
    }

    if (kind === "spelling" && (data.word || data.letters)) {
      const word = (data.word || (data.letters || []).join("") || "").toUpperCase();
      const letters = (data.letters || word.split("")).map(x => String(x).toUpperCase());
      boardContent.appendChild(renderSpellingBoard({ word, letters }));
      return true;
    }

    if (kind === "formula" && data.latex) {
      renderMathToBoard("$$" + data.latex + "$$");
      return true;
    }

    if (kind === "math_steps") {
      const ol = document.createElement("ol");
      ol.style.margin = "0"; ol.style.paddingLeft = "18px";
      (data.steps || items || []).forEach(s => { const li=document.createElement("li"); li.textContent=String(s); ol.appendChild(li); });
      boardContent.appendChild(ol);
      if (board.number_line) {
        const svg = renderNumberLineSVG(board.number_line);
        if (svg) boardContent.appendChild(document.createElement("div")).appendChild(svg);
      }
      return true;
    }

    if (kind === "poem") {
      boardContent.appendChild(renderPoem((items && items.join("\n")) || data.text || ""));
      return true;
    }

    if (kind === "list") {
      const ul = document.createElement("ul");
      ul.style.margin = "0"; ul.style.paddingLeft = "18px";
      items.forEach(s => { const li=document.createElement("li"); li.textContent=String(s); ul.appendChild(li); });
      boardContent.appendChild(ul);
      return true;
    }

    // Fallback: show JSON as formatted text (debug)
    const pre = document.createElement("pre");
    pre.textContent = JSON.stringify(board, null, 2);
    boardContent.appendChild(pre);
    return true;

  } catch (e) {
    console.warn("[board] JSON render failed:", e);
    return false;
  }
}
//-----------------------------------------------------------------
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
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", "0 0 1000 260");
  svg.classList.add("spell-trace");

  // Ruled lines (top/mid/baseline)
  const linesY = [70, 120, 170];
  linesY.forEach((y, i) => {
    const ln = document.createElementNS(svgNS, "line");
    ln.setAttribute("x1", "40"); ln.setAttribute("x2", "960");
    ln.setAttribute("y1", y);    ln.setAttribute("y2", y);
    ln.setAttribute("stroke", i === 2 ? "#90e0ef" : "#283056");
    ln.setAttribute("stroke-width", i === 2 ? "3" : "2");
    if (i === 1) ln.setAttribute("stroke-dasharray", "6 6");
    svg.appendChild(ln);
  });

  // Filled text (under)
  const fill = document.createElementNS(svgNS, "text");
  fill.setAttribute("x","500"); fill.setAttribute("y","165");
  fill.setAttribute("text-anchor","middle");
  fill.setAttribute("dominant-baseline","middle");
  fill.setAttribute("font-size","180");
  fill.setAttribute("font-family","system-ui, -apple-system, Segoe UI, Roboto, sans-serif");
  fill.setAttribute("fill","#0b1231"); // board-ish fill
  fill.style.letterSpacing = "14px";
  fill.textContent = word;
  svg.appendChild(fill);

  // Stroke outline (over)
  const outline = document.createElementNS(svgNS, "text");
  outline.setAttribute("x","500"); outline.setAttribute("y","165");
  outline.setAttribute("text-anchor","middle");
  outline.setAttribute("dominant-baseline","middle");
  outline.setAttribute("font-size","180");
  outline.setAttribute("font-family","system-ui, -apple-system, Segoe UI, Roboto, sans-serif");
  outline.setAttribute("fill","none");
  outline.setAttribute("stroke","var(--border)");
  outline.setAttribute("stroke-width","6");
  outline.setAttribute("paint-order","stroke");
  outline.style.letterSpacing = "14px";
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
function showBoard(on){
  if (!studyBoard) return;
  studyBoard.hidden = !on; // show when true, hide when false
}

function showAvatar(on){
  if (!avatarCanvas) return;
  avatarCanvas.style.display = on ? "block" : "none";
}

function renderBoardFromText(text){
  if (!boardContent) return;
  const s = (text || "").trim();
  if (!s) return;

  // Pictures (also hides preview if none)
  const img = parseImageFromText(s);
  setBoardImageFromURL(img);

  // Math / LaTeX
  if (containsMath(s)) {
    renderMathToBoard(s);
    return;
  }

  // Shapes / simple drawings
  const shape = parseShapeInstruction(s);
  if (shape) {
    boardContent.innerHTML = "";
    boardContent.appendChild(renderShapeSVG(shape));
    return;
  }

  // Spelling (big board)
  const spell = parseSpellingFromText(s);
  if (spell) {
    boardContent.innerHTML = "";
    boardContent.appendChild(renderSpellingBoard(spell));
    return;
  }

  // Poem / verse
  if (looksLikePoem(s)) {
    boardContent.innerHTML = "";
    boardContent.appendChild(renderPoem(s));
    return;
  }

  // Fallbacks:
  // (A) Preserve multi-line structure if present
  if (/\n/.test(s)) {
    const pre = document.createElement("pre");
    pre.style.margin = "0";
    pre.style.whiteSpace = "pre-wrap";
    pre.textContent = s;
    boardContent.innerHTML = "";
    boardContent.appendChild(pre);
    return;
  }
  // (B) Bullet steps (sentences)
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
// ==== PATCH[BOARD_HELPERS] END ====
// ==== TEACHING RENDERERS (images, math, shapes, poems) ====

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

// ==== PATCH[MODE_APPLY] START ====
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
    if (studyBtn) {
    studyBtn.textContent = "Study: ON";
    studyBtn.setAttribute("aria-pressed", "true");
    }
  } else if (isTeen()){
    studyMode = true;
    showBoard(true);
  } else {
    studyMode = true;
    showBoard(true);      // ADULT board ON by default (desktop)
  }
}

function applyModeUI(){
  initDefaultsForAge(currentAge);
  updateBoardVisibility();
}
// ==== PATCH[MODE_APPLY] END ====

// ---------- File/Camera helpers ----------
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
  lastUserAction = Date.now();   // add this line
  const form = new FormData();
  form.append("file", file);
  const uid = auth.currentUser?.uid || "";
  const name = `${firstNameEl?.value || ""} ${lastNameEl?.value || ""}`.trim() || "Friend";
  const age  = Number(ageEl?.value || 18);
  const mode = age < 13 ? "child" : age < 18 ? "teen" : "adult";
  form.append("uid", uid);
  form.append("name", name);
  form.append("age", age);
  form.append("mode", mode);
  form.append("prompt", userPrompt);
  form.append("lang", currentLang);

  setBoardPreviewFromFile(file);  // NEW: preview on board

  setStatus("Analyzing…");
  try {
    const res = await fetch("/analyze", { method: "POST", body: form });
    if (!res.ok) throw new Error(await res.text());
    const data = await res.json();
    const reply = (data.text || "I’ve received the file.").trim();
    appendBubble("coach", reply);
    history.push({ sender: "coach", text: reply });
    lastCoach = reply;

    // ✅ prefer JSON board from backend
    if ((data.board && renderBoardFromJSON(data.board)) ||
        shouldUpdateBoard(userPrompt, reply)) {
     if (!data.board) renderBoardFromText(reply); // fallback
    }

    if (voiceEnabled){
      await speakInChunks(reply);
      setStatus("Listening…");
      startSilenceTimer();
    } else {
      setStatus("Voice off");
    }
  } catch (e) {
    console.error(e);
    appendBubble("coach", "I couldn't analyze that file right now.");
    setStatus("Ready");
  }
}

// ==== PATCH[BOARD_HEURISTICS] START ====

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
  if (interpreterMode) return true;
  // 👶 Always mirror to the board for young kids in Study mode
  if (isChild() && studyMode) return true;
  return looksLikeTeachingText(userText) || looksLikeTeachingText(reply);
}

// ==== PATCH[BOARD_HEURISTICS] END ====

// ---------- Backend calls ----------
async function callChat({ user_text = "", include_seed = false, no_reply = false, source } = {}) {
  const user = auth.currentUser;

  const name = `${firstNameEl?.value || ""} ${lastNameEl?.value || ""}`.trim() || "Emily";
  const age = Number(ageEl?.value || 5);
  const mode = age < 13 ? "child" : age < 18 ? "teen" : "adult";
  const sex  = (sexEl?.value || "").trim() || "unknown";

  // NEW: proactive objective + flags for young learners in Study mode
  const proactive = age <= 7 && studyMode;
  const objective = proactive
    ? "Proactive, step-by-step teaching for a 4–6 year old. Do NOT wait for verbal confirmation; keep going with tiny steps, visuals, and board-friendly content."
    : "gentle warm-up assessment";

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

    // NEW: explicit intents the backend can key off
    proactive_teach: proactive,
    no_wait_confirm: proactive,

    // --- memory carried by the client (no extra server reads)
    memory: userProfile.memory_summary || "",
    goals:  userProfile.goals || [],
    prefs:  userProfile.prefs || {}
  };

  const res = await fetch("/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) throw new Error("chat failed");
  return res.json();
}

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

// ==== PATCH[FN.viTranscribeFallback] START ====
// RECORD ~1.6s of mic audio and send to /transcribe; returns true if it handled a message.
// Multi-lingual: uses currentLang (vi/es/zh/ja/ko/…).
async function viTranscribeFallback(ms = 1600) {
  try {
    // Global backoff if server recently failed
    if (viTranscribeFallback._downUntil && Date.now() < viTranscribeFallback._downUntil) {
      return false;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return false;

    // Avoid cutting off TTS on platforms that reroute audio when mic opens
    if (USE_WEB_AUDIO_TTS) {
      const start = Date.now();
      while ((talking || (audioEl && !audioEl.paused)) && Date.now() - start < 2500) {
        await new Promise(r => setTimeout(r, 60));
      }
    }

    const pickType = () => {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported?.("audio/webm")) return "audio/webm";
      if (window.MediaRecorder && MediaRecorder.isTypeSupported?.("audio/mp4"))  return "audio/mp4";
      return "audio/webm";
    };

    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mimeType = pickType();
    const rec = new MediaRecorder(stream, { mimeType });
    const chunks = [];
    const stopTracks = () => stream.getTracks().forEach(t => { try { t.stop(); } catch{} });

    await new Promise((resolve) => {
      rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
      rec.onstop = resolve;
      rec.start();
      setTimeout(() => { try { rec.stop(); } catch {} }, Math.max(600, ms|0));
    });

    const blob = new Blob(chunks, { type: mimeType });
    const fd = new FormData();
    fd.append("file", blob, mimeType === "audio/webm" ? "speech.webm" : "speech.mp4");
    fd.append("lang", String(currentLang || "en-US"));

    const res  = await fetch("/transcribe", { method: "POST", body: fd });
    const okHTTP = res.ok;
    const data = await res.json().catch(() => ({}));
    stopTracks();

    // Backoff for server errors to avoid loops & cutoffs
    if (!okHTTP || !data || data.ok === false) {
      viTranscribeFallback._downUntil = Date.now() + 60_000; // 60s backoff
      console.warn("STT fallback disabled for 60s:", data && data.detail);
      return false;
    }

    const txt = (data.text || "").trim();
    if (!txt) return false;

    boardPinned = false;
    appendBubble("you", txt);
    history.push({ sender: "you", text: txt });

    if (typeof interpreterMode !== "undefined" && interpreterMode) {
      cycleSRSoon(40);
      await sendInterpreterChunk(txt, /*isFinal=*/true);
      return true;
    }
    cycleSRSoon(40);
    await chatTurn(txt);
    return true;
  } catch (e) {
    console.warn("viTranscribeFallback:", e);
    return false;
  }
}
// ==== PATCH[FN.viTranscribeFallback] END ====

function detectVietnamese(text) {
  if (/[ạảãáàâấầẩẫậăắằẳẵặđêếềểễệôốồổỗộơớờởỡợưứừửữự]/i.test(text)) return true;
  const t = (text || "").toLowerCase();
  return /\b(xin chao|cam on|vui long|khong|duoc|anh|chi|em|toi|ban|bai|hoc|gia su|bai tap)\b/.test(t);
}
let ttsToken = 0;          // increments on each new playback
let ttsController = null;
let ttsUrl = null;
// ==== PATCH[FN.cancelSpeech] START ====
function cancelSpeech() {
  try {
    // 1) Cancel Web Speech (if active)
    if (typeof window !== "undefined" && window.speechSynthesis) {
      try { window.speechSynthesis.cancel(); } catch (_) {}
    }

    // 2) Clean up <audio id="ttsAudio"> safely
    const a = document.getElementById("ttsAudio");
    if (a) {
      // capture current blob URL (if any) BEFORE detaching
      const oldSrc = (a.getAttribute("src") || "").trim();

      try { a.pause(); } catch (_) {}
      try { a.currentTime = 0; } catch (_) {}

      // Detach sources so the browser stops fetching
      try { a.removeAttribute("src"); } catch (_) {}
      try { a.srcObject = null; } catch (_) {}
      try { a.load(); } catch (_) {}

      // After detaching, it's now safe to revoke the blob URL
      if (oldSrc && oldSrc.startsWith("blob:")) {
        try { URL.revokeObjectURL(oldSrc); } catch (_) {}
      }
    }
  } catch (e) {
    // Never throw from a cancel path
    console.warn("cancelSpeech():", e);
  }
}
// ==== PATCH[FN.cancelSpeech] END ====
// Replace your speakWeb with this async version
// Drop-in replacement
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
    talking = true;
    if (USE_WEB_AUDIO_TTS) stopSR();                 // iOS: hard pause SR while speaking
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

// ===== WebAudio TTS path for iOS (prevents route flipping) =====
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

// Mirror the <audio> play/ended hooks so SR stays coordinated for WebAudio path (iOS only)
function beginTTS() {
  talking = true;
  stopSR();
  ttsStartedAt = Date.now(); // for desktop echo heuristics symmetry
}
function finishTTS() {
  talking = false;
  ttsEndedAt = Date.now();  
  cooldown = true;
  const cd = getTTSCooldown();
  setTimeout(() => { cooldown = false; }, cd);
  ensureSRStart(0);                                    // ✅ try immediately
}

// ==== PATCH[FN.speakInChunks] START ====
// Serialize TTS; expose current chunk + chunk start time; respect preempt flag.
async function speakInChunks(text, opts = {}) {
  if (!voiceEnabled) return;
  const { preempt = false, enqueue = true } = opts;

  if (!window.__ttsChain) window.__ttsChain = Promise.resolve();

  if (preempt) {
    window.__ttsPreemptFlag = true;
    try { cancelSpeech && cancelSpeech(); } catch {}
    window.__ttsChain = Promise.resolve();
  }

  const job = async () => {
    if (!text) return;
    window.__ttsPreemptFlag = false;

    const pieces = chunkTextForTTS(text);
    try {
      window.talking = true;
      // stamp TTS start if not already
      if (!window.ttsStartedAt || (window.ttsEndedAt && window.ttsEndedAt > window.ttsStartedAt)) {
        window.ttsStartedAt = Date.now();
      }
      for (const piece of pieces) {
        if (!voiceEnabled || window.__ttsPreemptFlag) break;
        // expose current chunk & its start time for echo masking
        window.__ttsCurrentPiece = String(piece || "");
        window.__ttsChunkBeganAt = Date.now();

        await speakSmart(piece);                 // resolves on 'ended' or stop()

        // clear per-chunk tag and refresh endedAt
        window.__ttsCurrentPiece = "";
        window.ttsEndedAt = Date.now();
        if (window.__ttsPreemptFlag) break;
      }
    } finally {
      window.talking = false;
      window.__ttsCurrentPiece = "";
      window.ttsEndedAt = Date.now();
    }
  };

  window.__ttsChain = window.__ttsChain.then(job).catch(e => {
    console.warn("TTS chain job failed:", e);
  });
  return window.__ttsChain;
}
// ==== PATCH[FN.speakInChunks] END ====

// ==== PATCH[FN.normalizeDigitsForCounting] START ====
// Splits fused digits ("43"→"4 3") and maps number-words/characters → digits
// across English, Vietnamese, Spanish, Japanese, Korean, and Chinese.
// Activates ONLY when the last coach prompt clearly asks for counting.
function normalizeDigitsForCounting(text, lastCoach) {
  try {
    if (!text) return text;

    const stripAcc = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const lcCoach = String(lastCoach || "").toLowerCase();
    const coachNoAcc = stripAcc(lcCoach);

    // Detect counting prompts in multiple languages
    const isCountingPrompt =
      // English
      /\bcount\b/.test(lcCoach) || /\bcount back\b/.test(lcCoach) || /\bfrom\s+\d+\s+to\s+\d+\b/.test(lcCoach) ||
      // Vietnamese (accent-insensitive)
      /\bdem\b/.test(coachNoAcc) || /dem nguoc/.test(coachNoAcc) || /dem tu/.test(coachNoAcc) || /\btu\s+\d+\s+den\s+\d+\b/.test(coachNoAcc) ||
      // Spanish (accent-insensitive)
      /cuenta/.test(coachNoAcc) || /cuenta atras/.test(coachNoAcc) || /cuenta regresiva/.test(coachNoAcc) || /de\s+\d+\s+a\s+\d+/.test(coachNoAcc) ||
      // Japanese
      /数えて/.test(lcCoach) || /逆に数えて/.test(lcCoach) || /\d+から\d+まで/.test(lcCoach) ||
      // Korean
      /세어/.test(lcCoach) || /거꾸로\s*세/.test(lcCoach) || /\d+\s*부터\s*\d+\s*까지/.test(lcCoach) ||
      // Chinese
      /数数/.test(lcCoach) || /倒数/.test(lcCoach) || /从\d+到\d+/.test(lcCoach) || /請從|请从/.test(lcCoach);

    if (!isCountingPrompt) return text;

    // Start with the raw text; preserve CJK; normalize punctuation spacing
    let s = String(text).trim();

    // 1) Map CJK numerals directly → digits
    s = s
      // Chinese/Japanese Kanji numerals
      .replace(/[〇零]/g, " 0 ")
      .replace(/[一壱]/g, " 1 ")
      .replace(/[二两]/g, " 2 ")
      .replace(/三/g, " 3 ")
      .replace(/四/g, " 4 ")
      .replace(/五/g, " 5 ")
      .replace(/六/g, " 6 ")
      .replace(/七/g, " 7 ")
      .replace(/八/g, " 8 ")
      .replace(/九/g, " 9 ")
      // Japanese kana
      .replace(/(れい|ゼロ)/g, " 0 ")
      .replace(/(いち)/g, " 1 ")
      .replace(/(に)/g, " 2 ")
      .replace(/(さん)/g, " 3 ")
      .replace(/(よん|し)/g, " 4 ")
      .replace(/(ご)/g, " 5 ")
      .replace(/(ろく)/g, " 6 ")
      .replace(/(なな|しち)/g, " 7 ")
      .replace(/(はち)/g, " 8 ")
      .replace(/(きゅう|きゅー)/g, " 9 ")
      // Korean (Sino-Korean)
      .replace(/(영|공)/g, " 0 ")
      .replace(/일/g, " 1 ")
      .replace(/이/g, " 2 ")
      .replace(/삼/g, " 3 ")
      .replace(/사/g, " 4 ")
      .replace(/오/g, " 5 ")
      .replace(/육/g, " 6 ")
      .replace(/칠/g, " 7 ")
      .replace(/팔/g, " 8 ")
      .replace(/구/g, " 9 ")
      // Cleanup punctuation
      .replace(/[.,，。、]/g, " ");

    // 2) Map Latin words (EN/VI/ES + some JA romaji) → digits
    //    Use accent-stripped lower-case for stable matching.
    let lowerNoAcc = stripAcc(s.toLowerCase()).replace(/\s+/g, " ").trim();
    const map = {
      // English
      "zero": "0", "oh": "0",
      "one": "1", "two": "2", "too": "2", "to": "2", "three": "3",
      "four": "4", "for": "4", "five": "5", "six": "6", "seven": "7",
      "eight": "8", "nine": "9",
      // Vietnamese (accent-insensitive forms)
      "khong": "0", "mot": "1", "hai": "2", "ba": "3", "bon": "4", "tu": "4",
      "nam": "5", "lam": "5", "sau": "6", "bay": "7", "tam": "8", "chin": "9",
      // Spanish
      "cero": "0", "uno": "1", "dos": "2", "tres": "3", "cuatro": "4",
      "cinco": "5", "seis": "6", "siete": "7", "ocho": "8", "nueve": "9",
      // Japanese romaji (common)
      "rei": "0", "zero": "0", "ichi": "1", "ni": "2", "san": "3", "yon": "4", "shi": "4",
      "go": "5", "roku": "6", "nana": "7", "shichi": "7", "hachi": "8", "kyuu": "9", "kyu": "9",
    };

    // Replace standalone Latin words using the map
    lowerNoAcc = lowerNoAcc.replace(/\b([a-z]+)\b/g, (m) => (map[m] ?? m));
    // Merge digits we just produced with any digits we already had
    s = (s + " " + lowerNoAcc).replace(/[^\d\s]/g, " ").replace(/\s+/g, " ").trim();

    // 3) If result is only digits (possibly fused), space them out
    const condensed = s.replace(/\s/g, "");
    if (/^\d{2,6}$/.test(condensed) && !/\s/.test(s)) {
      s = condensed.split("").join(" ");
    }

    // Keep a short, clean sequence of up to 5 digits with spaces
    const m = s.match(/\d(?:\s+\d){0,5}/);
    return m ? m[0].trim() : text;
  } catch {
    return text;
  }
}
// ==== PATCH[FN.normalizeDigitsForCounting] END ====

// ==== PATCH[FN.applyLangLatencyTuning] START ====
// CHANGE: Snappier VI tuning to reduce end-of-utterance delay.
function applyLangLatencyTuning(lang) {
  try {
    if (!applyLangLatencyTuning._base) {
      applyLangLatencyTuning._base = {
        SILENCE_HOLD : CONFIG.SILENCE_HOLD,
        TIMESLICE    : CONFIG.TIMESLICE,
        COOLDOWN_TTS : CONFIG.COOLDOWN_TTS
      };
    }
    const base = applyLangLatencyTuning._base;
    const isVi = /^vi/i.test(String(lang || ""));

    // Faster finals for Vietnamese; keep other langs at baseline
    CONFIG.SILENCE_HOLD = isVi ? 360 : base.SILENCE_HOLD;   // was 420
    CONFIG.TIMESLICE    = isVi ? 120 : base.TIMESLICE;      // was min(150, base)
    CONFIG.COOLDOWN_TTS = isVi ? 650 : base.COOLDOWN_TTS;   // keep SR resume snappy
  } catch (e) {
    console.warn("applyLangLatencyTuning:", e);
  }
}
// ==== PATCH[FN.applyLangLatencyTuning] END ====

// ==== PATCH[FN.chatTurn] START ====
async function chatTurn(userText){
  try {
    setStatus("Thinking…");

    // Normalize counting answers (EN + VI) based on last coach prompt
    const sendText = normalizeDigitsForCounting(userText, lastCoach);

    const data = await callChat({ user_text: sendText, include_seed: false });

    // Graceful handling if server returned an error envelope (e.g., openai_timeout)
    if (data && data.ok === false) {
      const code = (data.error || "server_error").toString();
      const detail = (data.detail || "").toString();
      const msg =
        code === "openai_timeout"
          ? "I’m having trouble reaching the AI right now (timeout). Let’s try again in a moment."
          : "Hmm, I ran into a hiccup. Please try again.";
      appendBubble("coach", msg + (detail ? ` (${detail})` : ""));
      setStatus(voiceEnabled ? `Listening… (${currentLang})` : "Voice off");
      if (voiceEnabled) {
        applyLangLatencyTuning(currentLang);
        ensureSRStart(140);
      }
      return;
    }

    // ── Memory merge (unchanged)
    if (data && data.memory_update) {
      const mu = data.memory_update;

      if (mu.memory_summary) {
        userProfile.memory_summary = mu.memory_summary;
      }
      if (mu.goals_add && mu.goals_add.length) {
        const existing = new Set((userProfile.goals || []).map(String));
        mu.goals_add.forEach(g => existing.add(String(g)));
        userProfile.goals = Array.from(existing).slice(0, 12);
      }
      if (mu.prefs) {
        userProfile.prefs = { ...(userProfile.prefs || {}), ...mu.prefs };
      }

      try {
        const uid = auth.currentUser?.uid;
        if (uid) {
          await setDoc(doc(db, "users", uid), {
            memory_summary: userProfile.memory_summary || "",
            goals: userProfile.goals || [],
            prefs: userProfile.prefs || {},
            lastMemoryUpdatedAt: Date.now()
          }, { merge: true });
        }
      } catch (e) {
        console.warn("Memory save failed (will try again next time):", e);
      }
    }

    // ── Envelope adapter
    const reply   = ((data && (data.reply ?? data.text)) || "").trim();
    const phase   = data?.phase ?? null;
    const intent  = data?.intent ?? null;
    const expect  = !!(data && (data.expect === true || data.expect === "true"));
    const board   = data?.board || null;

    // NEW: gated board flag from server; default true to preserve legacy behavior
    const wants = data?.wantsNewBoardFromReply;
    const wantsNew = (wants === undefined)
      ? true
      : (wants === true || wants === "true" || wants === 1 || wants === "1");

    // Possible server-provided profile (age/mode) for board heuristics
    const profAge  = data?.profile?.age;
    const profMode = data?.profile?.mode;

    // Language switch (applies before SR resume)
    const serverLang = data?.lang;
    if (serverLang && serverLang !== currentLang) {
      currentLang = serverLang;
      applyLangLatencyTuning(currentLang);
    }

    modelEl.textContent = `Model: ${data?.model_used || data?.model || "?"}`;

    // awaiting flag if server expects an answer
    if (typeof setAwaitingResponse === "function") {
      setAwaitingResponse(expect);
    } else {
      window.isAwaitingResponse = expect;
    }

    // 🧱 1) Chat bubble first
    if (reply) {
      appendBubble("coach", reply);
      history.push({ sender: "coach", text: reply, phase, intent });
      lastCoach = reply;
    } else {
      appendBubble("coach", "Sorry, I didn’t get a reply.");
    }

    // Compute shouldUpdateBoard using whatever signature exists (2-arg legacy or 3-arg newer)
    let should = false;
    try {
      if (typeof shouldUpdateBoard === "function") {
        if (shouldUpdateBoard.length >= 3) {
          // newer signature: (reply, age, mode)
          should = !!shouldUpdateBoard(reply, profAge, profMode);
        } else if (shouldUpdateBoard.length === 2) {
          // legacy: (userText, reply)
          should = !!shouldUpdateBoard(userText, reply);
        } else {
          // minimal: (reply)
          should = !!shouldUpdateBoard(reply);
        }
      }
    } catch (e) {
      console.warn("shouldUpdateBoard error:", e);
      should = false;
    }

    // Gating per v5.3: Update only when wantsNewBoardFromReply && shouldUpdateBoard(...)
    const mayUpdateBoard = wantsNew && should;

    // 🧱 2) Board (JSON wins) — gated
    let didJSONBoard = false;
    if (mayUpdateBoard && board) {
      didJSONBoard = !!renderBoardFromJSON(board);
      if (didJSONBoard) boardPinned = true;
    }

    if (!didJSONBoard && mayUpdateBoard && reply) {
      renderBoardFromText(reply);
      boardPinned = true;   // keep until the user acts
    }

    // 🧱 3) Finally TTS + SR resume
    if (reply) {
      cancelSpeech();
      if (voiceEnabled) {
        await speakInChunks(reply);
        applyLangLatencyTuning(currentLang);
        ensureSRStart(40);
        startSilenceTimer();
      }
    }

    if (isChild() && studyMode && isGatekeepingPrompt(reply)) {
      setTimeout(autoContinueGate, 1200);
    }

    setStatus(voiceEnabled ? `Listening… (${currentLang})` : "Voice off");
  } catch (err) {
    console.error(err);
    appendBubble("coach", "Network hiccup. Let's try again?");
    setStatus(voiceEnabled ? `Listening… (${currentLang})` : "Voice off");
    if (voiceEnabled) {
      applyLangLatencyTuning(currentLang);
      ensureSRStart(140);
    }
  }
}
// ==== PATCH[FN.chatTurn] END ====

// ==================================================================
// ROBUST SpeechRecognition with debounced start + clean state machine
// ==================================================================
const SRCls = window.SpeechRecognition || window.webkitSpeechRecognition;
let recognizer      = null;
let srRunning       = false;
let srStarting      = false;
let srStartTimer    = null;
let srKeepAlive     = null;
let srLastHeardAt   = 0;
// ==== LIVE INTERPRETER (throttled interims) ====
let interpDebounce = null;
let interpPending  = "";
const INTERIM_THROTTLE_MS = 450;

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

// ==== PATCH[FN.duckTTS] START ====
// Softly duck/restore TTS volume to reduce self-echo (desktop only).
function duckTTS(active) {
  try {
    if (IS_IOS) return; // iOS stays half-duplex
    // WebAudio path: use a GainNode if you have one; else fallback to <audio>.volume
    if (window.__ttsGainNode && typeof window.__ttsGainNode.gain?.setTargetAtTime === "function") {
      const ctx = window.__audioCtx;
      const g = window.__ttsGainNode.gain;
      const target = active ? 0.35 : 1.0;
      const t = ctx?.currentTime || 0;
      g.setTargetAtTime(target, t, 0.03);
    } else if (window.audioEl) {
      window.audioEl.volume = active ? 0.35 : 1.0;
    }
  } catch {}
}
// ==== PATCH[FN.duckTTS] END ====
// ==== PATCH[BUGFIX.ducking_uses_local_interim] START ====
// Desktop: softly duck TTS while *interims* flow (never cancel on interims)
(function DUCKING_SAFE() {
  if (IS_IOS) return; // iOS stays half-duplex
  const ttsActive = talking || (audioEl && !audioEl.paused);

  // Guard against builds where interimTxt isn't in scope
  let interimStr = "";
  try {
    interimStr = (typeof interimTxt === "string" ? interimTxt : "");
  } catch {}
  interimStr = (interimStr || "").trim();

  if (!window.__duckTimer) window.__duckTimer = null;

  if (ttsActive && interimStr) {
    duckTTS(true);
    clearTimeout(window.__duckTimer);
    window.__duckTimer = setTimeout(() => duckTTS(false), 450);
  } else if (!ttsActive) {
    duckTTS(false);
    clearTimeout(window.__duckTimer);
    window.__duckTimer = null;
  }
})();
// ==== PATCH[BUGFIX.ducking_uses_local_interim] END ====

// 2) CANCEL TTS ONLY ON FINAL RESULTS (desktop), never on interims
// ==== PATCH[FN.realStartSR.desktop_final_only_cancel] START ====
// DESKTOP: cancel TTS only on clear human FINALs; auto "polite mode" if echo causes early finals.
(function FINAL_ONLY_CANCEL() {
  if (IS_IOS) return;                      // half-duplex on iOS
  const now = Date.now();

  // 0) Temporary polite mode: skip desktop cancel entirely while active
  if (window.__politeDesktopUntil && now < window.__politeDesktopUntil) return;

  const ttsActive = talking || (audioEl && !audioEl.paused);
  if (!ttsActive) return;

  const maybeFinal = (txt || "").trim();
  if (!maybeFinal) return;

  const sinceTTSStart = now - (ttsStartedAt || 0);
  const sinceChunk    = now - (window.__ttsChunkBeganAt || 0);

  // 1) Echo checks (overall + current chunk)
  const echoChunk   = looksLikeEcho(maybeFinal, window.__ttsCurrentPiece || "");
  const echoOverall = looksLikeEcho(maybeFinal, lastCoach || "");

  // 1a) If this looks like echo AND it's early in TTS, count it toward polite mode
  if ((echoChunk || echoOverall) && sinceTTSStart < 1800) {
    if (!window.__echoEarlyFinals) window.__echoEarlyFinals = [];
    // keep a short sliding window of timestamps (10s)
    window.__echoEarlyFinals = window.__echoEarlyFinals.filter(t => now - t < 10000);
    window.__echoEarlyFinals.push(now);

    // If we saw 2+ early echo finals within 10s, enable polite mode for 2 minutes
    if (window.__echoEarlyFinals.length >= 2) {
      window.__politeDesktopUntil = now + 120000; // 2 min
      if (AUDIO_DEBUG) console.log("[duplex] enabling polite mode (desktop) for 120s");
      window.__echoEarlyFinals = [];
    }
    return; // do NOT cancel on echo
  }

  // 2) Require human-ish content: 3+ letters (any script) OR 2+ digits OR ≥3 tokens
  const tokens = maybeFinal.split(/\s+/).filter(Boolean);
  const hasLetters = /\p{L}{3,}/u.test(maybeFinal);
  const hasNumbers = /\p{N}{2,}/u.test(maybeFinal);
  const likelyHuman = hasLetters || hasNumbers || tokens.length >= 3;
  if (!likelyHuman) return;

  // 3) Safety windows: not right at TTS start; not right after a new chunk begins
  if (sinceTTSStart < 1800) return;
  if (sinceChunk    < 350)  return;

  // 4) OK → cancel current TTS and prevent queued chunks from resuming
  window.__ttsPreemptFlag = true;
  try { cancelSpeech && cancelSpeech(); } catch {}
  duckTTS(false);                    // restore volume immediately
  window.ttsEndedAt = now;

  // success path: reset echo counter so we don't enter polite mode unnecessarily
  window.__echoEarlyFinals = [];
})();
// ==== PATCH[FN.realStartSR.desktop_final_only_cancel] END ====
// ==== PATCH[FN.realStartSR.desktop_duplex_final_only] END ====

// ==== PATCH[FN.looksLikeEcho] START ====
// Strong, multilingual echo check: diacritic-strip, token overlap, Dice bigrams, substring.
function looksLikeEcho(a, b) {
  try {
    if (!a || !b) return false;
    const norm = (s) => String(s || "")
      .toLowerCase()
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "")   // strip accents
      .replace(/[“”„«»"’'()\-–—,:;.!?…]/g, " ")           // light punctuation strip
      .replace(/\s+/g, " ")
      .trim();

    const A = norm(a), B = norm(b);
    if (!A || !B) return false;

    // quick substring for longer phrases
    if (A.length >= 8 && (B.includes(A) || A.includes(B))) return true;

    // token sets (letters/digits, any script)
    const tok = (s) => (s.match(/[\p{L}\p{N}]+/gu) || []);
    const TA = tok(A), TB = tok(B);
    if (!TA.length || !TB.length) return false;

    // overlap coefficient
    const setA = new Set(TA), setB = new Set(TB);
    let common = 0;
    for (const t of setA) if (setB.has(t)) common++;
    const overlap = common / Math.min(setA.size, setB.size);

    // Dice coefficient (bigrams)
    const bigrams = (s) => {
      const arr = [];
      for (let i = 0; i < s.length - 1; i++) arr.push(s.slice(i, i+2));
      return arr;
    };
    const BA = bigrams(A), BB = bigrams(B);
    const setBA = new Set(BA), setBB = new Set(BB);
    let inter = 0;
    for (const x of setBA) if (setBB.has(x)) inter++;
    const dice = (2 * inter) / (setBA.size + setBB.size || 1);

    // thresholds tuned to avoid self-echo cancels while still catching repeats
    return (overlap >= 0.65) || (dice >= 0.58);
  } catch {
    return false;
  }
}
// ==== PATCH[FN.looksLikeEcho] END ====

// ==== PATCH[FN.ensureSRStart] START ====
function ensureSRStart(delay = 40){
  if (!SRCls) return;
  if (!listening) return;
  if (!voiceEnabled) return;

  // iOS/WebAudio: don't start SR while TTS is active
  if (USE_WEB_AUDIO_TTS && talking) {
    if (!srStartTimer) srStartTimer = setTimeout(()=>{ srStartTimer=null; ensureSRStart(40); }, 80);
    return;
  }

  if (srRunning || srStarting) return;
  if (srStartTimer) return;

  // Detect UA Safari (needs recognizer rebuild on lang change)
  let isSafari = false;
  try { isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent || ""); } catch {}

  // If language changed since last start, update or rebuild the recognizer
  try {
    const last = ensureSRStart._lastLang;
    const now  = String(currentLang || "").trim() || "en-US";
    const langChanged = last && last !== now;

    // Record the most recent requested lang for subsequent calls
    ensureSRStart._lastLang = now;

    if (recognizer) {
      // Always try to set the new lang on existing instance
      try { recognizer.lang = now; } catch {}

      if (langChanged && isSafari) {
        // Safari quirk: must rebuild the recognizer when lang changes
        try { recognizer.abort && recognizer.abort(); } catch {}
        try { recognizer.stop && recognizer.stop(); } catch {}
        recognizer = null;              // force realStartSR() to create a fresh instance
        srRunning = false;
        srStarting = false;
      }
    }
  } catch {}

  srStartTimer = setTimeout(()=>{
    srStartTimer = null;

    // Start (or rebuild) the recognizer
    try { realStartSR(); } catch {}

    // Make sure the newly created recognizer (if any) has the correct lang,
    // even if realStartSR didn't set it internally.
    setTimeout(() => {
      try {
        if (recognizer) {
          const now = String(currentLang || "").trim() || "en-US";
          if (recognizer.lang !== now) {
            recognizer.lang = now;
          }
        }
      } catch {}
    }, 0);
  }, Math.max(0, delay|0));
}
// ==== PATCH[FN.ensureSRStart] END ====

// ==== PATCH[FN.cycleSRSoon] START ====
function cycleSRSoon(ms = 50){
  if (!recognizer) return;
  if (!listening) return;
  if (!voiceEnabled) return;
  if (USE_WEB_AUDIO_TTS && (talking || cooldown)) return; // iOS only

  // Ensure recognizer reflects the current language before cycling
  try {
    const now = String(currentLang || "").trim() || "en-US";
    if (recognizer.lang !== now) recognizer.lang = now;
  } catch {}

  setTimeout(() => {
    try { recognizer.stop(); } catch {}
    // onend -> ensureSRStart()
  }, ms);
}
// ==== PATCH[FN.cycleSRSoon] END ====

// ==== PATCH[FN.realStartSR] START ====
function realStartSR(){
  if (!SRCls || !listening || !voiceEnabled) return;
  if (USE_WEB_AUDIO_TTS && (talking || cooldown)) return;  // iOS-only gate
  if (srRunning || srStarting) return;

  const wantLang = String(currentLang || "en-US").replace("_", "-");

  try { recognizer && recognizer.abort(); } catch {}
  recognizer = new SRCls();

  // per-session flags
  recognizer._fastCountOnce     = false;
  recognizer._gotFinalThisTurn  = false;
  recognizer._sttFallbackOnce   = false;

  try { recognizer.lang = wantLang; } catch {}
  recognizer.continuous = true;
  recognizer.interimResults = true;
  try { recognizer.maxAlternatives = (/^(vi|ja|ko|zh)/i.test(wantLang)) ? 5 : 3; } catch {}

  // (unchanged) counting grammar bias ...
  try {
    const stripAcc = (s)=> String(s||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"");
    const lcCoach = stripAcc((lastCoach || "").toLowerCase());
    const isCountingPrompt =
      /\bcount\b/.test(lcCoach) || /\bcount back\b/.test(lcCoach) || /\bfrom\s+\d+\s+to\s+\d+\b/.test(lcCoach) ||
      /cuenta/.test(lcCoach) || /cuenta atras/.test(lcCoach) || /cuenta regresiva/.test(lcCoach) || /de\s+\d+\s+a\s+\d+/.test(lcCoach) ||
      /dem/.test(lcCoach) || /dem nguoc/.test(lcCoach) || /dem tu/.test(lcCoach) || /tu\s+\d+\s+den\s+\d+/.test(lcCoach);
    const SGL = (window.SpeechGrammarList || window.webkitSpeechGrammarList);
    if (SGL && isCountingPrompt) {
      const numsLatin = "zero|oh|one|two|too|three|four|for|five|six|seven|eight|nine|"+
                        "cero|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|"+
                        "khong|mot|hai|ba|bon|tu|nam|lam|sau|bay|tam|chin|"+
                        "0|1|2|3|4|5|6|7|8|9";
      const g = `#JSGF V1.0; grammar nums; public <digit> = (${numsLatin}); public <seq> = (<digit>)+;`;
      const grammars = new SGL();
      grammars.addFromString(g, 1);
      recognizer.grammars = grammars;
      try { recognizer.maxAlternatives = 5; } catch {}
    }
  } catch {}

  const localizedTranscribing = (() => {
    const L = String(currentLang || "").toLowerCase();
    if (L.startsWith("vi")) return "Đang xử lý giọng nói…";
    if (L.startsWith("es")) return "Transcribiendo…";
    if (L.startsWith("ja")) return "文字起こし中…";
    if (L.startsWith("ko")) return "음성 변환 중…";
    if (L.startsWith("zh")) return "正在转写…";
    return "Transcribing…";
  })();

  recognizer.onstart = () => {
    srStarting = false;
    srRunning  = true;
    srLastHeardAt = performance.now();
    setStatus(`Listening… (${currentLang})`);
  };
  recognizer.onaudiostart = () => { srLastHeardAt = performance.now(); };
  recognizer.onaudioend   = () => { srLastHeardAt = performance.now(); };
  recognizer.onsoundstart = () => { srLastHeardAt = performance.now(); clearSilenceTimer(); };
  recognizer.onspeechend  = () => {
    srLastHeardAt = performance.now();
    // Fallback STT only for vi/es/zh/ja/ko when no final arrived
    if (/^(vi|es|zh|ja|ko)/i.test(String(currentLang || "")) && !recognizer._gotFinalThisTurn && !recognizer._sttFallbackOnce) {
      if (typeof viTranscribeFallback === "function") {
        recognizer._sttFallbackOnce = true;
        setStatus(localizedTranscribing);
        try { recognizer.abort(); } catch {}
        viTranscribeFallback(1700).finally(() => {
          ensureSRStart(140);
        });
      }
    }
  };

recognizer.onresult = async (ev) => {
  let finalTxt = "";
  let interimTxt = "";

  // Aggregate results
  for (let i = ev.resultIndex; i < ev.results.length; i++) {
    const r = ev.results[i];
    const alt = (r[0]?.transcript || "");
    if (r.isFinal) finalTxt += (finalTxt ? " " : "") + alt;
    else interimTxt = alt;
  }

  // ----------------------------
  // A) DESKTOP: SOFT DUCKING on interims (no cancel here)
  // ----------------------------
  (function DUCKING() {
    if (IS_IOS) return; // iOS stays half-duplex
    const ttsActive = talking || (audioEl && !audioEl.paused);
    const interim = (interimTxt || "").trim();

    if (!window.__duckTimer) window.__duckTimer = null;

    if (ttsActive && interim) {
      duckTTS(true); // gently lower TTS volume while user noise/speech comes in
      clearTimeout(window.__duckTimer);
      window.__duckTimer = setTimeout(() => duckTTS(false), 450); // restore after 450ms silence
    } else if (!ttsActive) {
      duckTTS(false); // make sure volume is back when TTS is off
      clearTimeout(window.__duckTimer);
      window.__duckTimer = null;
    }
  })();

  // ----------------------------
  // B) INTERIM PATH (no TTS cancel here)
  // ----------------------------
  if (!finalTxt) {
    const interim = (interimTxt || "").trim();
    setASRHUD(interim);

    // Counting fast-path (kept): accept short interim digits across EN/ES/VI/JA/KO/ZH
    try {
      const normalized = normalizeDigitsForCounting(interim, lastCoach);
      if (
        normalized &&
        normalized !== interim &&
        /^\d(?:\s+\d){0,5}$/.test(normalized) &&
        !recognizer._fastCountOnce
      ) {
        recognizer._fastCountOnce = true;
        setASRHUD("");
        const txt = normalized;

        const speakingNow = talking || (audioEl && !audioEl.paused);
        lastUserAction = Date.now();
        nudgesSent = 0;
        setStatus("Heard you…");

        // iOS duplex gate still holds; desktop just continues
        if (USE_WEB_AUDIO_TTS && talking) { cycleSRSoon(60); return; }

        const ref = ttsEndedAt || ttsStartedAt;
        const withinEchoWindow = (Date.now() - ref) < ECHO_WINDOW_MS;
        if (!IS_IOS && speakingNow && withinEchoWindow && looksLikeEcho(txt, lastCoach)) {
          if (AUDIO_DEBUG) console.log("[SR] dropped echo during TTS window");
          cycleSRSoon(40);
          return;
        }
        if (looksLikeEcho(txt, lastCoach)) {
          if (AUDIO_DEBUG) console.log("[SR] dropped self-echo:", txt);
          srLastHeardAt = performance.now();
          cycleSRSoon(40);
          return;
        }

        boardPinned = false;
        appendBubble("you", txt);
        history.push({ sender: "you", text: txt });

        if (interpreterMode) {
          cycleSRSoon(40);
          await sendInterpreterChunk(txt, /*isFinal=*/true);
          return;
        }
        cycleSRSoon(40);
        await chatTurn(txt);
        return;
      }
    } catch {}
    return; // keep waiting for a final
  }

  // ----------------------------
  // C) FINAL PATH (only here may we cancel TTS on desktop)
  // ----------------------------
  setASRHUD("");
  recognizer._gotFinalThisTurn = true;

  const txt = finalTxt.trim();
  const speakingNow = talking || (audioEl && !audioEl.paused);
  lastUserAction = Date.now();
  nudgesSent = 0;
  if (!txt) { cycleSRSoon(40); return; }
  setStatus("Heard you…");

  // DESKTOP: final-only cancel (ignore Sunny’s own words)
  (function FINAL_ONLY_CANCEL() {
    if (IS_IOS) return;                // half-duplex on iOS
    const ttsActive = speakingNow;
    if (!ttsActive) return;

    const maybeFinal = txt;
    const now = Date.now();
    const sinceTTSStart = now - (ttsStartedAt || 0);
    const sinceChunk    = now - (window.__ttsChunkBeganAt || 0);

    // Don’t cancel on echo (match against current chunk and whole reply)
    const echoChunk   = looksLikeEcho(maybeFinal, window.__ttsCurrentPiece || "");
    const echoOverall = looksLikeEcho(maybeFinal, lastCoach || "");
    if (echoChunk || echoOverall) return;

    // Require "likely human": 3+ letters (any script) OR 2+ digits OR >=3 tokens
    const tokens = maybeFinal.split(/\s+/).filter(Boolean);
    const hasLetters = /\p{L}{3,}/u.test(maybeFinal);
    const hasNumbers = /\p{N}{2,}/u.test(maybeFinal);
    const likelyHuman = hasLetters || hasNumbers || tokens.length >= 3;

    // Safety windows: not right at TTS start, not right after new chunk begins
    if (!likelyHuman) return;
    if (sinceTTSStart < 1800) return;
    if (sinceChunk    < 350)  return;

    // OK: user clearly spoke → preempt TTS
    window.__ttsPreemptFlag = true;     // keep queued chunks from resuming
    try { cancelSpeech && cancelSpeech(); } catch {}
    duckTTS(false);                      // restore volume immediately
    window.ttsEndedAt = now;
  })();

  // iOS duplex gate (unchanged): if TTS is active, recycle SR and wait
  if (USE_WEB_AUDIO_TTS && talking) { cycleSRSoon(60); return; }

  const ref = ttsEndedAt || ttsStartedAt;
  const withinEchoWindow = (Date.now() - ref) < ECHO_WINDOW_MS;
  if (!IS_IOS && speakingNow && withinEchoWindow && looksLikeEcho(txt, lastCoach)) {
    if (AUDIO_DEBUG) console.log("[SR] dropped echo during TTS window");
    cycleSRSoon(40);
    return;
  }

  // Language auto-switch (EN/ES/VI/JA/KO/ZH)
  if (detectVietnamese(txt) && currentLang !== "vi-VN") {
    currentLang = "vi-VN"; try { recognizer.abort(); } catch {}; return;
  } else if (/[\uAC00-\uD7AF]/.test(txt) && currentLang !== "ko-KR") {
    currentLang = "ko-KR"; try { recognizer.abort(); } catch {}; return;
  } else if (/[\u3040-\u30FF]/.test(txt) && currentLang !== "ja-JP") {
    currentLang = "ja-JP"; try { recognizer.abort(); } catch {}; return;
  } else if (/[\u3400-\u9FFF]/.test(txt) && !/[\u3040-\u30FF]/.test(txt) && currentLang !== "zh-CN") {
    currentLang = "zh-CN"; try { recognizer.abort(); } catch {}; return;
  } else if ((/[áéíóúñÁÉÍÓÚÑ]/.test(txt) || /\b(hola|gracias|por favor|buen[oa]s?)\b/i.test(txt)) && currentLang !== "es-ES") {
    currentLang = "es-ES"; try { recognizer.abort(); } catch {}; return;
  } else if (!/[^\x00-\x7F]/.test(txt) && currentLang !== "en-US") {
    currentLang = "en-US"; try { recognizer.abort(); } catch {}; return;
  }

  // Always-on echo guard (kept)
  if (looksLikeEcho(txt, lastCoach)) {
    if (AUDIO_DEBUG) console.log("[SR] dropped self-echo:", txt);
    srLastHeardAt = performance.now();
    cycleSRSoon(40);
    return;
  }

  // Commit final
  boardPinned = false;
  appendBubble("you", txt);
  history.push({ sender: "you", text: txt });

  if (interpreterMode) {
    cycleSRSoon(40);
    await sendInterpreterChunk(txt, /*isFinal=*/true);
    return;
  }
  cycleSRSoon(40);
  await chatTurn(txt);
};

  recognizer.onerror = (e) => {
   recognizer.onresult = async (ev) => {
    let finalTxt = "";
    let interimTxt = "";

    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const r = ev.results[i];
      const alt = (r[0]?.transcript || "");
      if (r.isFinal) finalTxt += (finalTxt ? " " : "") + alt;
      else interimTxt = alt;
    }

    // Fast-path interim acceptance for counting (all langs)
    if (!finalTxt) {
      const interim = (interimTxt || "").trim();
      setASRHUD(interim);
      try {
        const normalized = normalizeDigitsForCounting(interim, lastCoach);
        if (normalized && normalized !== interim && /^\d(?:\s+\d){0,5}$/.test(normalized) && !recognizer._fastCountOnce) {
          recognizer._fastCountOnce = true;
          setASRHUD("");
          const txt = normalized;
          const speakingNow = talking || (audioEl && !audioEl.paused);
          lastUserAction = Date.now();
          nudgesSent = 0;
          setStatus("Heard you…");

          // iOS: still half-duplex; Desktop: we already paused TTS above if needed
          if (USE_WEB_AUDIO_TTS && talking) { cycleSRSoon(60); return; }

          const ref = ttsEndedAt || ttsStartedAt;
          const withinEchoWindow = (Date.now() - ref) < ECHO_WINDOW_MS;
          if (!IS_IOS && speakingNow && withinEchoWindow && looksLikeEcho(txt, lastCoach)) {
            if (AUDIO_DEBUG) console.log("[SR] dropped echo during TTS window");
            cycleSRSoon(40);
            return;
          }

          if (looksLikeEcho(txt, lastCoach)) {
            if (AUDIO_DEBUG) console.log("[SR] dropped self-echo:", txt);
            srLastHeardAt = performance.now();
            cycleSRSoon(40);
            return;
          }

          boardPinned = false;
          appendBubble("you", txt);
          history.push({ sender: "you", text: txt });

          if (interpreterMode) {
            cycleSRSoon(40);
            await sendInterpreterChunk(txt, /*isFinal=*/true);
            return;
          }
          cycleSRSoon(40);
          await chatTurn(txt);
          return;
        }
      } catch {}
      return;
    }

    // Finals path
    setASRHUD("");
    recognizer._gotFinalThisTurn = true;

    const txt = finalTxt.trim();
    const speakingNow = talking || (audioEl && !audioEl.paused);
    lastUserAction = Date.now();
    nudgesSent = 0;
    if (!txt) { cycleSRSoon(40); return; }
    setStatus("Heard you…");

    // iOS duplex gate remains
    if (USE_WEB_AUDIO_TTS && talking) { cycleSRSoon(60); return; }

    const ref = ttsEndedAt || ttsStartedAt;
    const withinEchoWindow = (Date.now() - ref) < ECHO_WINDOW_MS;
    if (!IS_IOS && speakingNow && withinEchoWindow && looksLikeEcho(txt, lastCoach)) {
      if (AUDIO_DEBUG) console.log("[SR] dropped echo during TTS window");
      cycleSRSoon(40);
      return;
    }

    // Language auto-switch (EN/ES/VI/JA/KO/ZH)
    if (detectVietnamese(txt) && currentLang !== "vi-VN")        { currentLang = "vi-VN"; try { recognizer.abort(); } catch {}; return; }
    else if (/[\uAC00-\uD7AF]/.test(txt) && currentLang !== "ko-KR") { currentLang = "ko-KR"; try { recognizer.abort(); } catch {}; return; }
    else if (/[\u3040-\u30FF]/.test(txt) && currentLang !== "ja-JP") { currentLang = "ja-JP"; try { recognizer.abort(); } catch {}; return; }
    else if (/[\u3400-\u9FFF]/.test(txt) && !/[\u3040-\u30FF]/.test(txt) && currentLang !== "zh-CN") { currentLang = "zh-CN"; try { recognizer.abort(); } catch {}; return; }
    else if ((/[áéíóúñÁÉÍÓÚÑ]/.test(txt) || /\b(hola|gracias|por favor|buen[oa]s?)\b/i.test(txt)) && currentLang !== "es-ES") { currentLang = "es-ES"; try { recognizer.abort(); } catch {}; return; }
    else if (!/[^\x00-\x7F]/.test(txt) && currentLang !== "en-US")   { currentLang = "en-US"; try { recognizer.abort(); } catch {}; return; }

    if (looksLikeEcho(txt, lastCoach)) {
      if (AUDIO_DEBUG) console.log("[SR] dropped self-echo:", txt);
      srLastHeardAt = performance.now();
      cycleSRSoon(40);
      return;
    }

    boardPinned = false; 
    appendBubble("you", txt);
    history.push({ sender: "you", text: txt });
    if (interpreterMode) {
      cycleSRSoon(40);
      await sendInterpreterChunk(txt, /*isFinal=*/true);
      return;
    }
    cycleSRSoon(40);
    await chatTurn(txt);
  };   const err = e?.error || "";
    srRunning  = false;
    srStarting = false;

    if (err === "not-allowed" || err === "service-not-allowed"){
      setStatus("Mic blocked — click the lock icon → Site settings → Microphone: Allow");
      console.warn("[SR] not allowed; fix site permission");
      return;
    }

    // Fallback STT for vi/es/zh/ja/ko on no-speech/no-match
    if ((err === "no-speech" || err === "no-match") &&
        /^(vi|es|zh|ja|ko)/i.test(String(currentLang || "")) &&
        !recognizer._sttFallbackOnce) {
      if (typeof viTranscribeFallback === "function") {
        recognizer._sttFallbackOnce = true;
        setStatus(localizedTranscribing);
        viTranscribeFallback(1700).finally(() => {
          ensureSRStart(200);
        });
        return;
      }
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
    try { recognizer.lang = wantLang; } catch {}
    recognizer.start();
    setTimeout(() => {
      try { if (recognizer && recognizer.lang !== wantLang) recognizer.lang = wantLang; } catch {}
    }, 0);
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
// ==== PATCH[FN.realStartSR] END ====

function stopSR(){
  clearInterval(srKeepAlive);
  srKeepAlive = null;
  srRunning = false;
  srStarting = false;
  try { recognizer && recognizer.abort(); } catch {}
  recognizer = null;
  clearSilenceTimer();
}

// ===== iOS-only mic pause for <audio> playback (duplex elsewhere) =====
audioEl?.addEventListener("play", () => {
  talking = true;                 // flip for ALL platforms
  if (USE_WEB_AUDIO_TTS) stopSR();                       // hard-pause SR while speaking
  setStatus("Speaking…");
});
audioEl?.addEventListener("ended", () => {
  talking = false;
  ttsEndedAt = Date.now();                             // ✅ record end
  cooldown = true;                // small buffer after TTS everywhere
  const cd = getTTSCooldown();
  setTimeout(() => { cooldown = false; }, cd);
  ensureSRStart(0);                                    // ✅ try immediately
});

audioEl?.addEventListener("error", () => {
  talking = false;
  cooldown = true;
  const cd = getTTSCooldown();
  setTimeout(() => { cooldown = false; ensureSRStart(0); }, cd);
});
// ---------- Start/Stop flow ----------
async function startFlow(){
  if (listening) return;
  await ensureAudioContext();  // iOS: guarantee we use the unlocked context
  listening = true;
  running   = true;

  // Apply mode UI now that we’re starting
  applyModeUI();

  setStatus("Starting…");

  

  try{
    const seed = await callChat({ include_seed: true });
    const reply = (seed.reply ?? seed.text ?? "").trim();
    modelEl.textContent = `Model: ${seed.model_used || seed.model || "?"}`;

    if (reply){
      appendBubble("coach", reply);
      history.push({ sender: "coach", text: reply });
      lastCoach = reply;
      
      if (seed.board && renderBoardFromJSON(seed.board)) {
      // ok
      } else if (studyMode) {
        renderBoardFromText(reply);
      }
      cancelSpeech();
      if (voiceEnabled){
        await speakInChunks(reply);
        startSilenceTimer();
      }
    } else {
      appendBubble("coach", "I had trouble starting. Try again?");
    }
    if (isChild() && studyMode && isGatekeepingPrompt(reply)) {
      setTimeout(autoContinueGate, 1200);
    }

    setStatus(voiceEnabled ? `Listening… (${currentLang})` : "Voice off");
    try { await warmupMicOnce(); } catch {}
    if (voiceEnabled) ensureSRStart(20);
  }catch(e){
    console.error(e);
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

// Update UI when login state changes
onAuthStateChanged(auth, async (user) => {
  const authForm    = document.getElementById("authForm");
  const signupFields= document.getElementById("signupFields");
  const loginFields = document.getElementById("login-form") || document.getElementById("loginFields");

  if (user) {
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

// DOM ready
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

// Final initial status
setStatus("Idle");
