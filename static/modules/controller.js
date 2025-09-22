/* static/modules/controller.js (v52)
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
window.__alwaysShowChatBubbles = true;    // make absolutely sure bubbles render
const g = (typeof window !== 'undefined') ? window : self;
const LOG = '[controller]';
const log  = (...a) => console.log(LOG, ...a);
const warn = (...a) => console.warn(LOG, ...a);
const err  = (...a) => console.error(LOG, ...a);
import { getState, markCoach } from 'state';
// IMPORTANT: Read SR/API dynamically (sr.js may load after this file)
const getSR  = () => g.SR || null;
const getAPI = () => g.API || null;
// near the top of controller.js
const isVoiceOn = () => {
  try {
    const st = getState?.();
    if (typeof st?.voiceEnabled === 'boolean') return st.voiceEnabled;   // runtime truth
    if (typeof st?.prefs?.voiceEnabled === 'boolean') return st.prefs.voiceEnabled; // profile fallback
    if (typeof meta?.prefs?.voiceEnabled === 'boolean') return meta.prefs.voiceEnabled; // merged profile
  } catch {}
  return true; // default: ON (match your current behavior)
};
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

/* ================================
 * Local Grader (passive helper)
 * ================================ */
// Safe stub so the Local Grader doesn't crash if not loaded yet
// Normalize gradeAnswer to always return a safe object
const __rawGradeAnswer =
  (g.gradeAnswer && typeof g.gradeAnswer === 'function') ? g.gradeAnswer : null;
const gradeAnswer = (text, q) => {
  try {
    const r = __rawGradeAnswer ? __rawGradeAnswer(text, q) : null;
    if (!r || typeof r !== 'object') return { graded: false };
    return {
      graded: !!r.graded,
      correct: !!r.correct,
      feedback: (typeof r.feedback === 'string') ? r.feedback : ''
    };
  } catch {
    return { graded: false };
  }
};
  // Intercept user finals (typed & STT) to grade before server
  // Show micro-feedback only if no assistant reply arrives within a short window.
  // This prevents “double coach” (grader + assistant) bubbles.
  (function installGraderBridge(){
    // one shared timer + remember the origin of the pending grade
    let pendingTimer = null;
    let pendingOrigin = null;   // 'typed' | 'rtc' | undefined

    // Cancel any pending grader bubble when an assistant reply lands
    const cancelPendingFeedback = () => {
    // Do NOT cancel if it was a typed or board answer — keep immediate feedback
    if (pendingTimer && !(pendingOrigin === 'typed' || pendingOrigin === 'board')) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
      pendingOrigin = null;
      }
    };
    window.addEventListener('assistant-final', cancelPendingFeedback, { passive:true });
    window.addEventListener('rtc:assistant-final', cancelPendingFeedback, { passive:true });

    const handleUserForGrader = (payload) => {
      // Extract first, then branch
      const text = (payload && (payload.text || payload.value)) ||
                   (payload && payload.detail && (payload.detail.text || payload.detail.value)) || '';
      const src  = (payload && payload.source) ||
                   (payload && payload.detail && payload.detail.source);

      if (!text) return;

      const q = window.__currentQ;
      const r = gradeAnswer(text, q);
      if (!r?.graded) return; // no answer key, let normal flow proceed
      // Always notify backend (non-blocking) so the lesson can advance/branch.
      try {
        window.dispatchEvent(new CustomEvent('board:event', {
          detail: { type:'answer.submit', id: q?.id, text, correct: r.correct, expected: q?.answerKey }
        }));
      } catch {}

        // Voice: defer a bit (polite). Typed: show immediately and do not cancel.
        if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
        const s = String(src || '').toLowerCase();
        pendingOrigin = (s === 'typed' || s === 'board') ? s : 'rtc';
        const delay = (pendingOrigin === 'typed' || pendingOrigin === 'board') ? 0 : 450; // immediate for typed/board
        pendingTimer = setTimeout(() => {
        pendingTimer = null;
        pendingOrigin = null;
        try {
          const UI = window.UI;
          if (UI && typeof UI.appendBubble === 'function') {
            UI.appendBubble('coach', (r.correct ? '✅ ' : '✳️ ') + (r.feedback || ''));
          }
        } catch {}
      }, delay); // tweak 300–700ms to taste

      // Clear the cached question so we don’t re-grade echoes
      window.__currentQ = null;
    };

    // keep THIS one — single source of truth for user finals
    window.addEventListener('sr:user-final', handleUserForGrader, { passive:true });
    // Do NOT wire 'speech:final' here.
  })();
