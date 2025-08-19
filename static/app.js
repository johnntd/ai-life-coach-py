// ============================================================================
// app.js — Main Frontend Module (Firebase + Auth + Chat + SR/TTS + StudyMode)
// ============================================================================
// File layout: replaceable "BLOCK" sections for surgical patches.
// Search for ===== [BLOCK X] ===== to jump to a section.
//
// Requires: /static/studymode.js
// ----------------------------------------------------------------------------

// ===== [BLOCK 0] IMPORTS & FIREBASE INIT ====================================
import {
  initStudyMode,
  // DOM-driven board API
  renderBoardFromJSON, renderBoardFromText,
  setBoardPreviewFromFile,
  // mode state & pacing helpers
  setEnabled as setStudyEnabled, isEnabled as isStudyEnabled,
  setAge as setStudyAge,
  shouldUpdateBoard, startSilenceTimer, clearSilenceTimer,
  isGatekeepingPrompt, autoContinueGate,
  updateBoardVisibility
} from "./studymode.js";

// ---- Firebase (same versions you used) ----
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  signOut, onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, doc, setDoc, getDoc
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

// Your Firebase project config
const firebaseConfig = {
  apiKey: "AIzaSyAJqZ04ON-lsX2_08ET6CMUAZzxvbHsUpc",
  authDomain: "ai-life-coach-694f9.firebaseapp.com",
  projectId: "ai-life-coach-694f9",
  storageBucket: "ai-life-coach-694f9.appspot.com",
  messagingSenderId: "328321656985",
  appId: "1:328321656985:web:041c0d8585741cdcbdb008",
  measurementId: "G-K75Q06YF6X"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db   = getFirestore(app);

// ===== [BLOCK 1] DOM REFS ====================================================
const $ = (s) => document.querySelector(s);

// Core UI
const statusEl = $("#status");
const modelEl  = $("#model");
const logEl    = $("#log");
const messagesEl = $("#messages");

// Auth/login UI
const emailEl = $("#email");
const passEl  = $("#password");
const loginBtn  = $("#loginBtn")  || $("#login");
const signupBtn = $("#signupBtn") || $("#signup");
let   logoutBtn = $("#logoutBtn") || $("#logout");
const signupExtra = $("#signupExtra");

const firstNameEl = $("#firstName");
const lastNameEl  = $("#lastName");
const ageEl       = $("#age");
const sexEl       = $("#sex");
const langEl      = $("#language") || $("#lang");
const authStatusEl = $("#authStatus");

// Chat UI
const sendBtn = $("#send");
const textEl  = $("#text");

// File/Camera UI
const cameraBtn       = $("#cameraBtn");
const uploadBtn       = $("#uploadBtn");
const fileInput       = $("#fileInput");
const cameraModal     = $("#cameraModal");
const cameraVideo     = $("#cameraVideo");
const cameraCanvas    = $("#cameraCanvas");
const captureBtn      = $("#captureBtn");
const retakeBtn       = $("#retakeBtn");
const sendSnapshotBtn = $("#sendSnapshotBtn");
const closeCameraBtn  = $("#closeCamera");

// Audio
const audioEl  = $("#ttsAudio");
const voiceBtn = $("#voiceBtn"); // NEW: global voice toggle

// Study board DOM (owned by StudyMode module)
const studyBoard       = $("#studyBoard");
const boardContent     = $("#boardContent");
const boardPreviewWrap = $("#boardPreviewWrap");
const boardPreview     = $("#boardPreview");
const avatarCanvas     = $("#avatarCanvas");
const studyBtn         = $("#studyBtn");

const MOBILE_MQ = window.matchMedia("(max-width: 520px)");
// ===== [BLOCK 2] GLOBAL STATE =================================================
const CONFIG = {
  ECHO_WINDOW_MS : 450,   // desktop echo window after/before TTS end
  SR_RESTART_MS  : 60,
  SR_INTERIM_DEBOUNCE_MS: 300, // NEW: send speech ~300ms after last interim
};

let userProfile = {};      // Firestore user document
let history     = [];      // chat history (objects: {sender,text})
let lastCoach   = "";      // last assistant message (for echo guard)

let currentUid  = null;
let currentLang = (langEl?.value || "en-US");

let listening = false;     // SR state (desired)
let talking   = false;     // TTS currently speaking
let cooldown  = false;     // small buffer after TTS
let voiceEnabled = true;   // global voice toggle
let boardPinned = false;   // keep board until user acts

// Inactivity pause
let lastUserAction = Date.now();
["click","keydown","touchstart","pointerdown","focus"].forEach(ev =>
  window.addEventListener(ev, () => { lastUserAction = Date.now(); }, { passive: true })
);
// ===== [BLOCK 3] UI HELPERS ===================================================
function setStatus(s){ if (statusEl) statusEl.textContent = s || ""; }

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function appendBubble(sender, text){
  let container = document.getElementById("messages") || logEl;
  const div = document.createElement("div");
  div.className = `bubble ${sender === "you" ? "you" : "coach"}`;
  div.innerHTML = `<b>${sender === "you" ? "You" : "Sunny"}:</b> ${escapeHtml(text)}`;
  container.appendChild(div);
  container.scrollTop = container.scrollHeight;
}

function addToHistory(entry){
  history.push(entry);
}

function setLastCoachText(txt){ lastCoach = txt; }

function getState(){
  return { listening, talking, voiceEnabled };
}

// ===== [BLOCK 4] NETWORK: CALL CHAT BACKEND ================================
async function callChat({ user_text = "", include_seed = false, no_reply = false, source } = {}) {
  const user = auth.currentUser;

  // --- FIX: name/age pull from profile first (no more “Emily”) ---
  const profileName = `${userProfile.firstName || ""} ${userProfile.lastName || ""}`.trim();
  const domName = `${firstNameEl?.value || ""} ${lastNameEl?.value || ""}`.trim();
  const emailName = user?.email ? user.email.split("@")[0] : "";
  const name = profileName || domName || emailName || "Friend";

  const age = Number(userProfile.age ?? ageEl?.value ?? 18);
  const mode = age < 13 ? "child" : age < 18 ? "teen" : "adult";
  const sex  = (sexEl?.value || userProfile.sex || "unknown");

  // For kids, StudyMode will drive proactive pacing; adults get gentle nudges
  const proactive = age <= 7 && isStudyEnabled();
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
    study: isStudyEnabled(),
    interpreter: false,   // handled in separate module when you add it
    tutor: false,         // handled in separate module when you add it
    proactive_teach: proactive,
    no_wait_confirm: proactive,
    memory: userProfile.memory_summary || "",
    goals:  userProfile.goals || [],
    prefs:  userProfile.prefs || {}
  };

  const res = await fetch("/chat", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) throw new Error("chat failed");
  return res.json();
}

