// /static/modules/ui.js  (v40) — lazy DOM getters so listeners bind reliably

// Map logical names → DOM ids
const ID = {
  // status/model
  authStatus: 'authStatus',
  model: 'model',

  // board
  studyBoard: 'studyBoard',
  boardContent: 'boardContent',
  boardPreviewWrap: 'boardPreviewWrap',
  boardPreview: 'boardPreview',

  // options
  studyBtn: 'studyBtn',
  interpreterBtn: 'interpreterBtn',
  tutorBtn: 'tutorBtn',
  voiceBtn: 'voiceBtn',
  cameraBtn: 'cameraBtn',
  uploadBtn: 'uploadBtn',

  // chat
  log: 'log',
  text: 'text',
  send: 'send',

  // auth bar + dialog
  openLoginBtn: 'openLoginBtn',
  openSignupBtn: 'openSignupBtn',
  logoutBtn: 'logoutBtn',
  authDialog: 'authDialog',
  authModeTitle: 'authModeTitle',
  loginForm: 'loginForm',
  loginEmail: 'loginEmail',
  loginPassword: 'loginPassword',
  loginBtn: 'loginBtn',
  switchToSignupBtn: 'switchToSignupBtn',
  authCloseBtn1: 'authCloseBtn1',
  signupForm: 'signupForm',
  signupName: 'signupName',
  signupSex: 'signupSex',
  signupAge: 'signupAge',
  signupLang: 'signupLang',
  signupEmail: 'signupEmail',
  signupPassword: 'signupPassword',
  signupBtn: 'signupBtn',
  switchToLoginBtn: 'switchToLoginBtn',
  authCloseBtn2: 'authCloseBtn2',

  // uploads / camera
  fileInput: 'fileInput',
  cameraModal: 'cameraModal',
  cameraVideo: 'cameraVideo',
  cameraCanvas: 'cameraCanvas',
  sendSnapshotBtn: 'sendSnapshotBtn',

  // audio
  ttsAudio: 'ttsAudio',
};

// Lazy proxy: every property access does a fresh query
export const els = new Proxy({}, {
  get(_, key) {
    const id = ID[key] || String(key);
    return document.getElementById(id);
  }
});

// ----- UI helpers used around the app -----
// --- DROP-IN: ui.js (add once) ---
// --- BEGIN DROP-IN (ui.js shims) ---
window.UI = window.UI || {};

// Model badge updater shim
if (typeof UI.setModelTag !== "function") {
  UI.setModelTag = (tag) => {
    const el =
      document.querySelector("[data-model-badge]") ||
      document.getElementById("model-badge");
    if (el) el.textContent = String(tag || "").trim() || "realtime";
  };
}

// Ensure controller can always call appendCoachOnce
if (typeof window.appendCoachOnce !== "function") {
  window.appendCoachOnce = (text) => {
    if (window.UI && typeof UI.appendBubble === "function") {
      UI.appendBubble("coach", text);
      return;
    }
    // tiny fallback if appendBubble not available
    const host =
      document.querySelector("[data-chat-list]") ||
      document.getElementById("chat-list") ||
      document.getElementById("chat") ||
      document.body;
    const li = document.createElement("div");
    li.className = "bubble coach";
    li.textContent = (text || "").toString();
    host.appendChild(li);
  };
}

// If you *don't* have UI.appendBubble, provide a minimal one
if (typeof UI.appendBubble !== "function") {
  UI.appendBubble = (who, text) => {
    const host =
      document.querySelector("[data-chat-list]") ||
      document.getElementById("chat-list") ||
      document.getElementById("chat") ||
      document.body;
    const row = document.createElement("div");
    row.className = `bubble ${who === "coach" ? "coach" : "user"}`;
    row.textContent = (text || "").toString();
    host.appendChild(row);
  };
}
// --- END DROP-IN ---
if (!window.__uiModelListener) {
  window.addEventListener('ui:model', (e) => {
    const tag = String(e.detail || '').trim() || 'realtime';
    try { UI.setModelTag(tag); } catch {}
  });
  window.__uiModelListener = true;
}
// Helper if you don't already have one
function setModelLabel(txt) {
  const el = document.querySelector('[data-model-label]') || document.getElementById('modelLabel');
  if (el) el.textContent = txt;
}