/* ================================
 * Board rendering fallbacks
 * ================================ */
function clearBoardUI() {
  try { window.__currentQ = null; } catch {}
  try { window.__lastBoardForSubmit = null; } catch {}
  try { window.__boardForAssistantId = null; } catch {}

  // If your UI module supports explicit reset/clear, call it:
  try { g.UI?.Board?.reset?.(); } catch {}
  try { g.UI?.Draw && (g.UI.Draw._mounted = false); } catch {}

  // Also clear the fallback host so nothing remains visible
  const root = g.document?.querySelector('#board-root, [data-board-root]');
  if (root) root.innerHTML = '';
  const draw = g.document?.querySelector('#draw-root, [data-draw-root]');
  if (draw) draw.innerHTML = '';
}

// Optional: a DOM event others can listen for (e.g., custom UI)
function resetStudyBoard() {
  clearBoardUI();
  try { g.dispatchEvent(new CustomEvent('board:reset')); } catch {}
}
// --- Study Board submit bar (idempotent, UI-agnostic)
(function installBoardSubmitter(){
  if (window.__boardSubmitInstalled) return;
  window.__boardSubmitInstalled = true;

  const hostQ = '#studyBoard, #board-root, [data-board-root]';

  function ensureBar(){
    const host = document.querySelector(hostQ);
    if (!host) return null;

    let bar = host.querySelector('.board-submitbar');
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'board-submitbar';
      bar.innerHTML = `
        <button class="board-submit" type="button" disabled aria-disabled="true">Submit</button>
      `;
      host.appendChild(bar);
    }
    return bar;
  }

  function selectedText(root){
    // 1) radios / checkboxes
    const selInputs = root.querySelectorAll('input[type="radio"]:checked, input[type="checkbox"]:checked');
    if (selInputs.length) {
      // prefer the label text
      const txts = [];
      selInputs.forEach(inp => {
        let t = '';
        const lab = root.querySelector(`label[for="${inp.id}"]`);
        if (lab) t = lab.textContent.trim();
        if (!t) t = (inp.getAttribute('data-label') || inp.value || '').toString().trim();
        if (t) txts.push(t);
      });
      if (txts.length) return txts.join(', ');
    }
    // 2) button-like options (common quiz UIs)
    const pressed = root.querySelector('[aria-pressed="true"], .selected, .is-selected, .opt.selected');
    if (pressed) return (pressed.textContent || '').trim();

    return '';
  }

  function typedAnswer(root){
    const field = root.querySelector('input[type="text"], input[type="search"], textarea, [contenteditable="true"]');
    if (!field) return '';
    return (field.value ?? field.textContent ?? '').toString().trim();
  }

  function haveAnswer(root){
    return !!(selectedText(root) || typedAnswer(root));
  }

  function update(){
    const host = document.querySelector(hostQ);
    if (!host) return;
    const bar = ensureBar();
    if (!bar) return;
    const btn = bar.querySelector('.board-submit');
    const ok = haveAnswer(host);
    btn.disabled = !ok;
    btn.setAttribute('aria-disabled', String(!ok));
  }

  function submit(){
    const host = document.querySelector(hostQ);
    if (!host) return;

    const pick = selectedText(host);
    const typed = typedAnswer(host);
    const text = (typed || pick || '').trim();
    if (!text) return;

    // Tell the local grader + controller (typed-equivalent turn)
    try {
      const detail = { route:'board', source:'board', type:'stt', text, value:text, conf:1 };
      window.dispatchEvent(new CustomEvent('sr:user-final', { detail }));
    } catch {}

    // Also notify backend that an answer was submitted (mirrors grader bridge)
    try {
      const q = window.__currentQ || null;
      window.dispatchEvent(new CustomEvent('board:event', {
        detail: { type:'answer.submit', id: q?.id, text }
      }));
    } catch {}

    // Basic UX: disable until user changes something again
    update();
  }

  // Wire submit button (event delegation)
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.board-submit');
    if (btn) submit();
  });

  // Recreate/enable bar every time a board renders
  window.addEventListener('board:set', () => {
    ensureBar();
    // small delay so options/inputs are in the DOM
    setTimeout(update, 0);
  }, { passive:true });

  // Keep the button state in sync with user interactions
  document.addEventListener('change', (e) => {
    if (e.target.closest(hostQ)) update();
  }, { passive:true });
  document.addEventListener('input', (e) => {
    if (e.target.closest(hostQ)) update();
  }, { passive:true });
  document.addEventListener('click', (e) => {
    // many quiz UIs toggle aria-pressed/selected via clicks
    if (e.target.closest(hostQ)) setTimeout(update, 0);
  }, { passive:true });
})();

