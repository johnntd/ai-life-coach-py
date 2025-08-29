// /static/modules/controller.js  (v35 — idempotent wiring + duplicate in-flight guard)
import { getState, set, pushHistory, getFirstName } from 'state';
import * as API from 'api';
import * as TTS from 'tts';
import * as Board from 'board';
import { appendBubble, setModelTag, setStatus } from 'ui';

const DEBUG = !!window.DEBUG_CTRL;

let turnToken = 0;
let busy = false;
let awaitingUser = false; // prevent self-advance while waiting for answer

// --- wiring & dedupe guards ---
const WIRE_KEY = '__SUNNY_CTRL_WIRED_V35';
const TTS_KEY  = '__SUNNY_CTRL_TTS_WIRED_V35';
let inflightUserText = ''; // current text being processed (for busy-duplicate guard)

// --- de-dupe helpers (5s window) ---
let lastUserSig = '',  lastUserAt  = 0;
let lastCoachSig = '', lastCoachAt = 0;
const DEDUPE_MS = 5000;


/* single speech:final listener + dedupe identical queued turns */
let __speechAbort;  // AbortController for the listener

function ensureSingleSpeechListener() {
  // Remove any previous listener
  if (__speechAbort) __speechAbort.abort();
  __speechAbort = new AbortController();

  window.addEventListener('speech:final', (e) => {
    const d = e?.detail;
    const txt = (typeof d === 'string' ? d : (d?.text ?? '')).toString().trim();
    if (DEBUG) console.debug('[ctrl] speech:final received:', txt);
    if (!txt) return;

    // If we’re busy and an identical item is already queued, drop the duplicate
    if (busy && _queuedTurn && sig(_queuedTurn.text) === sig(txt)) {
      if (DEBUG) console.debug('[ctrl] dropped duplicate queued turn');
      return;
    }

    handleUserTurn(txt);
  }, { signal: __speechAbort.signal });
}

const norm = s => String(s || '')
  .toLowerCase()
  .replace(/\s+/g, ' ')
  .replace(/[^\p{L}\p{N}\s]/gu, '')
  .trim();

const sig = s => norm(s).slice(0, 200);

function appendUserOnce(text) {
  const now = Date.now(), h = sig(text);
  if (!h) return;
  if (h === lastUserSig && (now - lastUserAt) < DEDUPE_MS) return;
  appendBubble('user', text);
  pushHistory('user', text);
  lastUserSig = h; lastUserAt = now;
}

function appendCoachOnce(text) {
  const now = Date.now(), h = sig(text);
  if (!h) return;
  if (h === lastCoachSig && (now - lastCoachAt) < DEDUPE_MS) return;
  appendBubble('coach', text);
  pushHistory('assistant', text);
  lastCoachSig = h; lastCoachAt = now;
  try { window.__lastCoachText = text; } catch {}
}

/* =========================
   Plan JSON (lightweight)
   ========================= */
function extractPlanJSON(text) {
  if (!text) return null;
  const m = text.match(/\[PLAN_JSON\][\s\S]*?```json\s*([\s\S]*?)```/i);
  if (m && m[1]) { try { return JSON.parse(m[1]); } catch {} }
  return null;
}

/* =========================
   Board snippet (for chat de-dupe)
   ========================= */
function boardSnippet(board) {
  if (!board || !Array.isArray(board.blocks)) return '';
  const quiz = board.blocks.find(b => b.type === 'quiz' && b.question);
  if (quiz?.question) return quiz.question;
  if (board.title) return board.title;
  const text = board.blocks.find(b => b.type === 'text' && b.md);
  return text ? String(text.md).replace(/\*\*(.*?)\*\*/g,'$1').replace(/_(.*?)_/g,'$1').slice(0,160) : '';
}

/* =========================
   Expecting window helpers
   ========================= */
function startExpecting(ms = 10000){
  window.__expectingUntil = Date.now() + ms;
  try { window.dispatchEvent(new CustomEvent('expecting:start', { detail:{ ms } })); } catch {}
}
function stopExpecting(){
  window.__expectingUntil = 0;
  try { window.dispatchEvent(new CustomEvent('expecting:stop')); } catch {}
}


function willExpectAnswer(coachText, board){
  // Be tolerant of emojis/punctuation after the question mark and different locales.
  const t = String(coachText || '').toLowerCase();
  const hasQ = /[?？]/.test(t) ||
               /\b(what|which|when|where|why|how|can you|could you|spell|say|count|choose|tell me|type|enter|pick|select|find)\b/.test(t);
  if (hasQ) return true;
  const blocks = (board && Array.isArray(board.blocks)) ? board.blocks : [];
  return blocks.some(b => b && (b.type === 'quiz' || b.type === 'input' || b.type === 'drawpad'));
}

