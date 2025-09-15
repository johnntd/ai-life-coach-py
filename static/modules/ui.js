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
// Make sure board:set is wired exactly once
if (!window.__boardSetListenerInstalled) {
  window.addEventListener('board:set', (e) => {
    try { UI && UI.Board && UI.Board.render && UI.Board.render((e && e.detail && e.detail.board) || {}); }
    catch (err) { console.warn('[ui] board:set → UI.Board.render failed', err); }
  });
  window.__boardSetListenerInstalled = true;
}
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
// --- Study Board visibility + safe render shim (loop-proof) ---
(function () {
  const SELECTOR = '#boardContent, #studyBoard #boardContent, #studyBoard, #board, #study-board, [data-role="board"]';

  function ensureRoot() {
    let root = document.querySelector(SELECTOR);
    if (!root) {
      root = document.createElement('div');
      root.id = 'study-board';
      document.body.appendChild(root);
    }
    return root;
  }

  function showRoot() {
    const root = ensureRoot();
    root.style.visibility = 'visible';
    root.style.display = 'block';
    root.style.opacity = '1';
    root.style.pointerEvents = 'auto';
    root.style.zIndex = '2147483647';
    return root;
  }

  // Pure DOM renderer (no controller calls here)
  function domRender(board) {
    const root = showRoot();
    if (!board) { root.innerHTML = ''; return; }

    // very small, safe fallback view
    root.innerHTML = '';
    if (board.title) {
      const h = document.createElement('div');
      h.textContent = board.title;
      h.style.fontWeight = '700';
      h.style.marginBottom = '8px';
      root.appendChild(h);
    }
    (board.blocks || []).forEach(b => {
      const d = document.createElement('div');
      d.style.margin = '6px 0';
      if (b.type === 'text') d.textContent = b.md || b.text || '';
      else if (b.type === 'image' && b.url) {
        const img = document.createElement('img');
        img.src = b.url;
        img.alt = b.alt || '';
        img.style.maxWidth = '100%';
        d.appendChild(img);
      } else {
        d.textContent = b.text || b.md || JSON.stringify(b);
      }
      root.appendChild(d);
    });
  }

  function setUIRenderer(fn) {
    window.UI = window.UI || {};
    UI.Board = UI.Board || {};
    UI.Board.render = fn;
    // mirror to window.Board.render for legacy callers
    window.Board = window.Board || {};
    window.Board.render = fn;
  }

  function install() {
    const controllerRender = typeof window.__renderBoard === 'function' ? window.__renderBoard : null;
    const currentUI =
      (window.UI && UI.Board && typeof UI.Board.render === 'function') ? UI.Board.render :
      (window.Board && typeof window.Board.render === 'function') ? window.Board.render :
      null;

    // If UI renderer is literally controller.__renderBoard, that's a recursion trap.
    if (currentUI === controllerRender) {
      setUIRenderer((board) => domRender(board));
      return;
    }

    // If we already have a UI renderer that is not the controller one, wrap it to
    // (a) ensure visibility and (b) avoid accidental bounce into __renderBoard
    if (currentUI && !currentUI.__boardSafeWrapped) {
      const original = currentUI;
      const wrapped = function (board) {
        showRoot();
        // Safety: if someone later reassigns original to __renderBoard, fall back to DOM.
        if (original === window.__renderBoard) return domRender(board);
        try { return original(board); } catch (e) {
          console.warn('[ui] UI.Board.render original failed, falling back to DOM', e);
          return domRender(board);
        }
      };
      wrapped.__boardSafeWrapped = true;
      setUIRenderer(wrapped);
      return;
    }

    // Nothing usable yet → install DOM renderer
    setUIRenderer((board) => domRender(board));
  }

  // Install now and on load (covers different script orders)
  install();
  window.addEventListener('load', install);

  // Events always route to UI.Board.render (never to __renderBoard)
  function onSet(e) {
    const board = e?.detail?.board ?? e?.detail;
    (window.UI?.Board?.render || domRender)(board);
  }
  window.addEventListener('board:set', onSet);
  window.addEventListener('set_board', onSet);
})();
// --- Drop-in: Study Board render shim (paste at end of ui.js) ---
(() => {
  // Find or create a visible board root
  function ensureBoardRoot() {
    const sel = '#studyBoard, #study-board, #boardContent, #boardPreview, #board, [data-role="board"]';
    let root = document.querySelector(sel);
    if (!root) {
      root = document.createElement('div');
      root.id = 'study-board';
      document.body.appendChild(root);
    }
    // Make sure it’s actually visible and clickable
    root.style.visibility = 'visible';
    root.style.display = 'block';
    root.style.opacity = '1';
    root.style.pointerEvents = 'auto';
    root.style.zIndex = '2147483647';
    return root;
  }

  function clearBoard() {
    const root = ensureBoardRoot();
    if (root) root.innerHTML = '';
  }

  function renderBoardSafe(board) {
    if (!board) return;
    const root = ensureBoardRoot();
    root.innerHTML = '';

    // Minimal, loop-free fallback rendering (don’t call UI.Board.render here!)
    if (board.title) {
      const h = document.createElement('div');
      h.textContent = board.title;
      h.style.fontWeight = '700';
      h.style.margin = '8px 0';
      root.appendChild(h);
    }
    (board.blocks || []).forEach(b => {
      const d = document.createElement('div');
      if (b.type === 'text') d.textContent = b.md || b.text || '';
      else d.textContent = b.text || b.md || JSON.stringify(b);
      d.style.margin = '6px 0';
      root.appendChild(d);
    });
  }

  // Expose ONLY if not already provided by your app
  window.UI = window.UI || {};
  UI.Board = UI.Board || {};
  if (typeof UI.Board.render !== 'function') UI.Board.render = renderBoardSafe;
  if (typeof UI.Board.clear !== 'function') UI.Board.clear = clearBoard;

  window.Board = window.Board || {};
  if (typeof Board.render !== 'function') Board.render = renderBoardSafe;
  if (typeof Board.clear !== 'function') Board.clear = clearBoard;

  // Accept both event names; do not re-emit anything to avoid loops
  window.addEventListener('board:set', (e) => {
    const board = e?.detail?.board ?? e?.detail;
    renderBoardSafe(board);
  });
  window.addEventListener('set_board', (e) => {
    const board = e?.detail?.board ?? e?.detail;
    renderBoardSafe(board);
  });
})();