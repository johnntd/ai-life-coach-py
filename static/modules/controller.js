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
// --- Simple prompt state + grader (drop-in) ---
(function installLocalGrader(){
  // current question: { mode, answerKey, options[], id }
  window.__currentQ = null;

  // Heuristic: extract the first graded block from a board
  function pickQuestionFromBoard(board){
    if (!board || !Array.isArray(board.blocks)) return null;
    const b = board.blocks.find(x => x && (x.type === 'quiz' || x.type === 'input'));
    if (!b) return null;

    // flexible answer fields supported: answer_key | answer | answers | correct | correct_index
    const ak = (b.answer_key ?? b.answer ?? b.correct ?? null);
    const aks = Array.isArray(b.answers) ? b.answers : null;
    const mode = (b.type === 'quiz') ? 'choice' : 'word';
    const options = Array.isArray(b.options) ? b.options.map(String) : null;

    // Normalize answerKey:
    let answerKey = null;
    if (typeof ak === 'number' && options && options[ak] != null) answerKey = String(options[ak]);
    else if (typeof ak === 'string') answerKey = ak;
    else if (aks && aks.length) answerKey = aks.map(String);

    // Also support {meta:{answer_key}}, {correct_index}
    if (!answerKey && b.meta && (b.meta.answer_key || Number.isInteger(b.meta.correct_index))) {
      const m = b.meta;
      if (typeof m.answer_key === 'string') answerKey = m.answer_key;
      if (Number.isInteger(m.correct_index) && options && options[m.correct_index] != null) {
        answerKey = String(options[m.correct_index]);
      }
    }

    if (!answerKey && mode === 'choice' && options) {
      // last resort: look for option flagged with {correct:true}
      const found = options.find((opt, i) => (b.options[i] && b.options[i].correct === true));
      if (found) answerKey = String(found);
    }

    if (!answerKey) return null;
    return {
      id: b.id || ('q_'+Math.random().toString(36).slice(2)),
      mode, answerKey, options
    };
  }

  function norm(s){ return String(s || '').trim().toLowerCase(); }
  function asNumber(s){ const n = Number(String(s).trim()); return Number.isFinite(n) ? n : null; }

  function gradeAnswer(user, q){
    if (!q) return { graded:false };
    const mode = q.mode || 'word';
    const key  = q.answerKey;
    const u = (typeof user === 'string') ? user : String(user ?? '');
    if (!u) return { graded:true, correct:false, feedback:'Try something.' };

    if (mode === 'choice' && q.options) {
      const pick = norm(u);
      const correct = Array.isArray(key) ? key.map(norm).includes(pick) : (norm(key) === pick);
      return { graded:true, correct, feedback: correct ? 'Great job!' : 'Not quite—pick again.' };
    }
    if (mode === 'number') {
      const a = asNumber(u), b = asNumber(key);
      const correct = (a !== null && b !== null && Math.abs(a - b) < 1e-9);
      return { graded:true, correct, feedback: correct ? 'Correct!' : `Expected ${key}.` };
    }
    if (mode === 'letter') {
      const correct = norm(u).replace(/[^a-z]/g,'') === norm(key).replace(/[^a-z]/g,'');
      return { graded:true, correct, feedback: correct ? 'Yes!' : `Listen for the sound.` };
    }
    // default word/text
    const correct = Array.isArray(key) ? key.map(norm).includes(norm(u)) : (norm(u) === norm(key));
    return { graded:true, correct, feedback: correct ? 'Nice!' : 'Close—try again.' };
  }

  // When a board is set, cache the active question (if any)
  window.addEventListener('board:set', (e) => {
    try {
      const board = e?.detail?.board ?? e?.detail;
      window.__currentQ = pickQuestionFromBoard(board);
      // ensure visible render still happens via existing path
    } catch {}
  }, { passive:true });

  // Intercept user finals (typed & STT) to grade before server
  const handleUserForGrader = (payload) => {
    // Extract first, then branch
    const text = (payload && (payload.text || payload.value)) ||
                 (payload && payload.detail && (payload.detail.text || payload.detail.value)) || '';
    const src  = (payload && payload.source) ||
                 (payload && payload.detail && payload.detail.source);
    // Only grade AUDIO (STT). Skip typed answers.
    if (String(src || '').toLowerCase() === 'typed') return;

    // Do NOT grade typed chat — only grade audio/STT finals
    if ((payload?.source === 'typed') || (payload?.detail?.source === 'typed') || (payload?.route === 'typed')) return;
    if (!text) return;

    const q = window.__currentQ;
    const r = gradeAnswer(text, q);
    if (!r.graded) return; // no answer key, let normal flow proceed

    try {
      // instant micro-feedback
      const UI = window.UI;
      if (UI && typeof UI.appendBubble === 'function') {
        UI.appendBubble('coach', r.correct ? '✅ ' + r.feedback : '✳️ ' + r.feedback);
      }
    } catch {}

    // Notify backend (non-blocking); model can advance the lesson
    try {
      window.dispatchEvent(new CustomEvent('board:event', {
        detail: { type:'answer.submit', id: q?.id, text, correct: r.correct, expected: q?.answerKey }
      }));
    } catch {}

    // Clear once graded to avoid double grading on echoes
    window.__currentQ = null;
  };

  window.addEventListener('sr:user-final', handleUserForGrader, { passive:true });
  // If you also use legacy speech:final, you can enable the following:
  // window.addEventListener('speech:final',  handleUserForGrader, { passive:true });
})();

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
  try { console.debug('[board][render] invoked with keys:', board ? Object.keys(board) : 'null'); } catch {}
  const Board = g.Board;
  if (Board && typeof Board.render === 'function') {
    try {
      console.debug('[board][render] using global Board.render');
      Board.render(board);
      console.debug('[board][render] Board.render finished');
    } catch (e) { warn('Board.render failed', e); }
    return;
  }
  const UI = g.UI;
  if (UI && UI.Board && typeof UI.Board.render === 'function') {
    try {
      console.debug('[board][render] using UI.Board.render');
      UI.Board.render(board);
      console.debug('[board][render] UI.Board.render finished');
    } catch (e) { warn('UI.Board.render failed', e); }
    // one-time drawing layer init if available
    if (UI.Draw && typeof UI.Draw.init === 'function' && !UI.Draw._mounted) {
      try { UI.Draw.init(g.document?.querySelector('#draw-root, [data-draw-root]') || null); UI.Draw._mounted = true; } catch (e) { warn('UI.Draw.init failed', e); }
    }
    return;
  }

  // --- Last-resort Study Board visualization ---
  // Expose renderer for sr.js board bridge (older bundles expect this global)
  try { g.fallbackRenderBoard = fallbackRenderBoard; } catch {}

  console.debug('[board][render] using DEBUG fallback card');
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

  // Reset any previous transform before resizing
  const m = ctx.getTransform();
  if (m.a !== 1 || m.d !== 1 || m.b || m.c || m.e || m.f) ctx.setTransform(1,0,0,1,0,0);

  c.width  = Math.max(1, Math.floor(rect.width * ratio));
  // respect declared CSS height (e.g., "260px")
  const cssH = parseFloat(c.style.height) || rect.height || 260;
  c.height = Math.max(1, Math.floor(cssH * ratio));

  ctx.scale(ratio, ratio);
  ctx.lineJoin = ctx.lineCap = 'round';
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#111';
};
// NEW: prevent page scroll from stealing touches
c.style.touchAction = 'none';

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