function isInteractive(board) {
  const blocks = (board && Array.isArray(board.blocks)) ? board.blocks : [];
  return blocks.some(b => ['quiz','input','drawpad'].includes(b?.type));
}

/* =========================
   Lightweight answer queue (most-recent wins)
   ========================= */
let _queuedTurn = null;
function queueTurn(text, boardEvent, opts) {
    // Drop identical duplicates while we’re waiting to drain
  if (_queuedTurn && sig(_queuedTurn.text) === sig(text || '')) {
    if (DEBUG) console.debug('[ctrl] dropped duplicate queued turn (already queued)');
    return;
  }
  _queuedTurn = { text: text||'', boardEvent: boardEvent||null, opts: opts||{} };
  setStatus('Heard you — one sec…');
  if (DEBUG) console.debug('[ctrl] queued turn:', _queuedTurn);
  // Safety fallback: if for any reason we miss tts:ended, try draining soon.
  setTimeout(() => { if (!busy) drainQueue(); }, 900);
}
function drainQueue() {
  if (!_queuedTurn) return;
  const next = _queuedTurn;
  _queuedTurn = null;
  if (DEBUG) console.debug('[ctrl] draining queued turn:', next);
  // Defer 1 tick so busy=false fully settles
  setTimeout(() => { handleUserTurn(next.text, next.boardEvent, next.opts); }, 0);
}

/* =========================
   Wiring (idempotent)
   ========================= */
export function initController(){
  if (window[WIRE_KEY]) {
    if (DEBUG) console.debug('[ctrl] initController: already wired, skipping');
    return;
  }
  window[WIRE_KEY] = true;

  // Primary bridge from SR → controller
// Primary bridge from SR → controller (exactly one listener)
ensureSingleSpeechListener();

  // Board quick echo (don’t send to server)
  window.addEventListener('board:user-echo', (e) => {
    const txt = (e.detail ?? '').toString().trim();
    if (txt) appendUserOnce(txt);
  });

  // Board interactive events → server (+ keep expect window alive)
  window.addEventListener('board:event', (e) => {
    startExpecting(12_000);
    handleUserTurn('', e.detail);
  });

  // Drain queued answers when TTS ends — attach ONCE
  if (!window[TTS_KEY]) {
    window.addEventListener('tts:ended', () => {
      if (DEBUG) console.debug('[ctrl] tts:ended → drainQueue');
      if (!busy) drainQueue();
      setTimeout(() => { if (!busy) drainQueue(); }, 120);
    });
    window[TTS_KEY] = true;
  }

  if (DEBUG) console.debug('[ctrl] initController: wired');
}

/* =========================
   Core turn handler (queues while busy)
   ========================= */