// ===== [BLOCK 5] TTS (Speak) ==================================================
// Keeps your /tts first, falls back to Web Speech. Marks ttsStartedAt so SR echo
// guard has a timestamp to compare against.

let ttsToken = 0;
let ttsUrl   = null;

function cancelSpeech() {
  ttsToken++;
  try { window.speechSynthesis?.cancel?.(); } catch {}
  if (audioEl) { try { audioEl.pause(); audioEl.removeAttribute("src"); audioEl.load?.(); } catch {} }
  if (ttsUrl) { const u = ttsUrl; ttsUrl = null; setTimeout(()=>{ try { URL.revokeObjectURL(u); } catch {} }, 3000); }
  talking = false;
}

async function speakWeb(text){
  if (!voiceEnabled) return;
  const t = (text || "").trim(); if (!t) return;
  if (!("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined") return;

  await new Promise((resolve) => {
    const u = new SpeechSynthesisUtterance(t);
    u.lang = currentLang || "en-US";
    talking = true;
    ttsStartedAt = Date.now();                 // mark start for echo guard
    u.onend = () => { talking = false; resolve(); };
    u.onerror = () => { talking = false; resolve(); };
    try { window.speechSynthesis.cancel(); window.speechSynthesis.speak(u); } catch { resolve(); }
  });

  cooldown = true; setTimeout(()=>{ cooldown = false; ensureSRStart(CONFIG.SR_RESTART_MS); }, 150);
}

async function speak(text){
  if (!voiceEnabled) return;
  const t = (text || "").trim(); if (!t) return;

  cancelSpeech();
  const myToken = ++ttsToken;

  try {
    const res = await fetch("/tts", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: t, voice: "alloy" })
    });
    if (!res.ok) throw new Error("TTS HTTP " + res.status);

    const blob = await res.blob();
    const url  = URL.createObjectURL(blob);
    ttsUrl = url;

    if (!audioEl) { await speakWeb(t); return; }

    audioEl.setAttribute?.("playsinline","");
    audioEl.src = url; audioEl.load?.();

    try { await audioEl.play(); ttsStartedAt = Date.now(); }   // <-- set start mark
    catch { try { URL.revokeObjectURL(url); } catch{}; if (ttsUrl===url) ttsUrl=null; await speakWeb(t); return; }

    talking = true;
    await new Promise((resolve) => {
      const done = () => {
        audioEl.removeEventListener("ended", done);
        audioEl.removeEventListener("pause", done);
        audioEl.removeEventListener("error", done);
        try { if (ttsUrl===url) URL.revokeObjectURL(url); } catch {}
        if (ttsUrl===url) ttsUrl = null;
        resolve();
      };
      audioEl.addEventListener("ended", done, { once:true });
      audioEl.addEventListener("pause", done, { once:true });
      audioEl.addEventListener("error", done, { once:true });
    });
  } catch (e) {
    await speakWeb(t);
  } finally {
    talking = false;
    cooldown = true;
    setTimeout(()=>{ cooldown = false; ensureSRStart(0); }, 150);
  }
}