function ensureBoardRootVisible() {
  let el = g.document?.querySelector('#board-root, [data-board-root]');
  if (!el && g.document?.body) {
    el = g.document.createElement('div');
    el.id = 'board-root';
    el.setAttribute('data-board-root', '');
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
    try { console.debug('[board][render] using global Board.render'); Board.render(board); console.debug('[board][render] Board.render finished'); } catch (e) { warn('Board.render failed', e); }
    return;
  }
  const UI = g.UI;
  if (UI && UI.Board && typeof UI.Board.render === 'function') {
    try { console.debug('[board][render] using UI.Board.render'); UI.Board.render(board); console.debug('[board][render] UI.Board.render finished'); } catch (e) { warn('UI.Board.render failed', e); }
    if (UI.Draw && typeof UI.Draw.init === 'function' && !UI.Draw._mounted) {
      try { UI.Draw.init(g.document?.querySelector('#draw-root, [data-draw-root]') || null); UI.Draw._mounted = true; } catch (e) { warn('UI.Draw.init failed', e); }
    }
    return;
  }

  // --- Last-resort Study Board visualization ---
  try { g.fallbackRenderBoard = fallbackRenderBoard; } catch {}
  console.debug('[board][render] using DEBUG fallback card');
const root = g.document?.querySelector('#board-root, [data-board-root]');
if (root) {
  const safe = (s) => String(s).replace(/[&<>]/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[m]));

  // Build simple UI for quiz/input + higher contrast
  const blocks = Array.isArray(board.blocks) ? board.blocks : [];
  const htmlBlocks = blocks.map((b, idx) => {
    const title = b.question || b.prompt || b.title || `Item ${idx+1}`;
    if (b.type === 'quiz' && Array.isArray(b.options)) {
      const opts = b.options.map((opt, i) => {
        const id = `q_${b.id || ('h'+idx)}_${i}`;
        return `
          <label for="${id}" style="display:flex;gap:8px;align-items:center;padding:6px 8px;border:1px solid #ddd;border-radius:10px;cursor:pointer">
            <input id="${id}" type="radio" name="quiz_${b.id || ('h'+idx)}" value="${safe(String(opt))}" />
            <span>${safe(String(opt))}</span>
          </label>
        `;
      }).join('');
      return `
        <section data-block-id="${safe(b.id || ('h'+idx))}" data-type="quiz" style="display:grid;gap:10px">
          <div style="font-weight:600">${safe(title)}</div>
          <div style="display:grid;gap:8px">${opts}</div>
          <button data-submit style="margin-top:6px;padding:10px 12px;border-radius:12px;border:1px solid #111;background:#111;color:#fff;font-weight:600">Submit</button>
        </section>
      `;
    }
    if (b.type === 'input') {
      const pid = `in_${b.id || ('h'+idx)}`;
      return `
        <section data-block-id="${safe(b.id || ('h'+idx))}" data-type="input" style="display:grid;gap:10px">
          <div style="font-weight:600">${safe(title)}</div>
          <input id="${pid}" data-input type="text" placeholder="Type your answer..." style="padding:10px 12px;border-radius:12px;border:1px solid #bbb;outline:none"/>
          <button data-submit style="margin-top:6px;padding:10px 12px;border-radius:12px;border:1px solid #111;background:#111;color:#fff;font-weight:600">Submit</button>
        </section>
      `;
    }
    // fallback text card
    return `
      <section style="display:grid;gap:6px">
        <div style="font-weight:600">${safe(title)}</div>
        <div style="color:#222">${safe(b.md || b.text || '')}</div>
      </section>
    `;
  }).join('<hr style="border:none;border-top:1px solid #e8e8e8;margin:12px 0" />');

  root.innerHTML = `
    <div style="padding:14px;font:14px/1.45 system-ui,sans-serif;border:1px solid #cfd3d8;border-radius:14px;background:#fff;color:#111;box-shadow:0 1px 2px rgba(0,0,0,.04)">
      <div style="margin-bottom:10px;font-weight:700;font-size:15px">${safe(board.title || 'Study Board')}</div>
      <div style="display:grid;gap:12px">${htmlBlocks || `<pre style="white-space:pre-wrap;margin:0;color:#222">${safe(JSON.stringify(board, null, 2))}</pre>`}</div>
    </div>
  `;

  // Wire submit handlers
  try {
    root.querySelectorAll('[data-submit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const section = btn.closest('section');
        if (!section) return;
        const id = section.getAttribute('data-block-id') || 'h';
        const typ = section.getAttribute('data-type') || '';

        let text = '';
        if (typ === 'quiz') {
          const sel = section.querySelector('input[type="radio"]:checked');
          if (sel) text = String(sel.value || '');
        } else if (typ === 'input') {
          const inp = section.querySelector('[data-input]');
          if (inp) text = String(inp.value || '');
        }

        // Dispatch the standard board:event
        try {
          window.dispatchEvent(new CustomEvent('board:event', {
            detail: { type:'answer.submit', id, text }
          }));
        } catch {}

        // Optional: show a quick local “submitted” tick
        try {
          const UI = window.UI;
          if (UI && typeof UI.appendBubble === 'function' && text) {
            UI.appendBubble('user', text);
            autoScrollChat();
          }
        } catch {}
      });
    });
  } catch {}

  // Ensure it’s visible and auto-scroll it into view (polite)
  try {
    root.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch {}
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
        const cssH = parseFloat(c.style.height) || rect.height || 260;
        c.height = Math.max(1, Math.floor(cssH * ratio));

        ctx.scale(ratio, ratio);
        ctx.lineJoin = ctx.lineCap = 'round';
        ctx.lineWidth = 3;
        ctx.strokeStyle = '#111';
      };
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
g.addEventListener('board:set', (ev) => {
  try {
    const board = ev?.detail;
    if (!board) return;
    window.__lastBoardForSubmit = board;   // <-- add this line
    if (typeof fallbackRenderBoard === 'function') {
      fallbackRenderBoard(board);
    }
  } catch (err) {
    try { console.warn('[controller][board-bridge] render failed', err); } catch {}
  }
}, { passive: true });

