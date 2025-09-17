/* static/modules/controller.js
 *
 * Sunny Controller — orchestrates a turn:
 * 1) Realtime (SR) speaks first and emits 'assistant-final' (text line)
 * 2) We render the bubble (UI handles that), then call /chat to derive a Study Board
 * 3) If server returns a board, we dispatch 'board:set' so board.js renders it
 *
 * Sunny Controller — orchestration shim expected by app.js and auth.js
 * PUBLIC API (do not rename):
 *   - named exports: initController, afterLoginBootstrap
 *   - default export: { initController, afterLoginBootstrap }
 *   - global: window.Ctrl.{initController, afterLoginBootstrap}
 *
 * Responsibilities:
 *  - Wire Realtime (SR) events to chat bubbles and Study Board derivation
 *  - Forward board events to /chat (study:true) and render returned board
 *  - Maintain a short rolling history for server context
 *
 * Zero duplication: we reuse UI/board/api modules if present, otherwise fetch directly.
 * This file intentionally avoids duplicating logic in other modules.
 * It wires SR ↔ UI ↔ /chat and forwards board events back to /chat.
 */

const g = (typeof window !== 'undefined') ? window : self;
const LOG = '[controller]';
const log  = (...a) => console.log(LOG, ...a);
const warn = (...a) => console.warn(LOG, ...a);
const err  = (...a) => console.error(LOG, ...a);
import { getState, markCoach } from 'state';
// IMPORTANT: Read SR/API dynamically (sr.js may load after this file)
const getSR  = () => g.SR || null;
const getAPI = () => g.API || null;

// Session meta + short rolling history for /chat board_event routing
const HISTORY_MAX = 12;
const history = []; // {role, content, t}
let meta = {
  uid: '', name: '', age: 18, mode: 'adult',
  lang: 'en-US', profile_lang: 'en-US',
  study: true, prefs: {}, memory: {}
};

// Realtime helper (add THIS here)
function isRealtimeOpen(SR) {
  return !!SR && (
    (typeof SR.isOpen === 'function' && SR.isOpen()) ||
    SR.state === 'open' ||
    (SR.dc && SR.dc.readyState === 'open')
  );
}

// --- de-dupe guards (module scope) ---
let __lastUserText = '', __lastUserTs = 0;
const __seenAssistantIds = new Set();

function onUser(ev) {
  const t = (ev?.detail?.text || ev?.detail?.value || '').trim();
  if (!t) return;
  const now = Date.now();
  // Skip rapid duplicates from multiple events for the same utterance
  if (t === __lastUserText && (now - __lastUserTs) < 300) return;
  __lastUserText = t; __lastUserTs = now;

  try {
    const UI = g.UI;
    if (UI && typeof UI.appendBubble === 'function') UI.appendBubble('user', t);
  } catch {}
  try { pushHistory('user', t); } catch {}
}

function onAssistant(ev) {
  const text = (ev?.detail?.text || ev?.detail?.value || '').trim();
  const id = ev?.detail?.id || ev?.detail?.response_id || '';
  if (id) {
    if (__seenAssistantIds.has(id)) return;
    __seenAssistantIds.add(id);
  }
  if (!text) return;

  try {
    const UI = g.UI;
    if (UI && typeof UI.appendBubble === 'function') UI.appendBubble('coach', text);
  } catch {}
  try {
    pushHistory('assistant', text);
    window.__lastCoachText = text;
    markCoach?.(text);
  } catch {}
}


function pushHistory(role, content) {
  history.push({ role, content: String(content || ''), t: Date.now() });
  while (history.length > HISTORY_MAX) history.shift();
}

function normalizeProfile(p = {}) {
  const name = (p.name || p.displayName || '').trim();
  const lang = (p.lang || p.profile_lang || 'en-US').trim();
  const age  = Number.isFinite(+p.age) ? +p.age : 18;
  const mode = p.mode || (age < 13 ? 'child' : age < 18 ? 'teen' : 'adult');
  return {
    uid: p.uid || '', name, age, mode,
    lang, profile_lang: p.profile_lang || lang,
    study: true, prefs: p.prefs || {}, memory: p.memory || {}
  };
}