async function speakInChunks(text){
  if (!voiceEnabled) return;
  const s = (text||"").trim(); if (!s) return;
  const sentences = s.split(/(?<=[.!?])\s+/).filter(Boolean);
  let buf = "";
  for (const sent of sentences) {
    const next = (buf ? buf + " " : "") + sent;
    if (next.length <= 220) { buf = next; continue; }
    if (buf) { await speak(buf); buf=""; }
    await speak(sent);
  }
  if (buf) await speak(buf);
}

// Expose to StudyMode
async function onSpeak(text){ await speakInChunks(text); }

audioEl?.addEventListener("play", ()=>{ talking = true; setStatus("Speaking…"); ttsStartedAt = Date.now(); });
audioEl?.addEventListener("ended", ()=>{ talking = false; ensureSRStart(0); });
audioEl?.addEventListener("error", ()=>{ talking = false; ensureSRStart(0); });

// ===== [BLOCK 6] SPEECH RECOGNITION (Web Speech API) ==========================
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const HAS_SR = !!SR;

let recognizer = null, srRunning=false, srStarting=false, srStartTimer=null;
let ttsEndedAt = 0, ttsStartedAt = 0;

// One-time mic permission warm-up (prevents silent stalls on some setups)
let micPrimed = false;
async function requestMicOnce(){
  if (micPrimed) return;
  try {
    if (!navigator.mediaDevices?.getUserMedia) { micPrimed = true; return; }
    const s = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    s.getTracks().forEach(t => t.stop());
    micPrimed = true;
  } catch {
    setStatus("Microphone blocked. Allow mic and reload.");
    micPrimed = true;
  }
}

// Bootstrap SR on first gesture
let srBootstrapped = false;
function armSRBootstrap() {
  if (srBootstrapped) return;
  srBootstrapped = true;
  const kick = () => ensureSRStart(0);
  document.body?.addEventListener("click", kick, { once:true, capture:true });
  window.addEventListener("keydown", kick, { once:true, capture:true });
  window.addEventListener("focus", () => ensureSRStart(0));
}
armSRBootstrap();

function looksLikeEcho(txt, coach){
  if (!txt || !coach) return false;
  const norm = s => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
  const A = norm(txt), B = norm(coach);
  if (A.length < 8) return false;
  const aWords = A.split(" "); const bSet = new Set(B.split(" "));
  let hit=0; for (const w of aWords) if (bSet.has(w)) hit++;
  const overlap = hit / aWords.length;
  return overlap >= 0.55 || (A.length >= 12 && B.includes(A));
}

