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
  const el = g.document?.querySelector('#board-root, [data-board-root]');
  if (!el) return;
  el.style.setProperty('display', 'block', 'important');
  el.style.setProperty('visibility', 'visible', 'important');
  el.style.setProperty('opacity', '1', 'important');
  el.style.setProperty('pointer-events', 'auto', 'important');
  el.style.setProperty('z-index', '9999', 'important');
}

function ensureDrawRootVisible() {
  const el = g.document?.querySelector('#draw-root, [data-draw-root]');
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

  // Last-resort visual so we SEE something even without the UI module
  const root = g.document?.querySelector('#board-root, [data-board-root]');
  if (root) {
    const safe = (s) => String(s).replace(/[&<>]/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[m]));
    root.innerHTML = `<div style="padding:12px;font:14px/1.4 system-ui,sans-serif">
      <div style="margin-bottom:8px;font-weight:600">Study Board (debug fallback)</div>
      <pre style="white-space:pre-wrap;margin:0">${safe(JSON.stringify(board, null, 2))}</pre>
    </div>`;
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
    const API = getAPI();
    const out = API?.chat
      ? await API.chat({ text, actor: 'assistant', derive_board: true })
      : await fetchJSON('/chat', { text, actor: 'assistant', derive_board: true });
    if (out?.board) {
      g.dispatchEvent(new CustomEvent('board:set', { detail: out.board }));
      fallbackRenderBoard(out.board);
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
    deriveBoardFromAssistant(text);
  };

  // User final → bubble + history
  const onUser = (payload) => {
    const text = (payload && (payload.text || payload.value)) ||
                 (payload && payload.detail && (payload.detail.text || payload.detail.value));
    if (!text || skipUser(text)) return;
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

  // DOM fallbacks (sr.js now dispatches these too)
  g.addEventListener('assistant-final',  (ev) => onAssistant(ev), { passive: true });
  g.addEventListener('rtc:assistant-final', (ev) => onAssistant(ev), { passive: true });
  g.addEventListener('speech:final',     (ev) => onUser(ev),      { passive: true });
  g.addEventListener('sr:user-final',    (ev) => onUser(ev),      { passive: true });

  SR.on('error', (e) => {
    warn('SR error', e);
    g.dispatchEvent(new CustomEvent('toast', { detail: { kind: 'warn', text: 'Voice connection issue. You can still chat.' }}));
  });

  wireRealtime._wired = true;
}

// ----------------- NAMED EXPORTS (what app.js calls) -----------------
export async function handleUserTurn(input) {
  const msg = String(input || '').trim();
  if (!msg) return;

  // Render the user’s bubble immediately
  try {
    const UI = g.UI;
    if (UI && typeof UI.appendBubble === 'function') {
      UI.appendBubble('user', msg);
    }
  } catch {}
  pushHistory('user', msg);

  // Send to the /chat endpoint; API.chat auto-fills uid/age/lang/etc.
  let out = null;
  try {
    const API = getAPI();
    out = API?.chat ? await API.chat({ text: msg }) : await fetchJSON('/chat', { text: msg });
  } catch (e) {
    warn('handleUserTurn chat failed', e);
  }

  // Render assistant reply and update history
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

    // NOTE: leaving your TTS path untouched (project rule: no audio edits)
    const st = getState();
    if (st && st.voiceEnabled) {
      const voice = st.ttsVoice || 'alloy';
      import('tts').then(({ speak }) => {
        speak(replyText, voice);
        markCoach(replyText);
      }).catch(() => {});
    }
  }

  // Update board if present
  if (out && out.board) {
    g.dispatchEvent(new CustomEvent('board:set', { detail: out.board }));
    fallbackRenderBoard(out.board); // ← ensure visible + render even if no listener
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

