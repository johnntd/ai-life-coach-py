// /static/modules/ui.js  (v35) — lazy DOM getters so listeners bind reliably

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

export function setStatus(msg, { toast = false, kind = 'info' } = {}) {
  const a = els.authStatus;
  if (a) a.textContent = msg || '';
  if (toast && msg) showToast(msg, kind);
}

export function setModelTag(text) {
  const m = els.model;
  if (m) m.textContent = `Model: ${text || '—'}`;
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