function ensureSRStart(delay=CONFIG.SR_RESTART_MS){
  if (!HAS_SR || !listening || !voiceEnabled) return;
  if (srRunning || srStarting) return;
  if (srStartTimer) return;
  if (talking || cooldown) { srStartTimer = setTimeout(()=>{ srStartTimer=null; ensureSRStart(0); }, 120); return; }
  srStartTimer = setTimeout(realStartSR, Math.max(0, delay|0));
}

function cycleSRSoon(ms=60){
  try { recognizer?.stop?.(); } catch {}
  setTimeout(()=>ensureSRStart(0), ms|0);
}

function handleRecognized(txt){
  if (!txt) return;

  // Echo guard only if we actually spoke very recently
  const ref = (ttsEndedAt || ttsStartedAt || 0);
  const withinEcho = ref > 0 && ((Date.now() - ref) < CONFIG.ECHO_WINDOW_MS);
  if (talking || (withinEcho && looksLikeEcho(txt, lastCoach))) return;

  // Language auto-switch (don’t drop the utterance)
  const wantsVN = detectVietnamese(txt);
  const wantsEN = !wantsVN && !/[^\x00-\x7F]/.test(txt);
  let switched = false;
  if (wantsVN && currentLang !== "vi-VN") { currentLang = "vi-VN"; switched = true; }
  else if (wantsEN && currentLang !== "en-US") { currentLang = "en-US"; switched = true; }

  appendBubble("you", txt);
  addToHistory({ sender:"you", text:txt });

  chatTurn(txt).finally(()=>{
    if (switched) {
      setStatus(voiceEnabled ? `Listening… (${currentLang})` : "Voice off");
      cycleSRSoon(50);
    }
  });
}

function realStartSR(){
  if (!HAS_SR || !listening || !voiceEnabled || srRunning || srStarting) return;

  // Mic permission warm-up helps Chrome/Safari attach the stream reliably
  requestMicOnce().catch(()=>{});

  recognizer?.abort?.();
  recognizer = new SR();
  recognizer.lang = currentLang;
  recognizer.continuous = true;
  recognizer.interimResults = true;
  recognizer.maxAlternatives = 1;

  let interim = "";
  recognizer.onstart = ()=>{ srRunning=true; srStarting=false; setStatus(`Listening… (${currentLang})`); };
  recognizer.onend   = ()=>{ srRunning=false; srStarting=false; if (listening && voiceEnabled) ensureSRStart(CONFIG.SR_RESTART_MS); };
  recognizer.onerror = (e)=>{ srRunning=false; srStarting=false; ensureSRStart(300); };

  recognizer.onresult = (ev) => {
    const r = ev.results[ev.resultIndex];
    const txt = (r?.[0]?.transcript || "").trim();
    if (!txt) return;
    lastUserAction = Date.now();
    if (r.isFinal) {
      handleRecognized(txt);
    } else {
      interim = txt; // lightweight HUD possible
    }
  };

  try { srStarting = true; recognizer.start(); } catch { srStarting=false; ensureSRStart(400); }
}

function stopSR(){
  srRunning=false; srStarting=false;
  try { recognizer?.abort?.(); } catch {}
  recognizer=null;
  clearSilenceTimer();
}

// ===== [BLOCK 7] STUDY MODE INIT (INJECTION) =================================
initStudyMode({
  dom: {
    studyBoard, boardContent, boardPreviewWrap, boardPreview, avatarCanvas, studyBtn, MOBILE_MQ
  },
  utils: {
    callChat,
    appendBubble,
    addToHistory,
    setStatus,
    ensureSRStart,
    onSpeak,
    setLastCoach: setLastCoachText,
    getState
  }
});

// ===== [BLOCK 8] CHAT LOOP ====================================================
function detectVietnamese(text) {
  if (/[ạảãáàâấầẩẫậăắằẳẵặđêếềểễệôốồổỗộơớờởỡợưứừửữự]/i.test(text)) return true;
  const t = (text || "").toLowerCase();
  return /\b(xin chao|c\u1ea3m \u01a1n|vui l\u00f2ng|kh\u00f4ng|anh|chi|em|t\u00f4i|b\u1ea1n|b\u00e0i|h\u1ecdc|gia s\u01b0|b\u00e0i t\u1eadp)\b/.test(t);
}