// UI helpers
function ensureBoardRootVisible() {
  let el = g.document?.querySelector('#board-root, [data-board-root]');
  if (!el && g.document?.body) {
    el = g.document.createElement('div');
    el.id = 'board-root';
    el.setAttribute('data-board-root', '');
    // keep it in normal flow so layouts can place it; adjust if you want overlay
    el.style.position = 'relative';
    el.style.minHeight = '160px';
    g.document.body.appendChild(el);
  }
  if (!el) return;
  el.style.setProperty('display', 'block', 'important');
  el.style.setProperty('visibility', 'visible', 'important');
  el.style.setProperty('opacity', '1', 'important');
  el.style.setProperty('pointer-events', 'auto', 'important');
  el.style.setProperty('z-index', '9999', 'important');
}

function ensureDrawRootVisible() {
  let el = g.document?.querySelector('#draw-root, [data-draw-root]');
  if (!el && g.document?.body) {
    el = g.document.createElement('div');
    el.id = 'draw-root';
    el.setAttribute('data-draw-root', '');
    el.style.position = 'relative';
    el.style.minHeight = '220px';
    el.style.marginTop = '8px';
    g.document.body.appendChild(el);
  }
  if (!el) return;
  el.style.setProperty('display', 'block', 'important');
  el.style.setProperty('visibility', 'visible', 'important');
  el.style.setProperty('opacity', '1', 'important');
  el.style.setProperty('pointer-events', 'auto', 'important');
  el.style.setProperty('z-index', '10000', 'important');
}

function fallbackRenderBoard(board) {
  ensureBoardRootVisible();
  ensureDrawRootVisible();

  const Board = g.Board;
  if (Board && typeof Board.render === 'function') {
    try { Board.render(board); } catch (e) { warn('Board.render failed', e); }
    return;
  }
  const UI = g.UI;
  if (UI && UI.Board && typeof UI.Board.render === 'function') {
    try { UI.Board.render(board); } catch (e) { warn('UI.Board.render failed', e); }
    // one-time drawing layer init if available
    if (UI.Draw && typeof UI.Draw.init === 'function' && !UI.Draw._mounted) {
      try { UI.Draw.init(g.document?.querySelector('#draw-root, [data-draw-root]') || null); UI.Draw._mounted = true; } catch (e) { warn('UI.Draw.init failed', e); }
    }
    return;
  }

  // --- Last-resort Study Board visualization ---
  const root = g.document?.querySelector('#board-root, [data-board-root]');
  if (root) {
    const safe = (s) => String(s).replace(/[&<>]/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[m]));
    root.innerHTML = `<div style="padding:12px;font:14px/1.4 system-ui,sans-serif;border:1px solid #ddd;border-radius:8px;background:#fff">
      <div style="margin-bottom:8px;font-weight:600">Study Board (debug fallback)</div>
      <pre style="white-space:pre-wrap;margin:0;max-height:240px;overflow:auto">${safe(JSON.stringify(board, null, 2))}</pre>
    </div>`;
  }

  // --- Minimal Drawing fallback if no UI.Draw ---
  const drawHost = g.document?.querySelector('#draw-root, [data-draw-root]');
  if (drawHost && !g.__simpleDrawMounted) {
    try {
      const c = g.document.createElement('canvas');
      c.id = 'draw-canvas-fallback';
      c.style.width = '100%';
      c.style.height = '260px';
      c.style.border = '1px solid #ddd';
      c.style.borderRadius = '8px';
      c.style.background = '#fff';
      drawHost.innerHTML = '';
      drawHost.appendChild(c);

      const ctx = c.getContext('2d');
      let drawing = false, lastX = 0, lastY = 0;

      const sizeCanvas = () => {
        const rect = c.getBoundingClientRect();
        const ratio = g.devicePixelRatio || 1;
        c.width = Math.max(1, Math.floor(rect.width * ratio));
        c.height = Math.max(1, Math.floor(parseFloat(c.style.height) * ratio));
        ctx.scale(ratio, ratio);
        ctx.lineJoin = ctx.lineCap = 'round';
        ctx.lineWidth = 3;
        ctx.strokeStyle = '#111';
      };
      sizeCanvas();
      g.addEventListener('resize', () => { sizeCanvas(); });

      const pos = (e) => {
        if (e.touches && e.touches[0]) return { x: e.touches[0].clientX - c.getBoundingClientRect().left, y: e.touches[0].clientY - c.getBoundingClientRect().top };
        return { x: e.clientX - c.getBoundingClientRect().left, y: e.clientY - c.getBoundingClientRect().top };
      };

      const down = (e) => { drawing = true; const p = pos(e); lastX = p.x; lastY = p.y; e.preventDefault(); };
      const move = (e) => {
        if (!drawing) return;
        const p = pos(e);
        ctx.beginPath(); ctx.moveTo(lastX, lastY); ctx.lineTo(p.x, p.y); ctx.stroke();
        lastX = p.x; lastY = p.y; e.preventDefault();
      };
      const up = () => { drawing = false; };

      c.addEventListener('mousedown', down); c.addEventListener('mousemove', move); g.addEventListener('mouseup', up);
      c.addEventListener('touchstart', down, { passive:false }); c.addEventListener('touchmove', move, { passive:false }); c.addEventListener('touchend', up);

      g.__simpleDrawMounted = true;
    } catch (e) {
      warn('simple draw fallback failed', e);
    }
  }
}



