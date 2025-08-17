// static/app.js
// Miss Sunny – client app (kid/teen coach UI + fast SR + TTS handoff)
// BASELINE-PRESERVING: All IDs, handlers, and previously working logic are retained.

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

const sendBtn     = $("#send");
const textEl      = $("#text");

const avatarEl     = $("#avatar");
const audioEl      = $("#ttsAudio");
const authStatusEl = document.getElementById("authStatus");
const controlPanel = document.getElementById("controlPanel"); // NEW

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
  }
  if (audioCtx.state !== "running") {
    // 10ms silent beep to "unlock" output
    const osc = audioCtx.createOscillator();
    osc.connect(ttsGain);
    osc.start();
    osc.stop(audioCtx.currentTime + 0.01);
    await audioCtx.resume();
  }
  return audioCtx.state === "running";
}

// Unlock on the first gesture
["pointerdown","touchstart","click","keydown"].forEach(ev => {
  window.addEventListener(ev, () => { ensureAudioContext(); }, { once:true, passive:true });
});

// ==== SAFE iOS WebAudio TTS (doesn't touch desktop/Android) ====
// Use WebAudio for TTS on iOS to prevent audio route flips (speaker <-> mic)
const USE_WEB_AUDIO_TTS = IS_IOS; // set to false to disable quickly
let AC = null;          // shared AudioContext (set in warmup)
let waSource = null;    // current BufferSource if using WebAudio
let ttsStartedAt = 0;   // desktop echo guard window