async function chatTurn(userText){
  try {
    setStatus("Thinking…");
    const data  = await callChat({ user_text: userText, include_seed: false });
    const reply = (data.reply ?? data.text ?? "").trim();

    if (reply) {
      // Prefer JSON board; fallback to text heuristics
      const didJSON = !!(data.board && renderBoardFromJSON(data.board));
      if (didJSON) boardPinned = true;
      if (!didJSON && shouldUpdateBoard(userText, reply)) { renderBoardFromText(reply); boardPinned = true; }

      appendBubble("coach", reply);
      addToHistory({ sender: "coach", text: reply });
      setLastCoachText(reply);

      if (voiceEnabled) { await speakInChunks(reply); startSilenceTimer(); }
    } else {
      appendBubble("coach", "Sorry, I didn’t get a reply.");
    }

    // Auto-continue for kids if the model asked for “say OK / are you ready…”
    if (isStudyEnabled() && isGatekeepingPrompt(reply)) {
      setTimeout(autoContinueGate, 1000);
    }

    modelEl && (modelEl.textContent = `Model: ${data?.model_used || data?.model || "?"}`);
    setStatus(voiceEnabled ? `Listening… (${currentLang})` : "Voice off");
  } catch (e) {
    console.warn(e);
    appendBubble("coach", "Network hiccup. Let's try again?");
    setStatus(voiceEnabled ? `Listening… (${currentLang})` : "Voice off");
    ensureSRStart(140);
  }
}

// ===== [BLOCK 9] FLOW CONTROL (START/STOP) ===================================
async function startFlow(){
  if (listening) return;
  listening = true;
  setStatus("Starting…");

  // Prime mic, then arm SR immediately (prevents first-utterance delay)
  await requestMicOnce().catch(()=>{});
  ensureSRStart(0);

  // Apply initial Study defaults by age
  const age = Number(userProfile.age ?? ageEl?.value ?? 18);
  setStudyAge(age);
  setStudyEnabled(true);
  updateBoardVisibility();

  try {
    const seed = await callChat({ include_seed: true });
    const reply = (seed.reply ?? seed.text ?? "").trim();

    if (reply) {
      appendBubble("coach", reply);
      addToHistory({ sender: "coach", text: reply });
      setLastCoachText(reply);

      if (seed.board && renderBoardFromJSON(seed.board)) {
        // ok
      } else if (isStudyEnabled()) {
        renderBoardFromText(reply);
      }

      if (voiceEnabled) { await speakInChunks(reply); startSilenceTimer(); }
    } else {
      appendBubble("coach", "I had trouble starting. Try again?");
    }

    modelEl && (modelEl.textContent = `Model: ${seed?.model_used || seed?.model || "?"}`);
    setStatus(voiceEnabled ? `Listening… (${currentLang})` : "Voice off");
    ensureSRStart(40);
  } catch (e) {
    console.warn(e);
    setStatus("Idle");
    appendBubble("coach", "I had trouble starting. Try again?");
    // keep SR available even if seed fails
    ensureSRStart(0);
  }
}

function stopFlow(){
  listening = false;
  cancelSpeech();
  stopSR();
  setStatus("Idle");
}
// ===== [BLOCK 10] FILE/CAMERA HANDLERS =======================================
let camStream = null;
function openCameraModal() {
  if (!navigator.mediaDevices?.getUserMedia) { alert("Camera not supported."); return; }
  cameraModal.style.display = "flex";
  navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false })
    .then(stream => {
      camStream = stream; cameraVideo.srcObject = stream;
      captureBtn.style.display = "inline-block";
      retakeBtn.style.display = "none";
      sendSnapshotBtn.style.display = "inline-block";
    })
    .catch(err => { console.error(err); alert("Could not access camera."); cameraModal.style.display = "none"; });
}
function closeCameraModal() {
  if (camStream) { camStream.getTracks().forEach(t => t.stop()); camStream = null; }
  cameraVideo.srcObject = null; cameraModal.style.display = "none";
}
function captureFrame(){
  const w = cameraVideo.videoWidth, h = cameraVideo.videoHeight;
  if (!w || !h) return;
  cameraCanvas.width = w; cameraCanvas.height = h;
  const ctx = cameraCanvas.getContext("2d"); ctx.drawImage(cameraVideo, 0, 0, w, h);
  captureBtn.style.display = "none"; retakeBtn.style.display = "inline-block"; sendSnapshotBtn.style.display = "inline-block";
}
function dataURLToBlob(dataURL) {
  const [head, data] = dataURL.split(',');
  const mime = head.match(/:(.*?);/)[1];
  const bin  = atob(data);
  const arr  = new Uint8Array(bin.length);
  for (let i=0;i<bin.length;i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mime });
}