function emitAssistantLine(text) {
  const id = 'resp_' + Math.random().toString(36).slice(2);
  const message = String(text || '');
  try {
    const UI = g.UI;
    if (UI && typeof UI.appendBubble === 'function') {
      UI.appendBubble('coach', message);
    }
  } catch {}
  g.dispatchEvent(new CustomEvent('assistant-final', { detail: { id, text: message } }));
  pushHistory('assistant', message);
}

async function fetchJSON(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { res, json });
  return json;
}

async function deriveBoardFromAssistant(text) {
  try {
    // Send full context like submitBoardEvent so server can derive a board
    const payload = {
      uid: meta.uid,
      name: meta.name,
      age: meta.age,
      mode: meta.mode,
      prefs: meta.prefs,
      history: history.map(h => ({ role: h.role, content: h.content, t: h.t })),
      lang: meta.lang,
      profile_lang: meta.profile_lang,
      interpreter: false,
      no_lang_guess: true,
      study: true,
      memory: meta.memory,
      text: String(text || ''),
      actor: 'assistant',
      derive_board: true
    };

    const API = getAPI();
    const out = API?.chat ? await API.chat(payload) : await fetchJSON('/chat', payload);

    if (out?.board) {
      g.dispatchEvent(new CustomEvent('board:set', { detail: out.board }));
      fallbackRenderBoard(out.board);
    } else {
      // Optional debug so we know derivation ran but nothing returned
      // console.debug('[board] derive: no board in response');
      console.debug('[board] derive result keys:', out ? Object.keys(out) : 'null');
    }
  } catch (e) {
    warn('derive failed', e);
  }
}

async function submitBoardEvent(evDetail) {
  const payload = {
    uid: meta.uid,
    name: meta.name,
    age: meta.age,
    mode: meta.mode,
    prefs: meta.prefs,
    history: history.map(h => ({ role: h.role, content: h.content, t: h.t })),
    lang: meta.lang,
    profile_lang: meta.profile_lang,
    interpreter: false,
    no_lang_guess: true,
    study: true,
    memory: meta.memory,
    board_event: evDetail
  };

  try {
    const API = getAPI();
    const out = API?.chat ? await API.chat(payload) : await fetchJSON('/chat', payload);
    if (out?.reply) emitAssistantLine(out.reply);
    if (out?.board) {
      g.dispatchEvent(new CustomEvent('board:set', { detail: out.board }));
      fallbackRenderBoard(out.board); // ← ensure visible + render even if no listener
    }
  } catch (e) {
    warn('submitBoardEvent failed', e);
  }
}

// Wait up to ms (default 4s) for SR to appear with the methods we need
async function waitForSR(ms = 4000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const SR = getSR();
    if (SR && typeof SR.on === 'function') return SR;
    await new Promise(r => setTimeout(r, 50));
  }
  return null;
}