/* ================================
 * Assistant line helper (de-duped)
 * ================================ */
// One-stop, robust autoscroll
function autoScrollChat(opts = {}) {
  const smooth = opts.smooth ?? true;

  // Find the real scroll container (not just the first match)
  function findScroller() {
    const picks = [
      '[data-chat-scroll]', '.chat-scroll', '#chat-scroll',
      '#chat-root', '[data-chat-root]',
      '#messages', '.messages', '#chat', '.chat'
    ];
    for (const sel of picks) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const st = getComputedStyle(el);
      const canScroll =
        /auto|scroll/i.test(st.overflowY || '') ||
        el.scrollHeight > (el.clientHeight + 2);
      if (canScroll) return el;
    }
    return document.scrollingElement || document.documentElement || document.body;
  }

  // Scroll the last bubble into view (works even when container height hasn’t updated yet)
  function doScroll() {
    try {
      const scroller = findScroller();
      if (!scroller) return;

      // Prefer scrolling the most recent chat node directly
      const last =
        document.querySelector('[data-chat-msg]:last-child') ||
        document.querySelector('.bubble:last-child, .message:last-child, .msg:last-child, .chat-message:last-child');

      if (last?.scrollIntoView) {
        // instant jump first (prevents “stopping short” in Safari), then smooth polish
        last.scrollIntoView({ block: 'end' });
      }
      scroller.scrollTop = scroller.scrollHeight;
      if (smooth && scroller.scrollTo) {
        scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
      }
    } catch {}
  }

  // Run after DOM paints. Using a microtask + 2 rAFs covers frameworks that append in phases.
  Promise.resolve()
    .then(() => new Promise(r => requestAnimationFrame(() => r())))
    .then(() => new Promise(r => requestAnimationFrame(() => r())))
    .then(doScroll);
}