window.addEventListener('rtc:model', (e) => {
  const label = (e?.detail?.model || 'realtime').toString();
  setModelLabel(label);
});

export function setStatus(msg, { toast = false, kind = 'info' } = {}) {
  const a = els.authStatus;
  if (a) a.textContent = msg || '';
  if (toast && msg) showToast(msg, kind);
}

// ui.js
export function setModelTag(tag) {
  try {
    const el = document.querySelector('[data-model-badge]');
    if (el) el.textContent = tag;
  } catch {}
}

export function setActionActive(el, on = true) {
  if (!el) return;
  el.classList.toggle('active', !!on);
  // Keep pill labels consistent if they have <b>ON/OFF</b>
  try {
    if (el.id === 'studyBtn') el.innerHTML = `🎓 Study: <b>${on ? 'ON' : 'OFF'}</b>`;
    if (el.id === 'voiceBtn') el.innerHTML = `🔊 Voice: <b>${on ? 'ON' : 'OFF'}</b>`;
    if (el.id === 'interpreterBtn') el.innerHTML = `🌐 Interpreter: <b>${on ? 'ON' : 'OFF'}</b>`;
    if (el.id === 'tutorBtn') el.innerHTML = `🧭 Tutor: <b>${on ? 'ON' : 'OFF'}</b>`;
  } catch {}
}

export function appendBubble(role, text) {
  const log = els.log; if (!log) return;
  const b = document.createElement('div');
  b.className = `bubble ${role}`;
  b.textContent = String(text || '');
  log.appendChild(b);
  // autoscroll
  try { log.scrollTop = log.scrollHeight; } catch {}
}

export function ensureBoardOpen() {
  // Your board is always visible now, but keep this to match older calls
  return !!els.studyBoard;
}

export function toast(msg) { showToast(msg, 'info'); }

// --- Realtime assistant streaming (one-engine) ---
export function beginAssistantStream(rid, initialText = "") {
  const log = els.log; if (!log || !rid) return null;
  let b = log.querySelector(`.bubble.coach[data-rid="${rid}"]`);
  if (!b) {
    b = document.createElement('div');
    b.className = 'bubble coach';
    b.dataset.rid = rid;
    b.textContent = "";
    log.appendChild(b);
  }
  if (initialText) b.textContent = initialText;
  try { log.scrollTop = log.scrollHeight; } catch {}
  return b;
}

export function appendAssistantStream(rid, delta = "") {
  const log = els.log; if (!log || !rid || !delta) return;
  let b = log.querySelector(`.bubble.coach[data-rid="${rid}"]`);
  if (!b) b = beginAssistantStream(rid, "");
  // Keep it simple: just append text; your CSS already styles .bubble.coach
  b.textContent += delta;
  try { log.scrollTop = log.scrollHeight; } catch {}
}

export function finalizeAssistantStream(rid, finalText = "") {
  const log = els.log; if (!log || !rid) return;
  const b = log.querySelector(`.bubble.coach[data-rid="${rid}"]`);
  if (!b) return;
  if (finalText) b.textContent = finalText; // ensure exact final text
  b.dataset.final = "1";
  try { log.scrollTop = log.scrollHeight; } catch {}
}

// --- tiny toast ---
let toastTimer = 0;
function showToast(message, kind = 'info') {
  try { clearTimeout(toastTimer); } catch {}
  let t = document.getElementById('___toast');
  if (!t) {
    t = document.createElement('div');
    t.id = '___toast';
    Object.assign(t.style, {
      position: 'fixed', left: '50%', bottom: '18px', transform: 'translateX(-50%)',
      padding: '10px 14px', borderRadius: '10px', zIndex: 10000,
      background: kind === 'error' ? '#5f1f2a' : (kind === 'success' ? '#1f5f2a' : '#103051'),
      color: '#cfe7ff', border: '1px solid #24455f', boxShadow: '0 6px 16px rgba(0,0,0,.3)'
    });
    document.body.appendChild(t);
  }
  t.textContent = message;
  t.style.opacity = '1';
  toastTimer = setTimeout(() => { t.style.opacity = '0'; }, 1800);
}