async function wireRealtime() {
  if (wireRealtime._wired) return; // avoid duplicate listeners
  let SR = getSR();
  if (!SR || typeof SR.on !== 'function') {
    warn('SR not ready; waiting…');
    SR = await waitForSR(4000);
  }
  if (!SR || typeof SR.on !== 'function') {
    warn('SR not available; realtime disabled');
    return;
  }

  // Dedupe helpers (avoid double fire when both SR and DOM emit)
  const makeDeduper = () => {
    let last = '', at = 0;
    return (text) => {
      if (!text) return false;
      const now = Date.now();
      if (text === last && (now - at) < 250) return true;
      last = text; at = now; return false;
    };
  };
  const skipUser = makeDeduper();
  const skipAsst = makeDeduper();

  // Assistant → bubble → derive board
  const onAssistant = (payload) => {
    const text = (payload && payload.text) || (payload && payload.detail && payload.detail.text);
    if (!text || skipAsst(text)) return;
    emitAssistantLine(text);
    // Once the assistant replies, let mic take over again.
    window.__preferTypedUntil = 0;
    deriveBoardFromAssistant(text);
  };

  // User final → bubble + history (typed-safe, no duplicates)
  const onUser = (payload) => {
    const text = (payload && (payload.text || payload.value)) ||
                 (payload && payload.detail && (payload.detail.text || payload.detail.value));
    if (!text || skipUser(text)) return;

    const src = (payload && payload.source) ||
                (payload && payload.detail && payload.detail.source);
    const isTyped = (src === 'typed');

    // If we're in the typed-priority window, suppress *only* mic/STT turns.
    if (!isTyped && window.__preferTypedUntil && Date.now() < window.__preferTypedUntil) {
      try { console.debug('[controller] suppress STT during typed-priority', text); } catch {}
      return;
    }

    // Append exactly once for both typed and mic turns.
    pushHistory('user', text);
    try {
      const UI = g.UI;
      if (UI && typeof UI.appendBubble === 'function') {
        UI.appendBubble('user', text);
      }
    } catch {}
  };

  // SR bus
  SR.on('assistant-final', onAssistant);
  SR.on('speech:final', onUser);
  SR.on('sr:user-final', onUser);

// --- Typed priority guard: suppress mic 'user-final' right after a typed send ---
(function installTypedPriorityGuard(){
  if (window.__typedGuardInstalled) return;
  window.__typedGuardInstalled = true;
  const active = () => (window.__preferTypedUntil && Date.now() < window.__preferTypedUntil);
  const maybeStop = (name, e) => {
    if (!active()) return false;
    if (e?.detail?.source === 'typed') return false; // let our synthetic typed through
    try { console.debug('[controller] suppress STT during typed-priority', e?.detail?.text); } catch {}
    e.stopImmediatePropagation?.(); e.stopPropagation?.(); e.preventDefault?.();
    return true;
  };
  window.addEventListener('sr:user-final', (e)=>{ if (maybeStop('sr:user-final', e)) return; }, true);
  window.addEventListener('speech:final',  (e)=>{ if (maybeStop('speech:final',  e)) return; }, true);
  window.addEventListener('assistant-final', ()=>{ window.__preferTypedUntil = 0; }, true);
})();

  // DOM fallbacks (sr.js now dispatches these too)
g.addEventListener('sr:user-final',      onUser,      { passive: true });
// OPTIONAL: if you must keep speech:final (older builds), gate it via the de-duper
// g.addEventListener('speech:final',    onUser,      { passive: true });

g.addEventListener('assistant-final',    onAssistant, { passive: true });
// If your stack sometimes emits rtc:assistant-final as well, leave this; onAssistant dedupes by id:
g.addEventListener('rtc:assistant-final', onAssistant, { passive: true });
  SR.on('error', (e) => {
    warn('SR error', e);
    g.dispatchEvent(new CustomEvent('toast', { detail: { kind: 'warn', text: 'Voice connection issue. You can still chat.' }}));
  });

  wireRealtime._wired = true;
}

// ----------------- NAMED EXPORTS (what app.js calls) -----------------
// retry Realtime send a few times to ride out brief DC timing hiccups
async function sendRTWithRetry(SR, msg, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = SR.sendText(msg);
      if (r && typeof r.then === 'function') {
        const v = await r.catch(() => false);
        if (v !== false) return true;
      } else if (r !== false) {
        return true; // treat undefined as success
      }
    } catch {}
    await new Promise(res => setTimeout(res, 80 * (i + 1)));
  }
  return false;
}