function emitAssistantLine(text) {
  const id = 'resp_' + Math.random().toString(36).slice(2);
  const message = String(text || '');

  try {
    const UI = g.UI;
    if (UI && typeof UI.appendBubble === 'function') {
      UI.appendBubble('coach', message);
      autoScrollChat();
    }
  } catch {}

  try {
    const st = (typeof getState === 'function') ? getState() : null;
    const voiceEnabled = !!(st && st.voiceEnabled);
    const tts = g.tts || window.tts || g.TTS;
    if (voiceEnabled && tts && typeof tts.speak === 'function') {
      tts.speak(message);
    }
  } catch {}

  try { pushHistory('assistant', message); } catch {}

  // NEW: remember the last assistant id and mark the DOM event as coming from UI
  try {
    g.__lastAssistantId = id;
    g.dispatchEvent(new CustomEvent('assistant-final', { detail: { id, text: message, via: 'ui' } }));
  } catch {}
}
/* ================================
 * Server helpers
 * ================================ */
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

// If nothing confident is extracted, show the whole prompt big & centered
const SHOW_FULL_PROMPT_ON_FALLBACK = true;

// ---------- helpers (top-level) ----------
const STOP_WORDS = new Set(['a','an','the']);
const upper = (x) => String(x || '').toUpperCase();

// Split into rough sentences and return the last question (or last sentence)
function lastQuestionOrSentence(s) {
  const text = String(s || '').trim();
  if (!text) return '';
  const parts = text
    .replace(/\s+/g, ' ')
    .match(/[^.!?]+[.!?]?/g) || [text];

  // prefer the last sentence that ends with '?'
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i].trim();
    if (p.endsWith('?')) return p.replace(/[.!?]+$/,'');
  }
  // otherwise use the last sentence (strip trailing punctuation)
  return (parts[parts.length - 1] || '').trim().replace(/[.!?]+$/,'');
}