async function sendFileToAnalyze(file, userPrompt = "Please help me with this.") {
  lastUserAction = Date.now();
  setBoardPreviewFromFile(file);

  const form = new FormData();
  form.append("file", file);

  const user = auth.currentUser;
  form.append("uid", user?.uid || "");
  const profileName = `${userProfile.firstName || ""} ${userProfile.lastName || ""}`.trim();
  const domName = `${firstNameEl?.value || ""} ${lastNameEl?.value || ""}`.trim();
  form.append("name", profileName || domName || (user?.email?.split("@")[0] || "Friend"));
  form.append("age", Number(userProfile.age ?? ageEl?.value ?? 18));
  form.append("mode", (Number(userProfile.age ?? ageEl?.value ?? 18) < 13) ? "child" : "adult");
  form.append("prompt", userPrompt);
  form.append("lang", currentLang);

  setStatus("Analyzing…");
  try {
    const res = await fetch("/analyze", { method: "POST", body: form });
    if (!res.ok) throw new Error(await res.text());
    const data = await res.json();
    const reply = (data.text || "I’ve received the file.").trim();

    appendBubble("coach", reply);
    addToHistory({ sender: "coach", text: reply });
    setLastCoachText(reply);

    if ((data.board && renderBoardFromJSON(data.board)) || shouldUpdateBoard(userPrompt, reply)) {
      if (!data.board) renderBoardFromText(reply);
    }

    if (voiceEnabled){ await speakInChunks(reply); startSilenceTimer(); }
    else setStatus("Voice off");
  } catch (e) {
    console.error(e);
    appendBubble("coach", "I couldn't analyze that file right now.");
    setStatus("Ready");
  }
}

// ===== [BLOCK 11] AUTH & UI STATE ============================================
function show(el) { if (el) el.style.display = "inline-block"; }
function hide(el) { if (el) el.style.display = "none"; }
function setText(el, t){ if (el) el.textContent = t; }

function unhideLoginInputs() {
  const loginFields = document.getElementById("login-form") || document.getElementById("loginFields");
  if (loginFields) loginFields.style.display = "flex";
  show(emailEl); show(passEl);
  try {
    emailEl?.setAttribute("autocomplete", "username");
    passEl?.setAttribute("autocomplete", "current-password");
  } catch {}
}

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

// --- Unified sign-in helper (used by outer Login, inner Enter Login, and Enter-key submit)
async function doSignIn() {
  const email = emailEl?.value?.trim();
  const pass  = passEl?.value?.trim();
  if (!email || !pass) { alert("Please enter both email and password"); return; }

  try {
    loginBtn && (loginBtn.disabled = true);
    const enterLoginBtn = document.getElementById("enterLogin");
    enterLoginBtn && (enterLoginBtn.disabled = true);

    setText(authStatusEl, "Signing in…");
    await signInWithEmailAndPassword(auth, email, pass);
    // onAuthStateChanged will handle the post-login UI and startFlow()
  } catch (e2) {
    const code = e2?.code || "";
    if (code === "auth/user-not-found") {
      alert("No account found for this email. Please sign up.");
      unhideSignupInputs();
      setText(authStatusEl, "Create your account");
    } else if (code === "auth/wrong-password") {
      alert("Incorrect password. Please try again."); passEl?.focus();
      setText(authStatusEl, "Not signed in");
    } else if (code === "auth/invalid-email") {
      alert("Please enter a valid email address."); emailEl?.focus();
      setText(authStatusEl, "Not signed in");
    } else {
      alert("Login failed: " + (e2?.message || e2));
      setText(authStatusEl, "Not signed in");
    }
  } finally {
    loginBtn && (loginBtn.disabled = false);
    const enterLoginBtn = document.getElementById("enterLogin");
    enterLoginBtn && (enterLoginBtn.disabled = false);
  }
}