export async function handleUserTurn(input) {
  const msg = String(input || '').trim();
  if (!msg) return;

  let _typedBubbleShown = false;

  // ---- Prefer Realtime only if it's truly open ----
  try {
    const SR = (typeof getSR === 'function') ? getSR() : (window.SR || globalThis.SR);

    // Inline, defensive “is realtime open?” check (no external helper needed)
    const dcOpen =
      !!SR && (
        (typeof SR.isOpen === 'function' && SR.isOpen()) ||
        SR.state === 'open' ||
        SR.readyState === 'open' ||
        (SR.dc && SR.dc.readyState === 'open') ||
        (SR.rtc && SR.rtc.dc && SR.rtc.dc.readyState === 'open')
      );

    const canRT = !window.__rtDisabled && SR && (typeof SR.sendText === 'function');

if (canRT) {
  // Prefer typed over any late mic finals.
  window.__preferTypedUntil = Date.now() + 2000;

  let sent = false;
  try { sent = (SR.sendText(msg) === true); } catch {}

  if (sent) {
    const detail = { route: 'typed', type: 'stt', text: msg, value: msg, conf: 1, source: 'typed' };
    try { window.dispatchEvent(new CustomEvent('sr:user-final', { detail })); } catch {}
    return; // reply + board will flow via RT events
  }

  // Not sent yet (likely DC not open). Retry once when DC opens; avoid REST to prevent restart.
  if (typeof SR.on === 'function') {
    const onOpenOnce = () => {
      try { SR.off?.('open', onOpenOnce); SR.off?.('dc:open', onOpenOnce); } catch {}
      try {
        if (SR.sendText(msg) === true) {
          const detail = { route: 'typed', type: 'stt', text: msg, value: msg, conf: 1, source: 'typed' };
          try { window.dispatchEvent(new CustomEvent('sr:user-final', { detail })); } catch {}
        } else {
          // Still not sent—inform the user instead of REST fallback (prevents context restart).
          g.dispatchEvent(new CustomEvent('toast', {
            detail: { kind: 'warn', text: 'Voice not ready yet—please try sending again.' }
          }));
        }
      } catch {}
    };
    try { SR.on('open', onOpenOnce); } catch {}
    try { SR.on?.('dc:open', onOpenOnce); } catch {}
    return;
  }

  // If SR has no event API, fall through to REST (last resort).
}
  } catch {}

  // ---- REST fallback (shows the bubble immediately) ----
  try {
    const UI = g.UI;
    if (UI && typeof UI.appendBubble === 'function') {
      UI.appendBubble('user', msg);
      _typedBubbleShown = true;
    }
  } catch {}
  pushHistory('user', msg);

  let out = null;
  try {
    const API = getAPI();
    const body = { user_text: msg, text: msg };
    out = API?.chat ? await API.chat(body) : await fetchJSON('/chat', body);
  } catch (e) {
    warn('handleUserTurn chat failed', e);
  }

  if (out && out.reply) {
    const replyText = String(out.reply || '');
    try {
      const UI = g.UI;
      if (UI && typeof UI.appendBubble === 'function') {
        UI.appendBubble('coach', replyText);
      }
    } catch {}
    pushHistory('assistant', replyText);

    window.__lastCoachText = replyText;
    markCoach(replyText);

    // Speak only in REST fallback; RT path already speaks.
    const st = getState();
    if (st && st.voiceEnabled) {
      const voice = st.ttsVoice || 'alloy';
      import('tts').then(({ speak }) => speak(replyText, voice)).catch(() => {});
    }
  }

  if (out && out.board) {
    g.dispatchEvent(new CustomEvent('board:set', { detail: out.board }));
    try { typeof fallbackRenderBoard === 'function' && fallbackRenderBoard(out.board); } catch {}
  }
}
export async function initController() {
  try {
    await wireRealtime();
    // Board wire-up (idempotent)
    g.addEventListener('board:event', (ev) => {
      const detail = ev?.detail;
      if (!detail) return;
      submitBoardEvent(detail);
    }, { passive: true });

    log('initController {}');
  } catch (e) {
    err('initController failed', e);
  }
}

export async function afterLoginBootstrap(profile) {
  // merge incoming profile with state
  try {
    const st = getState();
    const fallback = {
      uid: st.uid || '',
      name: ((st.profile && st.profile.name) ||
             (st.user && st.user.displayName) ||
             (st.user && st.user.email) || '').trim(),
      age: st.age || 18,
      lang: st.profileLang || st.currentLang || 'en-US',
      profile_lang: st.profileLang || st.currentLang || 'en-US',
      learningLang: st.learningLang || (st.profile?.learningLang ?? ''),
      secondLang:   st.secondLang   || (st.profile?.secondLang ?? ''),
      mode: st.mode || (st.age < 13 ? 'child' : st.age < 18 ? 'teen' : 'adult'),
      prefs: st.prefs || {},
      memory: { plan_json: st.plan_json, last_assessed_at: st.last_assessed_at }
    };
    const merged = Object.assign({}, fallback, profile || {});
    meta = normalizeProfile(merged);
  } catch {
    meta = normalizeProfile(profile || {});
  }

  log('afterLoginBootstrap', {
    uid:  meta.uid,
    name: meta.name,
    age:  meta.age,
    lang: meta.lang,
    mode: meta.mode
  });

  // Start the realtime session and attach listeners.
  const SR = await waitForSR(4000);
  if (SR?.init) {
    try {
      await SR.init({
        name: meta.name,
        age:  meta.age,
        lang: meta.lang,
        model: 'gpt-4o-realtime-preview-2024-12-17'
      });
      // This ensures 'assistant-final' and 'speech:final' events continue to flow.
      await wireRealtime();
    } catch (e) {
      warn('SR.init failed', e);
      // Force text-only path until next reload/login so handleUserTurn falls back to REST.
      window.__rtDisabled = true;
      g.dispatchEvent(new CustomEvent('toast', {
        detail: { kind: 'warn', text: 'Voice unavailable. Falling back to chat.' }
      }));
    }
  }
}