function lastQuotedChunk(s) {
  const m = String(s || '').match(/["“]([^"”]+)["”]/g);
  if (!m || !m.length) return '';
  const last = m[m.length - 1];
  const inner = /["“]([^"”]+)["”]/.exec(last);
  return inner ? inner[1].trim() : '';
}

// ---------- Heuristic board builder (RT-only path calls this) ----------
function makeHeuristicBoard(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;

  // ignore pure filler like "Ready?"
  if (/^\s*(ready|are you ready)\??\s*$/i.test(s)) return null;

  const quoted = lastQuotedChunk(s);

  // 1) FIRST-LETTER tasks
  {
    let m =
      s.match(/\bwhat\s+letter\s+does\s+["“']?([A-Za-z]{2,})["”']?\s+start\s+with\??/i) ||
      s.match(/\bfirst\s+letter\s+(?:of|for)\s+["“']?([A-Za-z]{2,})["”']?\b/i) ||
      s.match(/\bword\s+(?:is|was|will\s+be)\s+["“']?([A-Za-z]{2,})["”']?\b/i);

    let target = m?.[1];
    if (!target && quoted) {
      const tokens = quoted.split(/\s+/).filter(w => /^[A-Za-z]{2,}$/.test(w));
      target = tokens[0] || tokens[tokens.length - 1] || '';
    }
    if (target && !STOP_WORDS.has(target.toLowerCase())) {
      return {
        version: '2',
        title: 'First Letter',
        blocks: [{ type: 'text', md: `# ${upper(target)}`, meta: { center: true, size: 'xl' } }],
        meta: { nonce: Date.now() }
      };
    }
  }

  // 2) Reading (quoted sentence)
  {
    const m = s.match(/\bread\b(?:[^"“]+)?["“]([^"”]+)["”]/i);
    const sentence = m?.[1] || quoted;
    if (sentence) {
      return {
        version: '2',
        title: 'Read This',
        blocks: [{ type: 'text', md: `# ${sentence}`, meta: { center: true, size: 'xl' } }],
        meta: { nonce: Date.now() }
      };
    }
  }

  // 3) Phonics
  {
    const m = s.match(/\bwhat\s+sound\s+does\s+the\s+letter\s+["“']?([A-Za-z])["”']?\s+make\??/i);
    if (m) {
      const L = upper(m[1]);
      return {
        version: '2',
        title: `Phonics — ${L}`,
        blocks: [{ type: 'text', md: `# What sound does “${L}” make?`, meta: { center: true, size: 'xl' } }],
        meta: { nonce: Date.now() }
      };
    }
  }

  // 4) Simple math
  {
    const m = s.match(/(?:what\s+is\s+)?(-?\d+)\s*(plus|\+|minus|-|times|\*|x|×|÷|\/)\s*(-?\d+)/i);
    if (m) {
      const a = Number(m[1]), op = m[2], b = Number(m[3]);
      const sym = /\+|plus/i.test(op) ? '+' :
                  /-|minus/i.test(op) ? '−' :
                  /times|\*|x|×/i.test(op) ? '×' :
                  /÷|\//.test(op) ? '÷' : op;
      return {
        version: '2',
        title: 'Quick Math',
        blocks: [{ type: 'text', md: `# ${a} ${sym} ${b} = ?`, meta: { center: true, size: 'xl' } }],
        meta: { nonce: Date.now() }
      };
    }
  }

  // 5) Spelling
  {
    const m = s.match(/\bspell(?:\s+the\s+word)?\s+["“']?([A-Za-z]{2,})["”']?/i) ||
              s.match(/\b(?:write|trace)\s+(?:the\s+word\s+)?["“']?([A-Za-z]{2,})["”']?/i);
    if (m && m[1]) {
      const w = upper(m[1]);
      return {
        version: '2',
        title: 'Spelling',
        blocks: [{ type: 'text', md: `# ${w}`, meta: { center: true, size: 'xl' } }],
        meta: { nonce: Date.now() }
      };
    }
  }

  // 6) Default: ALWAYS advance — show last question or quoted chunk
  const core = quoted || lastQuestionOrSentence(s);
  if (core) {
    return {
      version: '2',
      title: 'Try This',
      blocks: [{ type: 'text', md: `# ${core}`, meta: { center: true, size: 'xl' } }],
      meta: { nonce: Date.now() }
    };
  }

  return null;
}

async function deriveBoardFromAssistant(text) {
  try {
    // -------- RT-only path: avoid REST races while voice is ON --------
    if (typeof isVoiceOn === 'function' && isVoiceOn()) {
      const h = makeHeuristicBoard(String(text || ''));
      if (h && Array.isArray(h.blocks) && h.blocks.length) {
        try { g.dispatchEvent(new CustomEvent('board:set', { detail: h })); } catch {}
        try { typeof fallbackRenderBoard === 'function' && fallbackRenderBoard(h); } catch {}
        console.debug('[board][derive][RT] heuristic board rendered');
        return true;
      }
      console.debug('[board][derive][RT] no heuristic board');
      return false;
    }

    // -------- Chat-only path (voice OFF): ask backend to build a board --------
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

    try {
      const hasBoard = !!(out && out.board);
      const boardType = out && typeof out.board;
      const preview = out && out.board ? JSON.stringify(out.board).slice(0, 120) : String(out && out.board);
      console.debug('[board][derive][REST] keys:', out ? Object.keys(out) : 'null',
                    'hasBoard:', hasBoard, 'boardType:', boardType, 'preview:', preview);
    } catch {}

    const pickBoard = (o) => {
      if (!o || typeof o !== 'object') return null;
      if (o.board && typeof o.board === 'object') return o.board;
      if (o.reply && o.reply.board && typeof o.reply.board === 'object') return o.reply.board;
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
      console.debug('[board][derive][REST] dispatched board:set; blocks:', board.blocks.length);
      return true;
    }

    // REST returned no board → heuristic fallback (still in chat mode)
    const h = makeHeuristicBoard(String(text || ''));
    if (h && Array.isArray(h.blocks) && h.blocks.length) {
      try { g.dispatchEvent(new CustomEvent('board:set', { detail: h })); } catch {}
      try { typeof fallbackRenderBoard === 'function' && fallbackRenderBoard(h); } catch {}
      console.debug('[board][derive][REST→fallback] heuristic board rendered');
      return true;
    }
  } catch (e) {
    warn('derive failed', e);
  }
  return false;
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
    // Board-event replies should not hijack the realtime turn:
    // show in UI (coach style) but DO NOT dispatch assistant-final or TTS.
    if (out?.reply) {
      try { g.UI?.appendBubble?.('coach', String(out.reply)); } catch {}
      try { markCoach(String(out.reply)); } catch {}
      // intentionally NOT: emitAssistantLine / pushHistory / speech
    }
    if (out?.board) {
      g.dispatchEvent(new CustomEvent('board:set', { detail: out.board }));
      fallbackRenderBoard(out.board);
    }
  } catch (e) {
    warn('submitBoardEvent failed', e);
  }
}

/* ================================
 * SR helpers
 * ================================ */
async function waitForSR(ms = 4000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const SR = getSR();
    if (SR && typeof SR.on === 'function') return SR;
    await new Promise(r => setTimeout(r, 50));
  }
  return null;
}

/* ================================
 * wireRealtime (single source of truth)
 * ================================ */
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

  // Guard: while a typed message is being processed, ignore late mic finals
  (function installTypedPriorityGuard() {
    if (window.__typedGuardInstalled) return;
    window.__typedGuardInstalled = true;
    const active = () => (window.__preferTypedUntil && Date.now() < window.__preferTypedUntil);
    const maybeStop = (e) => {
      if (!active()) return false;
      const src = e?.detail?.source;
      if (src === 'typed' || src === 'board') return false;
      try { console.debug('[controller] suppress STT during typed-priority', e?.detail?.text); } catch {}
      e.stopImmediatePropagation?.(); e.stopPropagation?.(); e.preventDefault?.();
      return true;
    };
    window.addEventListener('sr:user-final', (e)=>{ if (maybeStop(e)) return; }, true);
    window.addEventListener('speech:final',  (e)=>{ if (maybeStop(e)) return; }, true);
    window.addEventListener('assistant-final', ()=>{ window.__preferTypedUntil = 0; }, true);
  })();

  // Simple content de-dupers
  const makeDeduper = () => {
    let last = '', at = 0;
    return (text) => {
      if (!text) return false;
      const now = Date.now();
      if (text === last && (now - at) < 1200) return true;
      last = text; at = now; return false;
    };
  };
  const skipUser = makeDeduper();
  const skipAsst = makeDeduper();

const onAssistant = async (payload) => {
  const detail = (payload && payload.detail) || payload || {};
  const text = detail.text;
  if (!text || skipAsst(text)) return;
  if (detail.via === 'ui') return;

  const showedBoard = await deriveBoardFromAssistant(text);

  if (showedBoard) {
    try { g.UI?.appendBubble?.('coach', 'Try this on the board 👇'); autoScrollChat(); } catch {}
  } else {
    // In RT mode the audio already played; emit bubble for visibility only
    emitAssistantLine(text);
  }

  window.__preferTypedUntil = 0;
};

  // User final → bubble + history (typed-safe, no duplicates)
  const onUser = (payload) => {
    const text = (payload && (payload.text || payload.value)) ||
                 (payload && payload.detail && (payload.detail.text || payload.detail.value));
    if (!text) return;

    const src = (payload && payload.source) ||
                (payload && payload.detail && payload.detail.source);
    const isTyped = (src === 'typed');
    const isBoard = (src === 'board');
    // Suppress only mic/STT while a typed message has priority
    if (!isTyped && window.__preferTypedUntil && Date.now() < window.__preferTypedUntil) {
      try { console.debug('[controller] suppress STT during typed-priority', text); } catch {}
      return;
    }

    // De-dupe user messages (typed or mic) within a short window
    const now = Date.now();
    const dedupe = (g.__userSeen = g.__userSeen || new Map());
    const key = `any::${String(text)}`; // ignore source so typed & rtc dedupe together
    const last = dedupe.get(key);
    if (last && (now - last < 2000)) {
      try { console.debug('[controller] skip duplicate user message', key); } catch {}
      return;
    }
    dedupe.set(key, now);

    // Child mode: block typed from influencing model/history, still show bubble once
    const typedBlocked = (!window.__allowTypedAnswers && meta && meta.mode === 'child');
    if (isTyped && typedBlocked) {
      try { g.UI?.appendBubble?.('user', text); autoScrollChat(); } catch {}
      try { console.debug('[controller] skip history for blocked typed'); } catch {}
      return;
    }

    // Normal path: show once + push once
    try { g.UI?.appendBubble?.('user', text); autoScrollChat(); } catch {}
    pushHistory('user', text);
  };

  // Typed answers: keep everything in the SAME realtime session
  (function installTypedHandler() {
    if (SR.__typedHandlerInstalled) return;
    SR.__typedHandlerInstalled = true;

    const origSendText = (typeof SR.sendText === 'function') ? SR.sendText.bind(SR) : null;

    SR.sendText = (txt) => {
      const t = String(txt || '').trim();
      if (!t) return false;

      // Prefer typed over any late mic finals for a short window
      window.__preferTypedUntil = Date.now() + 1500;

      // 1) Emit a synthetic sr:user-final so UI/grader run immediately
      try {
        const detail = { route: 'typed', source: 'typed', type: 'stt', text: t, value: t, conf: 1 };
        window.dispatchEvent(new CustomEvent('sr:user-final', { detail }));
      } catch {}

      // 2) Send into the realtime session so the same session replies
      if (origSendText && origSendText(t) === true) return true;

      // If RT channel isn’t open, report failure so handleUserTurn can choose a fallback
      return false;
    };
  })();

  // Listener wiring (single source of truth)
  g.addEventListener('sr:user-final', onUser, { passive: true });
  // Do NOT wire 'speech:final' → onUser (sr.js already mirrors to sr:user-final)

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

/* ================================
 * Exports
 * ================================ */
export async function handleUserTurn(input) {
  const msg = String(input || '').trim();
  if (!msg) return;

// Try realtime first (no bubbles here — onUser will render via sr:user-final)
  if (typeof getState === 'function' && getState()?.voiceEnabled) {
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
            if (src === 'typed') { cleanup(); resolve(true); }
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
  }
  // ---- REST fallback: render bubble now, push history, call /chat, render reply/board ----
 try { g.UI?.appendBubble?.('user', msg); } catch {}
  pushHistory('user', msg);

  let out = null;
  try {
    const API = getAPI();
    const st = getState?.() || {};
    const meta = {
      name: (st.profile?.name || st.user?.displayName || st.user?.email || '').trim(),
      age:  st.age ?? 18,
      lang: st.profileLang || st.currentLang || 'en-US',
      study: !!st.studyEnabled,        // helpful if your server varies prompts by study
      mode:  st.mode || (st.age < 13 ? 'child' : st.age < 18 ? 'teen' : 'adult'),
    };
    const body = { user_text: msg, text: msg, meta };   // <— pass meta to /chat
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

async function installQuietStudyChatOnce(timeoutMs = 4000) {
  const start = Date.now();
  while (!(window.UI && typeof UI.appendBubble === 'function')) {
    if (Date.now() - start > timeoutMs) return; // give up quietly
    await new Promise(r => setTimeout(r, 50));
  }
  if (UI.__quietWrapped) return;

  const orig = UI.appendBubble.bind(UI);

  UI.appendBubble = function(...args) {
    // NEW: master override — if true, never suppress anything
    if (window.__alwaysShowChatBubbles === true) {
      return orig.apply(UI, args);
    }

    // Normalize args
    let role, text;
    if (args.length === 1 && args[0] && typeof args[0] === 'object') {
      role = args[0].role;
      text = args[0].text;
    } else {
      role = args[0];
      text = args[1];
    }

    // Only suppress when voice is actually ON (and study enabled)
    const inStudyVoice =
      !!(window.meta?.study ?? true) &&
      !!(window.getState?.().voiceEnabled && !window.__rtDisabled);

    if (inStudyVoice && (role === 'coach' || role === 'user')) {
      return; // swallow only during voice+study
    }

    return orig.apply(UI, args);
  };

  UI.__quietWrapped = true;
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
      secondLang:   st.secondLang   || (st.profile?.secondLang   ?? ''),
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

if (isVoiceOn()) {
  const SR = await waitForSR(4000);
  if (SR?.init) {
    await SR.init({ name: meta.name, age: meta.age, lang: meta.lang,
                    model: 'gpt-4o-realtime-preview-2024-12-17' });
    await wireRealtime();
  }
} else {
  await installQuietStudyChatOnce();
  window.__rtDisabled = true;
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

// ===== Sunny DeepTrace v2 (embed-safe) =====
(() => {
  const W = window;
  W.__deepTrace = W.__deepTrace || { cnt: 0, logs: [] };
  const log = (tag, data) => {
    const t = { ts: Date.now(), tag, data };
    W.__deepTrace.logs.push(t);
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