// Robust auth state: never let a profile fetch error block UI updates
onAuthStateChanged(auth, async (user) => {
  // console.log("onAuthStateChanged:", user?.uid || null); // optional debug
  if (user) {
    try {
      currentUid = user.uid;
      setText(authStatusEl, `Signed in as ${user.email}`);

      let snap = null;
      try {
        snap = await getDoc(doc(db, "users", user.uid));
      } catch (err) {
        console.warn("User profile fetch failed (proceeding without profile):", err);
      }
      userProfile = (snap && snap.exists()) ? (snap.data() || {}) : (userProfile || {});

      // Fill DOM fields if available
      firstNameEl && (firstNameEl.value = userProfile.firstName || "");
      lastNameEl  && (lastNameEl.value  = userProfile.lastName  || "");
      ageEl       && (ageEl.value       = userProfile.age       || "");
      sexEl       && (sexEl.value       = userProfile.sex       || "");
      langEl      && (langEl.value      = userProfile.lang      || langEl.value || "en-US");

      currentLang = userProfile.lang || currentLang || "en-US";
      setStudyAge(Number(userProfile.age ?? ageEl?.value ?? 18));

      // Hide auth form controls (logged in)
      ["login-form", "loginFields", "signupFields"].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = "none";
      });
      hide(emailEl); hide(passEl);
      hide(loginBtn); hide(signupBtn); show(logoutBtn);

      if (!listening) { try { await startFlow(); } catch (e) { console.warn("startFlow error:", e); } }
    } catch (fatal) {
      console.error("Auth state handler error (continuing):", fatal);
      hide(loginBtn); hide(signupBtn); show(logoutBtn);
      ["login-form", "loginFields", "signupFields"].forEach(id => { const el = document.getElementById(id); if (el) el.style.display = "none"; });
      hide(emailEl); hide(passEl);
      setText(authStatusEl, "Signed in (profile unavailable)");
      if (!listening) { try { await startFlow(); } catch {} }
    }
  } else {
    currentUid = null;
    userProfile = {};
    show(loginBtn); show(signupBtn); hide(logoutBtn);
    ["login-form", "loginFields", "signupFields"].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.style.display = "none";
    });
    hide(emailEl); hide(passEl);
    setText(authStatusEl, "Not signed in");
    stopFlow();
  }
});

// Outer Login button: first click reveals fields; second click signs in.
loginBtn?.addEventListener("click", async (e) => {
  e.preventDefault();
  if (auth.currentUser) { if (!listening) { try { await startFlow(); } catch {} } return; }

  const loginFields  = document.getElementById("login-form") || document.getElementById("loginFields");
  const visible = loginFields && window.getComputedStyle(loginFields).display !== "none";

  if (!visible) {
    unhideLoginInputs();
    setText(authStatusEl, "Please sign in");
    emailEl?.focus();
    return;
  }

  // If visible, treat this as submit
  await doSignIn();
});

// Inner "Enter Login" button inside the form
document.getElementById("enterLogin")?.addEventListener("click", async (e) => {
  e.preventDefault();
  await doSignIn();
});

// Intercept actual form submit (e.g., pressing Enter) to prevent page reload
const loginFormEl = document.getElementById("login-form");
loginFormEl?.addEventListener("submit", async (e) => {
  e.preventDefault();
  await doSignIn();
});

signupBtn?.addEventListener("click", () => {
  unhideSignupInputs();
  setText(authStatusEl, "Create your account");
});

document.getElementById("enterSignup")?.addEventListener("click", async () => {
  const email = document.getElementById("emailSignup")?.value?.trim();
  const pass  = document.getElementById("passwordSignup")?.value?.trim();
  const firstName = firstNameEl?.value?.trim();
  const lastName  = lastNameEl?.value?.trim();
  const age  = ageEl?.value?.trim();
  const sex  = sexEl?.value;
  const lang = langEl?.value;

  if (!email || !pass || !firstName || !age || !lang) {
    alert("Please fill out all required fields."); unhideSignupInputs(); return;
  }

  try {
    const cred = await createUserWithEmailAndPassword(auth, email, pass);
    await setDoc(doc(db, "users", cred.user.uid), {
      firstName, lastName, age: parseInt(age, 10), sex, lang
    });
    alert("✅ Signup successful! Welcome to Sunny.");
  } catch (e) {
    alert("Signup failed: " + e.message); unhideSignupInputs();
  }
});