// ----------------- DEFAULT EXPORT (for default import style) -----------------
const defaultExport = { initController, afterLoginBootstrap, handleUserTurn, version: '1.3-dynSR' };
export default defaultExport;
// ----------------- GLOBAL COMPAT (for code using window.Ctrl) ----------------
g.Ctrl = g.Ctrl || {};
g.Ctrl.initController = initController;
g.Ctrl.afterLoginBootstrap = afterLoginBootstrap;
g.Ctrl.handleUserTurn = handleUserTurn;
g.Ctrl.version = '1.3-dynSR';

log('loaded and global.Ctrl ready');

// For debugging only (remove if you prefer quiet logs)

// ===== Sunny DeepTrace v2 (embed-safe) =====
(() => {
  const W = window;
  W.__deepTrace = W.__deepTrace || { cnt: 0, logs: [] };
  const log = (tag, data) => {
    const t = { ts: Date.now(), tag, data };
    W.__deepTrace.logs.push(t);
    // eslint-disable-next-line no-console
    console.debug(`[TRACE:${(++W.__deepTrace.cnt)}] ${tag}`, data);
  };

  // Always listen for DOM CustomEvents
  ['speech:final','sr:user-final','assistant-final','rtc:assistant-final','board:set']
    .forEach(ev => {
      W.addEventListener(ev, e => log(`DOM:${ev}`, e.detail ?? e));
    });

  // Try to wrap UI + Board once they exist
  function hookUI() {
    try {
      if (W.UI && typeof W.UI.appendBubble === 'function' && !W.UI.__appendBubbleWrapped) {
        const orig = W.UI.appendBubble.bind(W.UI);
        W.UI.appendBubble = function(role, text) {
          log('UI:appendBubble', { role, text });
          return orig(role, text);
        };
        W.UI.__appendBubbleWrapped = true;
        log('UI:appendBubble:wrapped', null);
      }
      const wrapRender = (obj, name) => {
        if (obj && typeof obj[name] === 'function' && !obj[`__${name}Wrapped`]) {
          const orig = obj[name].bind(obj);
          obj[name] = function(payload) {
            log(`${name}`, { preview: (payload && (payload.type || payload.title || Object.keys(payload||{}).slice(0,4))) });
            return orig(payload);
          };
          obj[`__${name}Wrapped`] = true;
          log(`${name}:wrapped`, null);
        }
      };
      wrapRender(W.UI?.Board, 'render');
      wrapRender(W.Board, 'render');
    } catch (e) {
      log('UI:wrap-failed', String(e));
    }
  }

  // Try to hook SR bus once it exists
  function hookSR() {
    try {
      if (W.SR && typeof W.SR.on === 'function' && !W.__deepTraceHookedSR) {
        const SR = W.SR;
        const add = (name) => SR.on(name, (p) => log(`SR:${name}`, p));
        ['speech:final','sr:user-final','assistant-final','error'].forEach(add);
        W.__deepTraceHookedSR = true;
        log('SR:hooked', Object.keys(SR).filter(k => typeof SR[k] === 'function'));
      }
    } catch (e) {
      log('SR:hook-failed', String(e));
    }
  }

  // Initial attempt + poll for late-loaded modules (up to ~8s)
  hookUI(); hookSR();
  let tries = 0;
  const poll = setInterval(() => {
    hookUI(); hookSR();
    if (++tries > 80 || (W.__deepTraceHookedSR && W.UI?.__appendBubbleWrapped)) {
      clearInterval(poll);
    }
  }, 100);

  log('Probe:installed', {
    UI_present: !!W.UI,
    SR_present: !!W.SR,
    chat_append_wrapped: !!(W.UI && W.UI.__appendBubbleWrapped),
  });
})();