export async function handleUserTurn(text = '', boardEvent = null, opts = {}) {
  const st = getState();
  if (!st.uid) { setStatus('Please sign in to use Sunny.'); return; }

  // Do not auto-advance with empty input while awaiting a user answer
  if (awaitingUser && !text && !boardEvent) {
    if (DEBUG) console.debug('[ctrl] blocked: awaiting user input');
    return;
  }

  // If a turn is in flight and this "text" is identical to the one we’re already processing, ignore.
  if (busy && text && sig(text) === sig(inflightUserText)) {
    if (DEBUG) console.debug('[ctrl] ignored duplicate in-flight text');
    return;
  }

  if (busy) {
    if (text || boardEvent) queueTurn(text, boardEvent, opts);
    return;
  }

  let token;
  try {
    busy = true;
    if (DEBUG) console.debug('[ctrl] handleUserTurn begin:', { text, boardEvent });

    if (text && !opts.silent) appendUserOnce(text);
    inflightUserText = text || ''; // track for duplicate suppression while busy

    setStatus('Thinking…');
    token = ++turnToken;

    const interpreterOn = (st.mode === 'interpreter');
    const targetLang = interpreterOn
      ? (st.currentLang || st.profileLang || 'en-US')
      : (st.profileLang || st.currentLang || 'en-US');

    const age = st.age ?? 18;
    const tutorOn = !!(st.tutorActive || age < 18 || st.mode === 'tutor');

    const payload = {
      user_text: text,
      include_seed: false,
      uid: st.uid,
      name: getFirstName(),
      age: st.age,
      mode: st.mode,
      lang: targetLang,
      profile_lang: st.profileLang,
      no_lang_guess: !interpreterOn,
      interpreter: interpreterOn,
      tutor: tutorOn,
      study: !!st.studyEnabled,
      history: st.history.slice(-12),
      prefs: st.prefs,
      memory: { plan_json: st.plan_json, last_assessed_at: st.last_assessed_at },
      board_event: boardEvent
    };

    let out;
    try {
      out = await API.chat(payload);
    } catch (err) {
      console.error('[controller] chat error', err);
      setStatus('Network error');
      return;
    }
    if (token !== turnToken) { return; }

    const reply = (out?.reply || '').trim().replace(/^$begin:math:text$dev$end:math:text$\s*/i,'');
    if (!reply && !out?.board) { setStatus('Ready'); return; }

    // Prefer chat reply unless board snippet is distinct content
    const snippet = boardSnippet(out?.board);
    const rSig = sig(reply), sSig = sig(snippet);
    let coachText = reply || snippet || '';
    if (reply && snippet && (rSig === sSig || rSig.includes(sSig) || sSig.includes(rSig))) {
      coachText = reply;
    }
    if (text && sig(coachText) === sig(text)) {
      coachText = '';
    }

    if (coachText) {
      appendCoachOnce(coachText);
      set({ lastCoach: coachText, _lastCoachAt: Date.now() });
      try { window.dispatchEvent(new CustomEvent('coach:utterance', { detail: coachText })); } catch {}
    }
    setModelTag(out?.model_used || 'model');

    // Persist plan JSON if present
    try {
      const plan = extractPlanJSON(coachText);
      if (plan) set({ plan_json: plan, last_assessed_at: Date.now() });
    } catch {}

    // Decide whether to expect an answer
    const expecting = willExpectAnswer(coachText, out?.board);
    const expectMs  = expecting ? (isInteractive(out?.board) ? 20_000 : 10_000) : 0;
    awaitingUser = !!expectMs;

    // ⬅️ NEW: pre-arm the window so SR is ready the instant TTS ends
if (expectMs) {
  try {
    startExpecting(expectMs + 4000); // +4s headroom while the coach is still talking
  } catch {}
}

// Pre-block SR to avoid the tiny gap before the audio element fires 'play'
try {
  if (coachText && getState().voiceEnabled) {
    // pre-signal so SR pauses immediately
    window.dispatchEvent(new CustomEvent('tts:started', { detail: { reason: 'prestart' } }));
    await TTS.speak(coachText); // tts.js will also fire real started/ended
  }
} catch (e) {
  console.warn('[controller] TTS speak failed', e);
} finally {
  if (expectMs) startExpecting(expectMs);  // refresh window “from now”
  else          stopExpecting();
}

    const allowBoard = getState().studyEnabled || !!boardEvent;
    if (out?.board && allowBoard) {
      Board.render(out.board);
    } else if (!allowBoard) {
      Board.clear();
    }

    setStatus('Ready');
  } finally {
    busy = false;
    inflightUserText = ''; // clear after the turn truly ends
    drainQueue();
    if (text || boardEvent) awaitingUser = false; // unlock after a real user action
  }
}

/* =========================
   Optional direct hook (for tests/devtools)
   ========================= */
try {
  window.__SunnyHandleUserTurn = (txt) => {
    if (DEBUG) console.debug('[ctrl] __SunnyHandleUserTurn:', txt);
    handleUserTurn(String(txt || ''));
  };
} catch {}

/* =========================
   Login bootstrap (unchanged)
   ========================= */
export function afterLoginBootstrap({ isReturning = false } = {}) {
  const st = getState();
  const first = getFirstName() || 'friend';

  if (isReturning) {
    const msg =
      `Greet me by my first name (${first}). Resume exactly where we left off with the next small step.`;
    return handleUserTurn(msg, null, { silent: true });
  }

  if ((st.age ?? 18) < 13) {
    const msg =
      `Greet me by my first name (${first}). Start a quick kid baseline assessment across reading/listening, ` +
      `phonics/letters, math (very easy first), science/general knowledge, and logic/executive function. ` +
      `Ask ONE very short question at a time. Keep it encouraging and age-appropriate. ` +
      `At the end, produce a concise JSON plan labeled [PLAN_JSON] in a \`\`\`json block.\`\`\` ` +
      `Speak ONLY in my profile language.`;
    return handleUserTurn(msg, null, { silent: true });
  }

  const msg = `Greet me by my first name (${first}). Ask how you can help today.`;
  return handleUserTurn(msg, null, { silent: true });
}