// --- Board bridge: always render a board if someone dispatches 'board:set' ---
// Safe, passive fallback that won't throw if UI.Board is missing.
g.addEventListener('board:set', (ev) => {
  try {
    const board = ev?.detail;
    if (!board) return;
    // Prefer your local fallback renderer which itself tries UI.Board first.
    if (typeof fallbackRenderBoard === 'function') {
      fallbackRenderBoard(board);
    }
  } catch (err) {
    try { console.warn('[controller][board-bridge] render failed', err); } catch {}
  }
}, { passive: true });

function emitAssistantLine(text) {
  const id = 'resp_' + Math.random().toString(36).slice(2);
  const message = String(text || '');

  // Render once
  try {
    const UI = g.UI;
    if (UI && typeof UI.appendBubble === 'function') {
      UI.appendBubble('coach', message);
    }
  } catch {}

  // Speak (if enabled)
  try {
    const st = (typeof getState === 'function') ? getState() : null;
    const voiceEnabled = !!(st ? st.voiceEnabled : true);
    const tts = g.tts || window.tts || g.TTS;
    if (voiceEnabled && tts && typeof tts.speak === 'function') {
      tts.speak(message);
    }
  } catch {}

  // History
  try { pushHistory('assistant', message); } catch {}

  // Re-dispatch for any listeners that depend on it
  try {
    g.dispatchEvent(new CustomEvent('assistant-final', { detail: { id, text: message } }));
  } catch {}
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
    // --- probes: tell us exactly what came back
    try {
      const hasBoard = !!(out && out.board);
      const boardType = out && typeof out.board;
      const preview = out && out.board ? JSON.stringify(out.board).slice(0, 120) : String(out && out.board);
      console.debug('[board][derive] out keys:', out ? Object.keys(out) : 'null',
                    'hasBoard:', hasBoard, 'boardType:', boardType, 'preview:', preview);
    } catch {}

    // Accept multiple shapes the server might send
    const pickBoard = (o) => {
      if (!o || typeof o !== 'object') return null;
      // 1) preferred top-level
      if (o.board && typeof o.board === 'object') return o.board;
      // 2) nested under reply.board
      if (o.reply && o.reply.board && typeof o.reply.board === 'object') return o.reply.board;
      // 3) reply has raw blocks (normalize to v2)
      if (o.reply && Array.isArray(o.reply.blocks)) {
        return { version: '2', title: o.reply.title || 'Study Board', blocks: o.reply.blocks };
      }
      return null;
    };

    const board = pickBoard(out);
    const hasBlocks = !!(board && Array.isArray(board.blocks) && board.blocks.length);

    if (hasBlocks) {
      try { g.dispatchEvent(new CustomEvent('board:set', { detail: board })); } catch {}
      try { typeof fallbackRenderBoard === 'function' && fallbackRenderBoard(board); } catch {}
      console.debug('[board][derive] dispatched board:set; blocks:', board.blocks.length);
    } else {
      const keys = out ? Object.keys(out) : [];
      console.debug('[board][derive] no usable board; result keys:', keys, 'board?', !!board, 'blocks?', board?.blocks?.length || 0);
    // --- Heuristic client fallback: generate a tiny board from the assistant text ---
    function makeHeuristicBoard(t) {
      if (!t) return null;
      // Simple math: "What is 7 minus 4?" / "6 plus 2?"
      const m = t.match(/what\s+is\s+(-?\d+)\s*(plus|\+|minus|-|times|\*|x|÷|\/)\s*(-?\d+)/i);
      if (m) {
        const a = Number(m[1]), op = m[2], b = Number(m[3]);
        let ans = null, sym = op;
        if (/plus|\+/.test(op))  { ans = a + b; sym = '+'; }
        else if (/minus|-/.test(op)) { ans = a - b; sym = '−'; }
        else if (/times|\*|x/i.test(op)) { ans = a * b; sym = '×'; }
        else if (/÷|\//.test(op)) { ans = b !== 0 ? a / b : null; sym = '÷'; }
        if (ans !== null) {
          const opts = [ans, ans + 1, ans - 1].map(String).sort(() => Math.random() - 0.5);
          const correct_index = opts.indexOf(String(ans));
          return { title: 'Quick Math', blocks: [
            { type: 'quiz', id:'h-math', question:`Solve: ${a} ${sym} ${b} = ?`, options: opts, meta:{ expect:'number', correct_index } },
            { type: 'text', md:'**Say your answer out loud.**' }
          ]};
        }
      }
      // Generic fallback: short input with spoken hint
      return { title:'Quick Check', blocks:[
        { type:'input', id:'h-input', prompt:'Answer briefly.' },
        { type:'text', md:'**Tip:** Please answer by speaking.' }
      ]};
    }
    const h = makeHeuristicBoard(String(text||''));
    if (h && Array.isArray(h.blocks) && h.blocks.length) {
      console.debug('[board][fallback] using heuristic board');
      try { g.dispatchEvent(new CustomEvent('board:set', { detail: h })); } catch {}
      try { typeof fallbackRenderBoard === 'function' && fallbackRenderBoard(h); } catch {}
    }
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

// DROP-IN: replace your entire wireRealtime() with this version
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

  // --- Guard: while a typed message is being processed, ignore late mic finals
  (function installTypedPriorityGuard() {
    if (window.__typedGuardInstalled) return;
    window.__typedGuardInstalled = true;
    const active = () => (window.__preferTypedUntil && Date.now() < window.__preferTypedUntil);
    const maybeStop = (e) => {
      if (!active()) return false;
      if (e?.detail?.source === 'typed') return false;
      try { console.debug('[controller] suppress STT during typed-priority', e?.detail?.text); } catch {}
      e.stopImmediatePropagation?.(); e.stopPropagation?.(); e.preventDefault?.();
      return true;
    };
    window.addEventListener('sr:user-final', (e)=>{ if (maybeStop(e)) return; }, true);
    window.addEventListener('speech:final',  (e)=>{ if (maybeStop(e)) return; }, true);
    window.addEventListener('assistant-final', ()=>{ window.__preferTypedUntil = 0; }, true);
  })();

  // --- Simple content de-dupers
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

  // --- Assistant → bubble → TTS (via emitAssistantLine) → derive board
  const onAssistant = (payload) => {
    const text = (payload && payload.text) || (payload && payload.detail && payload.detail.text);
    if (!text || skipAsst(text)) return;
    emitAssistantLine(text);                 // renders once & speaks once (and re-dispatches)
    window.__preferTypedUntil = 0;           // let mic resume after assistant speaks
    deriveBoardFromAssistant(text);
  };

// User final → bubble + history (typed-safe, no duplicates)
const onUser = (payload) => {
  const text = (payload && (payload.text || payload.value)) ||
               (payload && payload.detail && (payload.detail.text || payload.detail.value));
  if (!text) return;

  const src = (payload && payload.source) ||
              (payload && payload.detail && payload.detail.source);
  const isTyped = (src === 'typed');

  // Suppress only mic/STT while a typed message has priority
  if (!isTyped && window.__preferTypedUntil && Date.now() < window.__preferTypedUntil) {
    try { console.debug('[controller] suppress STT during typed-priority', text); } catch {}
    return;
  }

  // De-dupe user messages (typed or mic) within a short window
  const now = Date.now();
  const dedupe = (g.__userSeen = g.__userSeen || new Map());
  const key = `${src || 'any'}::${String(text)}`;
  const last = dedupe.get(key);
  if (last && (now - last < 1500)) {
    try { console.debug('[controller] skip duplicate user message', key); } catch {}
    return;
  }
  dedupe.set(key, now);

  // Child mode: block typed from influencing model/history, still show bubble once
  const typedBlocked = (!window.__allowTypedAnswers && meta && meta.mode === 'child');
  if (isTyped && typedBlocked) {
    try { g.UI?.appendBubble?.('user', text); } catch {}
    try { console.debug('[controller] skip history for blocked typed'); } catch {}
    return; // EARLY EXIT: no history push
  }

  // Normal path: show once + push once
  try { g.UI?.appendBubble?.('user', text); } catch {}
  pushHistory('user', text);
};

  // ---- Typed answers: send into RT (stay in-session), plus local bubble/grader
  (function installTypedHandler() {
    if (SR.__typedHandlerInstalled) return;
    SR.__typedHandlerInstalled = true;

    const origSendText = (typeof SR.sendText === 'function') ? SR.sendText.bind(SR) : null;

    SR.sendText = (txt) => {
      const t = String(txt || '').trim();
      if (!t) return false;

      // Prefer typed over any late mic finals for a short window
      window.__preferTypedUntil = Date.now() + 1500;

      // 1) Emit synthetic sr:user-final so UI/grader run immediately (no duplicate send to RT yet)
      try {
        const detail = { route: 'typed', source: 'typed', type: 'stt', text: t, value: t, conf: 1 };
        window.dispatchEvent(new CustomEvent('sr:user-final', { detail }));
      } catch {}

      // 2) Send the typed text into the Realtime session so the *same* session replies
      //    (this keeps assistant + board in sync). Do NOT post a board_event here.
      if (origSendText && origSendText(t) === true) return true;

      // If RT channel isn’t open, report failure so handleUserTurn can choose a fallback
      return false;
    };
  })();

  // --- Listener wiring (single source of truth)
  g.addEventListener('sr:user-final', onUser, { passive: true });
  // Intentionally not wiring 'speech:final' → onUser to avoid double-appending

  g.addEventListener('assistant-final',     onAssistant, { passive: true });
  g.addEventListener('rtc:assistant-final', onAssistant, { passive: true });

  SR.on('error', (e) => {
    warn('SR error', e);
    g.dispatchEvent(new CustomEvent('toast', {
      detail: { kind: 'warn', text: 'Voice connection issue. You can still chat.' }
    }));
  });

  wireRealtime._wired = true;
}

// ---- EXPORTS ----
export async function handleUserTurn(input) {
  const msg = String(input || '').trim();
  if (!msg) return;

  // Try realtime first (no bubbles here — onUser will render via sr:user-final)
  try {
    const SR = (typeof getSR === 'function') ? getSR() : (window.SR || globalThis.SR);
    const canRT = !window.__rtDisabled && SR && (typeof SR.sendText === 'function');
    if (canRT) {
  // Prefer typed over any late mic finals.
  window.__preferTypedUntil = Date.now() + 2000;

  // Ask SR to send the typed text into the realtime conversation
  let sent = false;
  try { sent = (SR.sendText(msg) === true); } catch {}

  if (sent) {
    // Wait briefly for sr.js to echo a typed final; synthesize only if it never arrives.
    const gotEcho = await new Promise((resolve) => {
      let done = false;
      const cleanup = () => {
        if (done) return; done = true;
        window.removeEventListener('sr:user-final', onOnce, true);
        clearTimeout(tid);
      };
      const onOnce = (e) => {
        const src = e?.detail?.source || e?.detail?.route;
        if (src === 'typed' || src === 'typed') { cleanup(); resolve(true); }
      };
      const tid = setTimeout(() => { cleanup(); resolve(false); }, 700);
      window.addEventListener('sr:user-final', onOnce, true);
    });

    if (!gotEcho) {
      // Fallback: synthesize a typed final once so onUser renders/pushes
      const detail = { route: 'typed', source: 'typed', type: 'stt', text: msg, value: msg, conf: 1 };
      try { window.dispatchEvent(new CustomEvent('sr:user-final', { detail })); } catch {}
    }
    return; // reply + board will flow from realtime events
  }

  // If SR has events, try a one-time retry when DC opens; otherwise drop to REST
  if (typeof SR.on === 'function') {
    const onOpenOnce = () => {
      try { SR.off?.('open', onOpenOnce); SR.off?.('dc:open', onOpenOnce); } catch {}
      try {
        if (SR.sendText(msg) !== true) {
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
}

  } catch {}

  // ---- REST fallback: render bubble now, push history, call /chat, render reply/board ----
  try { g.UI?.appendBubble?.('user', msg); } catch {}
  pushHistory('user', msg);

  let out = null;
  try {
    const API = getAPI();
    const body = { user_text: msg, text: msg };
    out = API?.chat ? await API.chat(body) : await fetchJSON('/chat', body);
  } catch (e) {
    warn('handleUserTurn chat failed', e);
  }

  if (out?.reply) {
    const replyText = String(out.reply || '');
    try { g.UI?.appendBubble?.('coach', replyText); } catch {}
    pushHistory('assistant', replyText);
    window.__lastCoachText = replyText;
    try { markCoach(replyText); } catch {}

    // Speak only in REST path; RT already plays audio
    try {
      const st = getState?.();
      if (st && st.voiceEnabled) {
        const voice = st.ttsVoice || 'alloy';
        // lazy import if your bundler supports it; otherwise call your global tts
        import('tts').then(({ speak }) => speak(replyText, voice)).catch(() => {});
      }
    } catch {}
  }

  if (out?.board) {
    try { g.dispatchEvent(new CustomEvent('board:set', { detail: out.board })); } catch {}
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