// === PATCH: TTS_WEB_AUDIO_PLAYER (WHAT: Decode MP3 bytes and play via WebAudio on iOS; WHY: reliable playback) ===
async function playTTS_iOS(mp3Bytes) {
  if (!await ensureAudioContext()) return;
  try {
    if (ttsSource) { try { ttsSource.stop(0); } catch(e){} ttsSource.disconnect(); ttsSource = null; }
    const buf = await audioCtx.decodeAudioData(mp3Bytes.slice(0)); // slice() ensures transferable copy
    ttsSource = audioCtx.createBufferSource();
    ttsSource.buffer = buf;
    ttsSource.connect(ttsGain);
    ttsSource.start(0);
    ttsSource.onended = () => { ttsSource = null; };
  } catch (e) {
    console.warn("iOS WebAudio TTS failed, falling back to SpeechSynthesis:", e);
    try { speakWithWebSpeechFallback(); } catch(_) {}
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
  silenceTimer = setTimeout(async () => {
    try {
      if (!listening || talking || document.hidden || nudgesSent >= MAX_NUDGES) return;
      const data = await callChat({ user_text: "", include_seed: false, no_reply: true, source: "nudge" });
      const reply = (data.reply ?? data.text ?? "").trim();
      if (reply) {
        appendBubble("coach", reply);
        history.push({ sender: "coach", text: reply });
        lastCoach = reply;
        nudgesSent++;                                // <= cap
        if (voiceEnabled) { await speakInChunks(reply); ensureSRStart(40); }
        startSilenceTimer();
      }
    } catch {}
  }, SILENCE_MS);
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
    const ACx = window.__SUNNY_AC__ || new (window.AudioContext || window.webkitAudioContext)();
    window.__SUNNY_AC__ = ACx;
    AC = ACx; // cache in global so WA path can reuse
    try { await ACx.resume?.(); } catch {}
    const frames = Math.max(1, Math.floor(ACx.sampleRate * 0.2));
    const buf = ACx.createBuffer(1, frames, ACx.sampleRate);
    const src = ACx.createBufferSource();
    src.buffer = buf;
    src.connect(ACx.destination);
    src.start(0);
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
    setTimeout(() => {}, 0);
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
  studyMode = toggleBtn(studyBtn, "Study: ON", "Study", studyMode);
  updateBoardVisibility();
  if (isChild()) showBoard(studyMode);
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
function showBoard(on){
  if (!studyBoard) return;
  studyBoard.hidden = !on;
}

function showAvatar(on){
  if (!avatarCanvas) return;
  avatarCanvas.style.display = on ? "block" : "none";
}

function renderBoardFromText(text){
  if (!boardContent) return;
  const s = (text || "").trim();
  if (!s) return;
  const bits = s.split(/(?<=[.!?])\s+/).filter(Boolean).slice(0, 8);
  const ol = document.createElement("ol");
  ol.style.margin = "0";
  ol.style.paddingLeft = "18px";
  bits.forEach(b=>{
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
    showAvatar(true);
    showBoard(studyMode); // only when Study toggled
  } else if (isTeen()){
    showAvatar(false);
    showBoard(true);
  } else {
    showAvatar(false);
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

    // Update Study Board with steps (only when appropriate)
    if (shouldUpdateBoard(userPrompt, reply)) {
      renderBoardFromText(reply);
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
// Only update the Study Board when we are likely teaching/structuring steps
function looksLikeTeachingText(s){
  if (!s) return false;
  const t = s.toLowerCase();

  if (t.length < 120 && /\b(hi|hello|hey)\b/.test(t)) return false;

  const numbered = /(^|\s)(\d+[\.\)]|•|-)\s/.test(s);
  const stepWords = /\b(step|steps|first,|next,|then,|finally|plan|checkpoints|practice|homework|exercise|solve|how to|study)\b/i.test(s);
  const multi = (s.match(/[\.\?\!]\s/g)||[]).length >= 2 || s.includes('\n');

  return numbered || stepWords || multi;
}

function shouldUpdateBoard(userText, reply){
  if (studyMode || tutorMode) return true;
  if (isTeen() || isAdult()) return looksLikeTeachingText(userText) || looksLikeTeachingText(reply);
  if (isChild()) return looksLikeTeachingText(userText) || looksLikeTeachingText(reply);
  return false;
}
// ==== PATCH[BOARD_HEURISTICS] END ====


// ---------- Backend calls ----------
async function callChat({ user_text = "", include_seed = false, no_reply = false }) {
  const user = auth.currentUser;

  const name = `${firstNameEl?.value || ""} ${lastNameEl?.value || ""}`.trim() || "Emily";
  const age = Number(ageEl?.value || 5);
  const mode = age < 13 ? "child" : age < 18 ? "teen" : "adult";
  const sex  = (sexEl?.value || "").trim() || "unknown";

  const payload = {
    user_text,
    include_seed,
    uid: user?.uid || null,
    name,
    age,
    mode,
    objective: "gentle warm-up assessment",
    history,
    no_reply,
    lang: currentLang,
    sex,
    study: studyMode,
    interpreter: interpreterMode,
    tutor: tutorMode,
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
function detectVietnamese(text) {
  if (/[ạảãáàâấầẩẫậăắằẳẵặđêếềểễệôốồổỗộơớờởỡợưứừửữự]/i.test(text)) return true;
  const t = (text || "").toLowerCase();
  return /\b(xin chao|cam on|vui long|khong|duoc|anh|chi|em|toi|ban|bai|hoc|gia su|bai tap)\b/.test(t);
}

// CHANGE: TTS mutex / cancellation primitives
let ttsController = null;
let ttsUrl = null;
let ttsToken = 0; // NEW: increments on each new playback

function cancelSpeech() {
  ttsToken++; // invalidate any in-flight onended callbacks

  // NEW: stop WA source if present
  if (waSource) {
    try { waSource.onended = null; } catch {}
    try { waSource.stop(0); } catch {}
    try { waSource.disconnect(); } catch {}
    waSource = null;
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

function speakWeb(text) {
  try {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = (typeof currentLang === "string" && currentLang) ? currentLang : "en-US";
    const voices = window.speechSynthesis.getVoices?.() || [];
    const match = voices.find(v => v.lang === u.lang) || voices.find(v => v.lang?.startsWith(u.lang.split("-")[0]));
    if (match) u.voice = match;

    return new Promise((resolve) => {
      u.onend = resolve;
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(u);
    });
  } catch (e) {
    console.error("Web Speech fallback failed:", e);
    return Promise.resolve();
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
      body: JSON.stringify({ text: t, voice: "alloy", format: "mp3" }),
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
        const onEnd = () => {
          audioNode.onended = null;
          if (myToken === ttsToken) {
            try { URL.revokeObjectURL(url); } catch {}
            if (ttsUrl === url) ttsUrl = null;
          }
          resolve();
        };
        audioNode.onended = onEnd;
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
      stopSR();
      setStatus("Speaking…");
    };
    a.onended = async () => {     // NEW: mirror cooldown + restart
      cleanup();
      talking = false;
      cooldown = true;
      const cd = CONFIG.COOLDOWN_TTS || 700;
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
async function speakWA(text) {
  if (!voiceEnabled) return;
  const t = (text ?? "").trim();
  if (!t) return;

  await warmupIOSAudio();
  AC = window.__SUNNY_AC__ || AC || new (window.AudioContext || window.webkitAudioContext)();
  try { await AC.resume?.(); } catch {}

  cancelSpeech();                // stop anything older
  const myToken = ++ttsToken;
  ttsController = new AbortController();

  try {
    const res = await fetch("/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: t, voice: "alloy" }),
      signal: ttsController.signal
    });
    if (!res.ok) {
      const msg = await res.text().catch(()=>"");
      throw new Error(`TTS HTTP ${res.status}${msg ? `: ${msg}` : ""}`);
    }

    const abuf = await res.arrayBuffer();
    const audioBuf = await new Promise((resolve, reject) => {
      const done = (buf) => resolve(buf);
      const fail = (e) => reject(e);
      try {
        const p = AC.decodeAudioData(abuf, done, fail);
        if (p && typeof p.then === "function") p.then(resolve, reject);
      } catch (e) { reject(e); }
    });

    if (ttsToken !== myToken) return; // canceled or superseded

    waSource = AC.createBufferSource();
    waSource.buffer = audioBuf;
    waSource.connect(AC.destination);

    beginTTS();

    await new Promise((resolve) => {
      waSource.onended = () => {
        waSource = null;
        if (ttsToken === myToken) finishTTS();
        resolve();
      };
      try { waSource.start(0); } catch { resolve(); }
    });

  } catch (err) {
    if (err?.name === "AbortError") return;
    console.warn("[WA-TTS] falling back to Web Speech:", err);
    await speakWeb(t);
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
  cooldown = true;
  const cd = CONFIG.COOLDOWN_TTS || 700;
  setTimeout(() => { cooldown = false; ensureSRStart(cd + 20); }, cd);
}

async function speakInChunks(text) {
  if (!voiceEnabled) return;
  const pieces = chunkTextForTTS(text);
  for (const piece of pieces) {
    await speakSmart(piece);  // iOS uses WebAudio, others use <audio>
  }
}

// ---------- Chat turn ----------
async function chatTurn(userText){
  try{
    setStatus("Thinking…");
    const data  = await callChat({ user_text: userText, include_seed: false });

    if (data.memory_update) {
      const mu = data.memory_update;

      // Merge in-memory
      userProfile.memory_summary = mu.memory_summary || userProfile.memory_summary || "";
      if (mu.goals_add && mu.goals_add.length) {
        const existing = new Set((userProfile.goals || []).map(String));
        mu.goals_add.forEach(g => existing.add(String(g)));
        userProfile.goals = Array.from(existing).slice(0, 12);
      }
      if (mu.prefs) {
        userProfile.prefs = { ...(userProfile.prefs || {}), ...mu.prefs };
      }

      // Persist (one write per meaningful change)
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

    const reply = (data.reply ?? data.text ?? "").trim();
    modelEl.textContent = `Model: ${data.model_used || data.model || "?"}`;

    if (reply){
      appendBubble("coach", reply);
      history.push({ sender: "coach", text: reply });
      lastCoach = reply;

      if (shouldUpdateBoard(userText, reply)) {
        renderBoardFromText(reply);
      }
      cancelSpeech();
      if (voiceEnabled){
        await speakInChunks(reply);
        startSilenceTimer();
      }
    } else {
      appendBubble("coach", "Sorry, I didn’t get a reply.");
    }
    setStatus(voiceEnabled ? `Listening… (${currentLang})` : "Voice off");
  } catch(err){
    console.error(err);
    appendBubble("coach", "Network hiccup. Let's try again?");
    setStatus(voiceEnabled ? `Listening… (${currentLang})` : "Voice off");
    if (voiceEnabled) ensureSRStart(140);
  }
}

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

function looksLikeEcho(txt, coach){
  if (!txt || !coach) return false;
  const norm = s => s.toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")  // keep letters/numbers across languages
    .replace(/\s+/g, " ")
    .trim();

  const A = norm(txt);
  const B = norm(coach);
  if (A.length < 8) return false;

  // word-overlap score (how much of A is contained in B)
  const aWords = A.split(" ");
  const bSet   = new Set(B.split(" "));
  let hit = 0;
  for (const w of aWords) if (bSet.has(w)) hit++;
  const overlap = hit / aWords.length;

  // treat as echo if ≥55% overlap OR long substring match
  return overlap >= 0.55 || (A.length >= 12 && B.includes(A));
}

function ensureSRStart(delay = 100){
  if (!SRCls) return;
  if (!listening) return;
  if (!voiceEnabled) return;

  if (talking || cooldown) {
  if (!srStartTimer) srStartTimer = setTimeout(()=>{ srStartTimer=null; ensureSRStart(60); }, 120);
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
  if (talking || cooldown) return; // gate everywhere to prevent echo
  setTimeout(() => {
    try { recognizer.stop(); } catch {}
    // onend -> ensureSRStart()
  }, ms);
}

function realStartSR(){
  if (!SRCls || !listening || !voiceEnabled) return;

  // iOS-only gate if speaking/cooldown
  if (talking || cooldown) return;

  if (srRunning || srStarting) return;

  try { recognizer && recognizer.abort(); } catch {}
  recognizer = new SRCls();
  recognizer.lang = currentLang;
  recognizer.continuous = true;
  recognizer.interimResults = true;
  recognizer.maxAlternatives = 3;

  recognizer.onstart = () => {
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

// inside recognizer.onresult
for (let i = ev.resultIndex; i < ev.results.length; i++) {
  const r = ev.results[i];
  const alt = (r[0]?.transcript || "");   // <-- transcript (not ranscript)
  if (r.isFinal) finalTxt += (finalTxt ? " " : "") + alt;  // keep spaces between chunks
  else interimTxt = alt;
}

if (!finalTxt) {
  setASRHUD((interimTxt || "").trim());

  // Live Interpreter: trickle interims
  // in recognizer.onresult interim block, DELETE the network call.
// Keep the HUD if you like, but don't call sendInterpreterChunk() for interims.

// Live Interpreter finals:
if (interpreterMode) {
  history.push({ sender: "you", text: txt });
  cycleSRSoon(40);
  await sendInterpreterChunk(txt, /* isFinal= */ true);
  return;
}
  return;
}
    setASRHUD("");

    const txt = finalTxt.trim();
    lastUserAction = Date.now();
    if (!txt) { cycleSRSoon(40); return; }
    setStatus("Heard you…");

    // iOS duplex gate: if we (unexpectedly) get a result while talking/cooldown, recycle SR
    if (talking || cooldown) { cycleSRSoon(60); return; }

    // Desktop echo guard: drop if similar to coach and very close to TTS start
    const withinEchoWindow = (Date.now() - ttsStartedAt) < 1600;
    if (!IS_IOS && talking && withinEchoWindow && looksLikeEcho(txt, lastCoach)) {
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

    // ✅ Always append the user's bubble before sending to the model
    appendBubble("you", txt);
    history.push({ sender: "you", text: txt });
    if (interpreterMode) {
      cycleSRSoon(40);
      await sendInterpreterChunk(txt, /*isFinal=*/true);
      return; // skip normal chatTurn
    }    
    cycleSRSoon(40);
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
    ensureSRStart(120);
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
    if ((talking || cooldown || !srRunning)) return; // iOS: don't poke while speaking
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

// ===== iOS-only mic pause for <audio> playback (duplex elsewhere) =====
audioEl?.addEventListener("play", () => {
  talking = true;                 // flip for ALL platforms
  stopSR();                       // hard-pause SR while speaking
  setStatus("Speaking…");
});
audioEl?.addEventListener("ended", () => {
  talking = false;
  cooldown = true;                // small buffer after TTS everywhere
  const cd = CONFIG.COOLDOWN_TTS || 700;
  setTimeout(() => { cooldown = false; ensureSRStart(cd + 20); }, cd);
});
// ---------- Start/Stop flow ----------
async function startFlow(){
  if (listening) return;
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

      cancelSpeech();
      if (voiceEnabled){
        await speakInChunks(reply);
        startSilenceTimer();
      }
    } else {
      appendBubble("coach", "I had trouble starting. Try again?");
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
  #modeMenu{
    position:fixed; left:12px; right:12px;
    bottom:calc(120px + env(safe-area-inset-bottom));
    background:#0b1231; border:1px solid #283056; border-radius:12px; padding:10px;
    display:none; z-index:1001; box-shadow:0 10px 24px rgba(0,0,0,.35);
  }
  #modeMenu.open{display:grid; grid-template-columns:repeat(4,1fr); gap:10px;}
  #modeMenu .toggle{
    display:flex; flex-direction:column; align-items:center; justify-content:center;
    height:60px; border-radius:10px; border:1px solid #283056; background:#132048; color:#e0f7fa; font-size:12px;
  }
  #modeMenu .toggle[aria-pressed="true"]{ outline:2px solid #90e0ef; }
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
    document.body.appendChild(pop);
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