logoutBtn?.addEventListener("click", async () => {
  try { stopFlow(); await signOut(auth); } catch (e) { alert("Logout failed: " + e.message); }
});
// ===== [BLOCK 12] CHAT SEND & INPUT EVENTS ===================================
sendBtn?.addEventListener("click", async (e) => {
  e.preventDefault();
  await sendTypedMessage();
});
textEl?.addEventListener("keydown", async (e) => {
  if (e.key === "Enter") { e.preventDefault(); await sendTypedMessage(); }
});

// Voice toggle: wakes SR when turned on
voiceBtn?.addEventListener("click", async () => {
  voiceEnabled = !voiceEnabled;
  try { voiceBtn.setAttribute("aria-pressed", voiceEnabled ? "true" : "false"); } catch {}
  setStatus(voiceEnabled ? `Listening… (${currentLang})` : "Voice off");
  if (voiceEnabled) { await requestMicOnce().catch(()=>{}); ensureSRStart(0); } else { stopSR(); }
});

async function sendTypedMessage(){
  const txt = (textEl?.value || "").trim(); lastUserAction = Date.now();
  if (!txt) return;

  if (detectVietnamese(txt) && currentLang !== "vi-VN") { currentLang="vi-VN"; try { recognizer?.abort?.(); } catch{} }
  else if (!detectVietnamese(txt) && currentLang !== "en-US" && !/[^\x00-\x7F]/.test(txt)) { currentLang="en-US"; try { recognizer?.abort?.(); } catch{} }

  boardPinned = false;
  appendBubble("you", txt);
  addToHistory({ sender: "you", text: txt });
  textEl.value = "";
  sendBtn && (sendBtn.disabled = true);
  try { await chatTurn(txt); } finally { sendBtn && (sendBtn.disabled = false); textEl?.focus(); }
}
// ===== [BLOCK 13] CAMERA/UPLOAD WIRING =======================================
cameraBtn?.addEventListener("click", openCameraModal);
closeCameraBtn?.addEventListener("click", closeCameraModal);
captureBtn?.addEventListener("click", captureFrame);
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
  const file = e.target.files?.[0]; if (!file) return;
  setBoardPreviewFromFile(file);
  await sendFileToAnalyze(file, "Please help me with this file.");
  fileInput.value = "";
});

// ===== [BLOCK 14] MISC (LANG SAVE, INACTIVITY PAUSE) =========================
try {
  const savedLang = localStorage.getItem("lastPreferredLang");
  if (savedLang) { currentLang = savedLang; setStatus(voiceEnabled ? `Listening… (${currentLang})` : "Voice off"); }
} catch {}
(langEl || document.getElementById("lang"))?.addEventListener("change", () => {
  currentLang = (langEl?.value || "en-US"); try { recognizer?.abort?.(); } catch {}
  setStatus(voiceEnabled ? `Listening… (${currentLang})` : "Voice off");
  try { localStorage.setItem("lastPreferredLang", currentLang); } catch {}
});

const INACTIVITY_MS = 2 * 60 * 1000;
setInterval(() => {
  if (listening && !talking && (Date.now() - lastUserAction) > INACTIVITY_MS) {
    stopFlow();
    setStatus("Paused for inactivity");
  }
}, 15000);

// ===== [BLOCK 15] BOOT =======================================================
window.addEventListener("DOMContentLoaded", () => {
  // Ensure logout button exists (if not present in HTML)
  if (!logoutBtn && loginBtn?.parentElement) {
    const b = document.createElement("button");
    b.id = "logoutBtn"; b.className = "btn"; b.textContent = "Logout"; b.style.display = "none";
    loginBtn.parentElement.appendChild(b);
    logoutBtn = b;
  }

  // Default status
  setStatus("Idle");

  // If already signed in (e.g., refresh), onAuthStateChanged will start the flow
});
