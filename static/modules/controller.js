// /static/modules/controller.js  (v121 — idempotent wiring + duplicate in-flight guard)
import { getState, set, pushHistory, getFirstName } from 'state';
import * as API from 'api';
import * as TTS from 'tts';
import * as Board from 'board';
import { appendBubble, setModelTag, setStatus } from 'ui';
import { rtcConnect } from 'sr';
import { rtcSpeak, rtcIsActive } from 'sr'; // ⬅ add this import
import { beginAssistantStream, appendAssistantStream, finalizeAssistantStream } from 'ui';
window.ONE_ENGINE = true;   // the only flag we use going forward
window.__rtcGreeted = false;

if (window.__rtcDC && !window.__rtcDC.__logWrap) {
  const orig = window.__rtcDC.send.bind(window.__rtcDC);
  window.__rtcDC.send = (msg)=>{ console.debug('[DC SEND]', msg); return orig(msg); };
  window.__rtcDC.__logWrap = true;
}

const DEBUG = !!window.DEBUG_CTRL;
// Never block a turn because of local grading.
// We can still show hints/boards, but always send the user text to /chat.
const NEVER_BLOCK_ANSWERS = true;
let turnToken = 0;
let busy = false;
let awaitingUser = false; // prevent self-advance while waiting for answer

// --- wiring & dedupe guards ---
const WIRE_KEY = '__SUNNY_CTRL_WIRED_V35';
const TTS_KEY  = '__SUNNY_CTRL_TTS_WIRED_V35';
let inflightUserText = ''; // current text being processed (for busy-duplicate guard)
let lastSpeechSig = '', lastSpeechAt = 0;
const SPEECH_DEDUPE_MS = 1500;
const sig = s => String(s || '')
  .toLowerCase().replace(/\s+/g,' ')
  .replace(/[^\p{L}\p{N}\s]/gu,'').trim()
  .slice(0,200);
// ---- Ambiguity manager state ----
let __lastHintSig = '', __lastHintAt = 0;
const _sig = sig; // alias
// Parse a candidate detail (works with string fallback too)

/* ---------- Sleep / Wake / Idle helpers ---------- */
function isoNow() { try { return new Date().toISOString(); } catch { return ""; } }

function sleepSunny(reason = 'user') {
  try { set && set({ _sleeping: true, _autodrive: false, _sleep_reason: reason, _sleep_at: Date.now() }); } catch {}
  try { Board && Board.clear && Board.clear(); } catch {}
  try { stopExpecting && stopExpecting(); } catch {}  // ok if undefined
  const dc = window.__rtcDC;
  try {
    if (dc && typeof dc.send === 'function') {
      dc.send(JSON.stringify({
        type: 'response.create',
        response: { instructions: 'Okay, I’ll rest now. Say “Hello Sunny” to wake me up.', modalities: ['audio','text'] }
      }));
    }
  } catch {}
  // best-effort session save into plan_json
  try {
    if (typeof getPlan === 'function' && typeof updatePlan === 'function') {
      const p = getPlan() || {};
      const sessions = (typeof p.sessions === 'number' ? p.sessions : 0) + 1;
      updatePlan({ last_session_end: isoNow(), sessions });
    }
  } catch {}
  try { setStatus && setStatus('Sleeping'); } catch {}
}

function wakeSunny() {
  try { set && set({ _sleeping: false }); } catch {}
  try { setStatus && setStatus('Listening…'); } catch {}
  try { window.__rtcGreeted = false; } catch {}
  try { __greetAndKickoffByState && __greetAndKickoffByState(); } catch {}
}

function touchActivity() {
  try { window.__lastActivityAt = Date.now(); } catch {}
}

function startIdleMonitor() {
  if (window.__idleTimerOn) return;
  window.__idleTimerOn = true;
  window.__lastActivityAt = Date.now();
  // Check every 15s; sleep after 5 minutes of inactivity
  setInterval(() => {
    try {
      const st = (typeof getState === 'function') ? (getState() || {}) : {};
      if (st._sleeping) return;
      const now = Date.now();
      const idleMs = now - (window.__lastActivityAt || now);
      if (idleMs > 5 * 60 * 1000) { // 5 minutes
        sleepSunny('idle');
      }
    } catch {}
  }, 15000);
}

function enableOneEngineRealtime() {
  if (window.ONE_ENGINE) return;
  window.ONE_ENGINE = true;

  // 1) One-engine flag
  window.ONE_ENGINE = true;

  // 2) Suppress REST /chat globally (without touching API module)
  try {
    if (!window.__origFetch) {
      window.__origFetch = window.fetch.bind(window);
      window.fetch = async function(input, init) {
        try {
          const url = (typeof input === 'string') ? input : (input?.url || '');
          if (url && url.includes('/chat')) {
            if (window.DEBUG) console.debug('[ONE_ENGINE] /chat suppressed via fetch shim', { url });
            const body = JSON.stringify({ reply: null, board: null, model_used: 'gpt-4o-realtime' });
            return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
        } catch (err) {
          // fall through to real fetch
        }
        return window.__origFetch(input, init);
      };
    }
  } catch (e) {
    console.warn('[ONE_ENGINE] fetch shim install failed; continuing', e);
  }

  // 3) Stream Realtime assistant text into chat bubbles
  let currentRid = null;

  window.addEventListener('rtc:assistant-text', (e) => {
    window.__streamingCoach = true;
    const { id, delta } = (e && e.detail) || {};
    if (!id) return;
    if (currentRid !== id) {
      currentRid = id;
      try { beginAssistantStream(id, ""); } catch {}
    }
    if (delta) {
      try { appendAssistantStream(id, delta); } catch {}
    }
  });

window.addEventListener('rtc:assistant-final', (e) => {
  const detail = (e && e.detail) || {};
  const id    = detail.id;
  const text  = (detail.text || "").trim();
try { touchActivity && touchActivity(); } catch {}
  if (!text) return;

  if (id) {
    // Normal streaming case: ensure a stream exists, then finalize it
    if (typeof currentRid === 'undefined' || currentRid !== id) {
      try { beginAssistantStream && beginAssistantStream(id, ""); } catch {}
    }
    try { finalizeAssistantStream && finalizeAssistantStream(id, text); } catch {}
    try { currentRid = null; } catch {}
  } else {
    // Non-streaming final (no deltas, no id): append once directly
    try { appendCoachOnce && appendCoachOnce(text); } catch {}
  }

  // --- Auto-continue + adaptive check-ins (autodrive mode) ---
  try {
    const st = (typeof getState === 'function') ? (getState() || {}) : {};
    if (st._autodrive) {
      const dc = window.__rtcDC;
      const isQuestion  = /[?]\s*$/.test(text);
      const isClosure   = /\b(thanks|thank you|see you (next time|soon)|have a (wonderful|great) day|that'?s all|we'?re done|goodbye|bye)\b/i.test(text);
      const now         = Date.now();

      // increment question count when assistant asks one
      if (isQuestion) {
        try { set && set({ _qcount: (st._qcount || 0) + 1 }); } catch {}
      }

      // if the model tries to wrap up, veto it and continue
      if (isClosure && dc && typeof dc.send === 'function') {
        dc.send(JSON.stringify({
          type: 'response.create',
          response: { instructions: 'Do not wrap up. Continue immediately with the next short question in a different topic if helpful.', modalities: ['audio','text'] }
        }));
      }

      // gentle periodic check-in (no board; the model will ask and keep listening)
      const CHECK_EVERY_Q = 14;             // ~1 “round”
      const MIN_GAP_MS    = 2 * 60 * 1000;  // don't spam check-ins
      const qcount        = (st._qcount || 0);
      const lastCheck     = (st._lastCheckAt || 0);

      // trigger a check-in only on non-question lines so we don’t interrupt a question
      if (!isQuestion && qcount > 0 && (qcount % CHECK_EVERY_Q === 0) && (now - lastCheck) > MIN_GAP_MS) {
        if (dc && typeof dc.send === 'function') {
          dc.send(JSON.stringify({
            type: 'response.create',
            response: { instructions: 'Quick check-in: ask if the learner wants to keep going or switch to a new topic. If they say keep going, continue; otherwise switch topics and continue.', modalities: ['audio','text'] }
          }));
        }
        try { set && set({ _lastCheckAt: now, _round: (st._round || 1) + 1 }); } catch {}
      }
    }
  } catch {}

  try { setModelTag && setModelTag('gpt-4o-realtime'); } catch {}
});

  console.debug('[ctrl] ONE_ENGINE wiring active');
}

function parseCandidate(detail) {
  if (typeof detail === 'string') {
    return { text: detail, route:'stt', type:'open', value:null, conf:1.0 };
  }
  const d = detail || {};
  return {
    text : (typeof d.text === 'string' ? d.text : ''),
    route: d.route || 'stt',
    type : d.type  || 'open',
    value: (d.value != null ? String(d.value) : null),
    conf : typeof d.conf === 'number' ? d.conf : 1.0
  };
}

function ynNormalize(s) {
  const w = String(s||'').trim().toLowerCase();
  if (['y','yes','yeah','yep','ok','okay','true','sure'].includes(w)) return 'yes';
  if (['n','no','nope','false'].includes(w)) return 'no';
  return null;
}

// --- de-dupe helpers (5s window) ---
let lastUserSig = '',  lastUserAt  = 0;
let lastCoachSig = '', lastCoachAt = 0;
const DEDUPE_MS = 5000;
let pendingQ = null;      // { kind:'add'|'sub'|'phonics', a,b, letter, answer }
let hintTimer = 0;
let timeoutAdvanceTimer = 0;
const NO_STALL_TIMEOUT_PAD = 1200; // ms after expect window to auto-advance
function defaultHintFor(pq) {
  const id = String(pq?.id || '').toLowerCase();
  const et = String(pq?.expectType || '').toLowerCase();

  if (id.startsWith('math') || et === 'number') return "Say just the number.";
  if (id.startsWith('phonics') || et === 'letter') return "Say just the letter sound.";
  if (id.includes('pattern') || id.includes('color')) return "Say the next color only.";
  return "Try a short answer — one or two words.";
}

/* single speech:final listener + dedupe identical queued turns */
let __speechAbort;  // AbortController for the listener
// --- number-word support (en-US 0..20) ---

// --- Board-first render switch ---
const PRERENDER_BOARD = true; // flip to false to revert to old behavior

function shouldPrerenderBoard(replyText, boardJson) {
  // Keep it simple for now: if a board payload exists, pre-render it.
  return PRERENDER_BOARD && !!boardJson;
}
function parseQuestion(txt){
  const s = String(txt||'').toLowerCase();

  // math (plus/minus) — handle "... equals" too
  let m = s.match(/what\s+is\s+(\d+)\s*(?:\+|plus)\s*(\d+)(?:\s*(?:=|equals))?/);
  if (m) return { kind:'add', a:Number(m[1]), b:Number(m[2]), answer:Number(m[1])+Number(m[2]) };

  m = s.match(/what\s+is\s+(\d+)\s*(?:-|minus)\s*(\d+)(?:\s*(?:=|equals))?/);
  if (m) return { kind:'sub', a:Number(m[1]), b:Number(m[2]), answer:Number(m[1])-Number(m[2]) };

  // phonics (“what sound (does)? the letter b (make|makes|say)”)
  m = s.match(/what\s+sound(?:\s+does)?\s+(?:the\s+)?letter\s+["']?([a-z])["']?(?:\s+make|\s+makes|\s+say)\b/);
  if (m) return { kind:'phonics', letter: m[1].toUpperCase() };

  // number after N
  m = s.match(/what\s+(?:number\s+)?comes\s+after\s+(\d+)/);
  if (m) return { kind:'afterNum', n:Number(m[1]), answer:Number(m[1])+1 };

  // next letter
  m = s.match(/what\s+letter\s+comes\s+after\s+["']?([a-z])["']?/);
  if (m) {
    const L = m[1].toLowerCase();
    const next = String.fromCharCode(((L.charCodeAt(0)-97+1)%26)+97);
    return { kind:'afterLetter', letter:L.toUpperCase(), answer: next.toUpperCase() };
  }

  // opposite of "big"
  m = s.match(/opposite\s+of\s+["']?([a-z]+)["']?/);
  if (m) return { kind:'opposite', word:m[1].toLowerCase() };

  // color mix: mix red and blue
  m = s.match(/what\s+color\s+do\s+you\s+get\s+when\s+you\s+mix\s+([a-z]+)\s+and\s+([a-z]+)/);
  if (m) return { kind:'mixColor', a:m[1].toLowerCase(), b:m[2].toLowerCase() };

  // how many fingers on one hand
  if (/how\s+many\s+fingers?.*one\s+hand/.test(s)) return { kind:'fingers', answer:5 };

  // man's best friend
  if (/man'?s\s+best\s+friend/.test(s)) return { kind:'bestFriend', answer:'dog' };

  // simple alternating pattern: “what comes next in this pattern: circle, square, circle, square, ...?”
  m = s.match(/what\s+comes\s+next.*?:\s*([a-z\s,]+)\??/);
  if (m) {
    const toks = m[1].split(',').map(t=>normalizeEdgePunct(t)).filter(Boolean);
    if (toks.length >= 3) {
      const n=toks.length;
      // Detect ABAB… (or ABA…)
      if (n>=4 && toks[n-4]===toks[n-2] && toks[n-3]===toks[n-1] && toks[n-2]!==toks[n-1]) {
        return { kind:'pattern', next:toks[n-2] }; // A,B,A,B → next A
      }
      if (toks[n-3]===toks[n-1] && toks[n-2]!==toks[n-1]) {
        return { kind:'pattern', next:toks[n-2] }; // A,B,A → next B
      }
    }
  }

  return null;
}

function makeHintBoard(meta){
  if (!meta) return null;
  if (meta.kind==='add') {
    const seq = Array.from({length: meta.b}, (_,i)=>meta.a+i+1).join(' → ');
    return {
      title: 'Let’s solve it together',
      blocks: [
        { type: 'steps', items: [
          `Start at ${meta.a}.`,
          `Count up ${meta.b} steps: ${seq}.`,
          `You land on **${meta.answer}**.`
        ]},
        { type:'quiz', id:'add:1', question:`What is ${meta.a} + ${meta.b}?`,
          options:[meta.answer-1, meta.answer, meta.answer+1], tip:'Try “counting on”.' }
      ]
    };
  }
  if (meta.kind==='sub') {
    return {
      title: 'Try counting back',
      blocks: [
        { type:'steps', items:[
          `Start at ${meta.a}.`,
          `Count back ${meta.b} steps.`,
          `You land on **${meta.answer}**.`
        ]},
        { type:'quiz', id:'sub:1', question:`What is ${meta.a} − ${meta.b}?`,
          options:[meta.answer-1, meta.answer, meta.answer+1], tip:'Count backwards.' }
      ]
    };
  }
  if (meta.kind==='phonics') {
    const L = meta.letter;
    return {
      title: `Letter ${L} sound`,
      blocks: [
        { type:'text', md:`${L} usually says **/b/** like in **ball**, **bat**, **bug**.` },
        { type:'quiz', id:'phon:1', question:`Which word starts with ${L}?`,
          options:[`${L}all`, 'cat', 'sun'], tip:`Listen for the first sound.` }
      ]
    };
  }
    if (meta.kind==='afterNum') {
    return {
      title: 'Counting on',
      blocks: [
        { type:'steps', items:[`Start at ${meta.n}.`,`Count one more.`,`That makes **${meta.answer}**.`]},
        { type:'quiz', id:'after:1', question:`What number comes after ${meta.n}?`,
          options:[meta.n, meta.answer, meta.answer+1], tip:'Add 1.' }
      ]
    };
  }

  if (meta.kind==='afterLetter') {
    return {
      title: `Alphabet order`,
      blocks: [
        { type:'text', md:`After **${meta.letter}** comes **${meta.answer}**.` },
        { type:'quiz', id:'alpha:1', question:`What letter comes after ${meta.letter}?`,
          options:[meta.answer, meta.letter, 'Z'] }
      ]
    };
  }

  if (meta.kind==='opposite') {
    return {
      title: 'Opposites',
      blocks: [
        { type:'text', md:`The opposite of **${meta.word}** is a word with the opposite meaning.` },
        { type:'quiz', id:'opp:1', question:`What is the opposite of "${meta.word}"?`,
          options:[...(OPPOSITES[meta.word]||[]).slice(0,1),'—','—'], tip:'Think of reverse meaning.' }
      ]
    };
  }

  if (meta.kind==='mixColor') {
    const ans = mixColor(meta.a, meta.b) || '—';
    return {
      title: 'Mixing colors',
      blocks: [
        { type:'steps', items:[`Mix **${meta.a}** + **${meta.b}**.`,`You get **${ans}**.`]},
        { type:'quiz', id:'mix:1', question:`What color is ${meta.a} + ${meta.b}?`,
          options:[ans, meta.a, meta.b] }
      ]
    };
  }

  if (meta.kind==='fingers') {
    return {
      title: 'Counting fingers',
      blocks: [
        { type:'text', md:`Most people have **5** fingers on one hand.` },
        { type:'quiz', id:'f:1', question:`How many fingers on one hand?`, options:[4,5,6] }
      ]
    };
  }

  if (meta.kind==='bestFriend') {
    return {
      title: 'Fun fact',
      blocks: [
        { type:'text', md:`"Man's best friend" usually means a **dog**.` },
        { type:'quiz', id:'bf:1', question:`"Man's best friend" is a…`, options:['dog','cat','fish'] }
      ]
    };
  }

  if (meta.kind==='pattern' && meta.next) {
    return {
      title: 'Find the pattern',
      blocks: [
        { type:'text', md:`Look for repeating order. In an **A, B, A, B** pattern, after **B** comes **A**.` },
        { type:'quiz', id:'pat:1', question:`What comes next?`, options:[meta.next,'—','—'] }
      ]
    };
  }
  return null;

}

function isPlausibleAnswer(meta, text){
  const raw = String(text||'').toLowerCase().trim();
  // Strip edge punctuation only (keep slashes for /b/)
  const s = raw.replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu,''); 

  if (meta.kind === 'add' || meta.kind === 'sub') {
    // Accept digits like "20" or words like "twenty"
    return Number.isFinite(parseNumberLike(s));
  }
  if (meta.kind === 'phonics') {
    // Accept a single letter (b), a phoneme (/b/), or a short word starting with the letter
    if (/^\/?[a-z]\/?$/.test(s)) return true;                          
    return new RegExp(`^${meta.letter.toLowerCase()}[a-z]{0,4}$`).test(s);
  }
  return true; // default: let it through
}

function clearHintTimer(){
  if (hintTimer){ clearTimeout(hintTimer); hintTimer = 0; }
  // NEW: also clear the no-stall watchdog
  if (timeoutAdvanceTimer){ clearTimeout(timeoutAdvanceTimer); timeoutAdvanceTimer = 0; }
}

function clarifyHeardUI(heardText){
  Board.render({
    title: 'Did I hear you right?',
    blocks: [
      { type: 'text', md: `I heard: **“${String(heardText||'').slice(0,140)}”**. Is that your answer?` },
      { type: 'quiz', id: 'confirmHeard',
        question: 'Confirm your answer',
        options: ['Yes — submit it', 'No — ask again'],
        tip: 'Tap to confirm or ask me to repeat.' }
    ]
  });
}

function appendUserOnce(text) {
  const now = Date.now(), h = sig(text);
  if (!h) return;
  if (h === lastUserSig && (now - lastUserAt) < DEDUPE_MS) return;
  appendBubble('user', text);
  pushHistory('user', text);
  lastUserSig = h; lastUserAt = now;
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
  _queuedTurn = { text: _asUserText(text || ''), boardEvent: boardEvent || null, opts: opts || {} };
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
// --- STT normalization + heuristics ---

const __SR_LAST = { sig: "", at: 0 };

const LETTER_SOUND_SYLLABLES = {
  b: ["b","ba","buh","beh","bee","be","bi","bo","bu"],
  // add more letters later if you want (keep it small/safe)
};

function normalizeSttForExpect(raw, expectType) {
  let s = String(raw || "").trim();
  s = s.replace(/^[“”"']+|[“”"']+$/g, "");   // strip quotes
  s = s.replace(/[.!?]+$/g, "");             // strip trailing punctuation
  s = s.replace(/\s+/g, " ").trim();         // collapse spaces
  if (!s) return "";

  const low = s.toLowerCase();
  // ignore fillers
  if (/^(mhm|hmm+|uh|um|erm|mmm)$/.test(low)) return "";

  if (expectType === "letter" || expectType === "phoneme" || expectType === "sound") {
    if (/^[a-z]$/i.test(s)) return s.toUpperCase(); // already a single letter

    // very short alpha → map to a letter if it looks like a letter-sound syllable
    if (/^[a-z]{1,4}$/i.test(low)) {
      const lead = low.charAt(0);
      if (LETTER_SOUND_SYLLABLES[lead]?.includes(low)) return lead.toUpperCase();
      if (/^[bcdfghjklmnpqrstvwxyz][aeiou]$/i.test(low)) return lead.toUpperCase(); // e.g. "ba" → "B"
    }
  }
  return s;
}

function looksSentenceLikeAfterNormalize(s) {
  const t = String(s || "").trim();
  if (!t) return false;
  if (/\s/.test(t)) return true;   // has a space → likely a sentence/phrase
  if (t.length > 12) return true;  // long single token
  return false;
}

function isDuplicateStt(s, windowMs = 1500) {
  const now = Date.now();
  const sig = (s || "").toLowerCase();
  if (__SR_LAST.sig === sig && now - __SR_LAST.at < windowMs) return true;
  __SR_LAST.sig = sig;
  __SR_LAST.at = now;
  return false;
}

/* =========================
   Wiring (idempotent)
   ========================= */
export function initController() {
  if (window[WIRE_KEY]) {
    if (DEBUG) console.debug('[ctrl] initController: already wired, skipping');
    return;
  }
  window[WIRE_KEY] = true;
// One-engine: single source of truth + simple log
window.ONE_ENGINE = true;
console.debug('[ctrl] ONE_ENGINE active');

// Hook assistant text coming from Realtime → chat UI (once)
if (!window.__ctrlRtcAssistantHooked) {
  window.addEventListener("rtc:assistant-final", (e) => {
    const text = (e.detail?.text || "").trim();
    if (!text) return;

    // One-engine render path: prefer UI.appendBubble directly
    if (window.UI && typeof UI.appendBubble === "function") {
      UI.appendBubble("coach", text);
    } else {
      // minimal fallback—does not change layout IDs/classes
      const host =
        document.querySelector("[data-chat-list]") ||
        document.getElementById("chat-list") ||
        document.getElementById("chat") ||
        document.body;
      const li = document.createElement("div");
      li.className = "bubble coach";
      li.textContent = text;
      host.appendChild(li);
    }

    try { set({ _lastCoachAt: Date.now() }); } catch {}
  });

  // Optional: keep the streaming hook if you already had it
  window.addEventListener("rtc:assistant-text", () => { /* no-op */ });

  window.__ctrlRtcAssistantHooked = true;
}

// --- BEGIN: one-engine first-gesture greet fallback ---
if (!window.__ctrlOneEngineHelloGuard) {
  window.addEventListener('speech:final', (e) => {
    // Only in one-engine mode; ignore if already greeted
    if (!window.ONE_ENGINE || window.__rtcGreeted) return;

    const txt = String(e?.detail?.text || '').trim().toLowerCase();
    // Only treat very short “hello-like” gestures as the unlock signal
    if (!txt || /\b(hi|hey|hello|yo|sup|bonjour|hola|alors)\b/.test(txt)) {
      // Resolve a first name from state (robust but non-invasive)
      let name = "";
      try {
        const st = (typeof getState === 'function' ? (getState() || {}) : (window.__APP_STATE__ || {}));
        name =
          st?.user?.firstName || st?.user?.firstname ||
          st?.profile?.firstName || st?.profile?.firstname ||
          st?.firstName || st?.firstname || "";

        if (!name && typeof st?.user?.name === 'string') name = st.user.name.split(' ')[0];
        if (!name && typeof st?.profile?.name === 'string') name = st.profile.name.split(' ')[0];
        if (typeof name !== 'string') name = "";
        name = name.trim();
      } catch {}

      const instr = name
        ? `Please greet ${name} by name and ask one welcoming starter question.`
        : `Please greet the learner and ask one welcoming starter question.`;

      try {
        window.__rtcDC?.send(JSON.stringify({
          type: 'response.create',
          response: { instructions: instr, modalities: ['audio'] }
        }));
        window.__rtcGreeted = true;
      } catch {}
      // Swallow this "hello" so it isn't treated as an answer
      return;
    }
  });
  window.__ctrlOneEngineHelloGuard = true;
}
// --- END: one-engine first-gesture greet fallback ---
// Optional: tag the model in the status bar once
try { UI.setModelTag('realtime'); } catch {}

// --- ONE-ENGINE wiring + connect ---
try {
  // Single source of truth flag; I won't introduce new ones

  // Wire UI/stream handlers exactly once
  if (!window.__ONE_ENGINE_WIRED) {
    enableOneEngineRealtime?.();          // sets up rtc:assistant-* listeners, disables /chat path
    window.__ONE_ENGINE_WIRED = true;
  }
} catch (e) {
  console.warn('[ctrl] enableOneEngineRealtime failed; continuing', e);
}

// Bring up OpenAI Realtime (WebRTC) once. Do not auto-connect anywhere else.
setTimeout(() => {
  try {
    if (!window.__RTC_CONNECTING && typeof rtcConnect === 'function') {
      window.__RTC_CONNECTING = true;     // prevents accidental double calls
      console.log('[rtc] calling rtcConnect() from controller');
      rtcConnect({ kickoff: true }).catch(err => {
        console.error('[rtc] connect failed', err);
        window.__RTC_CONNECTING = false;  // allow retry if it failed
      });
    } else if (typeof rtcConnect !== 'function') {
      console.warn('[rtc] rtcConnect not found (sr.js export missing?)');
    }
  } catch (e) {
    console.error('[rtc] init error', e);
    window.__RTC_CONNECTING = false;
  }
}, 50);

  // If you keep an AbortController at module scope, reuse it:
  // let __speechAbort;
  if (typeof __speechAbort !== 'undefined' && __speechAbort) __speechAbort.abort?.();
  __speechAbort = new AbortController();

// === ONE-ENGINE: wire assistant text → chat bubbles ===
if (!window.__rtcCoachWired) {
  window.__rtcCoachWired = true;

  // Minimal helper to render Sunny's line no matter which UI function exists
  const renderCoachLine = (txt) => {
    const line = (txt || "").trim();
    if (!line) return;
    try {
      if (typeof appendCoachOnce === "function") return appendCoachOnce(line);
      if (window.UI && typeof window.UI.appendCoachOnce === "function") return window.UI.appendCoachOnce(line);
      if (typeof addChat === "function") return addChat("coach", line);
      // Fallback: console (won't crash)
      console.log("[coach]", line);
    } catch {}
  };

  // Stream deltas (optional typing preview)
  window.addEventListener("rtc:assistant-text", (e) => {
    // If you have a typing indicator API, you could update it here with e.detail.full
    // Example: UI.setCoachTyping(e.detail.full)
  });

// Final assembled assistant text → commit bubble (legacy path)
window.addEventListener("rtc:assistant-final", (e) => {
  if (window.__streamingCoach) return;
  if (window.ONE_ENGINE) return;   // One-Engine uses the streaming finalizer above

  console.debug('[final-legacy] fired');  // ← add this line here

  const final = (e?.detail?.text || "").trim();
  if (!final) return;
  renderCoachLine(final);
  try {
    const st = (typeof getState === 'function') ? (getState() || {}) : {};
    set({ _lastCoachAt: Date.now(), awaitingUser: true, _expectType: (st._expectType || 'word') });
    setStatus('Listening…');
  } catch {}
});
}

window.addEventListener('speech:final', async (e) => {
  const cand = parseCandidate(e?.detail);
  const txt  = String(cand.text || '').trim();
  if (DEBUG) console.debug('[ctrl] speech:final received cand:', cand);
  if (!txt && cand.value == null) return;

  // 1) Post-TTS freeze guard (unchanged)
  try {
    const st = getState() || {};
    const lastCoachAt = st._lastCoachAt || 0;
    if (Date.now() - lastCoachAt < 700) {
      if (DEBUG) console.debug('[ctrl] drop: within post-TTS freeze');
      return;
    }
  } catch {}

  // 2) Echo guard (unchanged)
  if (looksLikeEchoOfCoach(txt)) {
    if (DEBUG) console.debug('[ctrl] drop: looks like coach echo');
    return;
  }

  // 3) De-dupe while busy (unchanged)
  if (busy && _queuedTurn && sig(_queuedTurn.text) === sig(txt)) {
    if (DEBUG) console.debug('[ctrl] dropped duplicate queued turn');
    return;
  }

  // 4) Expect-type aware gating (UPDATED: normalize first, then gate)
  let exp = 'word';
  try { exp = String((getState()?._expectType) || 'word').toLowerCase(); } catch {}

  // Normalize first so short tokens like "Ba." become "B" before checks
  const norm = normalizeSttForExpect(txt, exp);
  if (!norm) {
    if (DEBUG) console.debug('[ctrl] drop: empty/filler after normalize', { raw: txt });
    return;
  }

  const SHORT_EXPECTS = new Set(['phoneme','letter','sound','yn','yesno','number','choice']);
  if (SHORT_EXPECTS.has(exp)) {
    // only drop if it STILL looks sentence-like AFTER normalization
    if (looksSentenceLikeAfterNormalize(norm) || norm.length > 24) {
      if (DEBUG) console.debug('[ctrl] drop: sentence-like after normalize while expecting', exp, { norm });
      try { startExpecting(8000); } catch {}
      try { set({ awaitingUser: true }); } catch {}
      setStatus('Listening…');
      return;
    }
  } else {
    // exp === 'word' → keep your existing ultra-short junk filter
    if (_isVeryShortNonNumeric && _isVeryShortNonNumeric(norm)) {
      if (DEBUG) console.debug('[ctrl] drop: very short non-numeric noise');
      return;
    }
  }

  // 5) Near-duplicate speech de-dupe (use normalized text)
  const h = sig(norm);
  if (h && h === lastSpeechSig && (Date.now() - lastSpeechAt) < SPEECH_DEDUPE_MS) {
    if (DEBUG) console.debug('[ctrl] dropped near-duplicate speech');
    return;
  }
  lastSpeechSig = h; lastSpeechAt = Date.now();

  // 6) Forward normalized text to the core handler
  handleUserTurn(norm);
}, { signal: __speechAbort.signal });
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

  // When SR asks for typing, show a small input
  window.addEventListener('sr:wantTyping', () => {
    Board.render({
      title: 'Type your answer',
      blocks: [{ type: 'input', id: 'sr:type', prompt: 'Please type your answer here.' }]
    });
    startExpecting(20000);
    awaitingUser = true;
    setStatus('Listening…');
  });

// React when SR actually starts listening (not on TTS timing)

// --- SR ambiguity/router probes (log-only; safe to remove later) ---
if (!window.__srAmbigProbe) {
  window.addEventListener('sr:prompt', (e) => {
    console.log('[probe] sr:prompt', e?.detail); // {kind:'repeat'|'type', text:...}
  });
  window.addEventListener('sr:confirm-guess', (e) => {
    console.log('[probe] sr:confirm-guess', e?.detail); // {token, guess, type}
  });
  // Already have speech:final logs elsewhere, but keep one here for correlation
  window.addEventListener('speech:final', (e) => {
    console.log('[probe] speech:final', e?.detail);
  });
  window.__srAmbigProbe = true;
}

if (!window.__ctrlSRListening) {
  window.addEventListener('sr:listening', () => {
    const st  = (typeof getState === 'function') ? (getState() || {}) : {};
    const exp = st._expectType || st?.pendingQ?.expectType || 'word';
    // One-Engine: greet + kickoff exactly once when SR is truly listening
    if (window.ONE_ENGINE && !window.__rtcGreeted) {
      setTimeout(() => {
        try { __greetAndKickoffByState(); } catch (e) { console.warn('[ctrl] kickoff failed', e); }
      }, 60);
    }

    // Build minimal meta payload per expect type
    let meta = {};
    if (exp === 'letter') {
      const letter =
        (st.pendingQ && (st.pendingQ.letter || st.pendingQ.target)) ||
        st._targetLetter || '';
      if (letter) meta.letter = String(letter).toLowerCase();
      meta.mode = 'sound'; // default phonics mode
    } else if (exp === 'choice') {
      meta.options = Array.isArray(st.pendingQ?.options) ? st.pendingQ.options : [];
    } // number/yn/word need no extra meta

    // Tell SR what shape of answer we expect RIGHT NOW
    try {
      window.dispatchEvent(new CustomEvent('sr:setExpect', { detail: { type: exp, meta } }));
      if (window.DEBUG_SR) console.debug('[ctrl→sr] setExpect via event', { type: exp, meta });
    } catch {}

    // Probe + drain queued turns after SR is truly listening
    try { console.log('[probe] sr:listening expectType =', exp); } catch {}
    if (!busy) drainQueue();
    setTimeout(() => { if (!busy) drainQueue(); }, 120);
  });
  window.__ctrlSRListening = true;
}
try { startIdleMonitor && startIdleMonitor(); } catch {}
  if (DEBUG) console.debug('[ctrl] initController: wired');
}

// ── tiny, local helpers so this is fully drop-in ────────────────────────────

  function normalizeEdgePunct(s){
    return String(s||'').toLowerCase().trim()
      .replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu,'');
  }
  const EN_NUM_WORDS = {
    zero:0, one:1, two:2, three:3, four:4, five:5, six:6, seven:7, eight:8, nine:9,
    ten:10, eleven:11, twelve:12, thirteen:13, fourteen:14, fifteen:15,
    sixteen:16, seventeen:17, eighteen:18, nineteen:19, twenty:20
  };

const OPPOSITES = {
  big:['small','little','tiny'],
  small:['big','large'],
  up:['down'], down:['up'],
  hot:['cold'], cold:['hot'],
  day:['night'], night:['day'],
  left:['right'], right:['left'],
  open:['closed','shut'], closed:['open'],
  yes:['no'], no:['yes'],
  fast:['slow'], slow:['fast'],
  happy:['sad'], sad:['happy'],
};

function isOpposite(word, ans){
  const w = String(word||'').toLowerCase();
  const a = normalizeEdgePunct(ans);
  const list = OPPOSITES[w] || [];
  return list.includes(a);
}

const MIX = {
  'red+blue':'purple','blue+red':'purple',
  'red+yellow':'orange','yellow+red':'orange',
  'blue+yellow':'green','yellow+blue':'green',
  'white+black':'gray','black+white':'gray','black+grey':'gray','white+grey':'gray'
};

function mixColor(a,b){
  return MIX[`${a}+${b}`] || MIX[`${b}+${a}`] || '';
}
function _lettersOnly(s){ return String(s||'').replace(/[^a-z]/gi,''); }

function _tokenLen(s){
  const str = String(s||'');
  const letters = (str.match(/[a-z]/gi)||[]).length;
  const digits  = (str.match(/\d/g)||[]).length;
  return letters + digits;
}
// Non-empty but extremely short, and NOT a pure number (so “5” still ok)
function _isVeryShortNonNumeric(s){
  const t = String(s||'').trim();
  if (!t) return true;
  if (/^\d+$/.test(t)) return false;       // allow 1–2 digit numbers
  return _tokenLen(t) <= 2;                // block things like “Ba”, “Sa”, “Na”
}

function parseNumberLike(s){
  const str = String(s || '').toLowerCase().trim();
  // Try digits first
  const asDigits = parseInt(str.replace(/[^\d-]/g,''), 10);
  if (Number.isFinite(asDigits)) return asDigits;

  // Words 0..20
  const word = str.replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu,'');
  if (word in EN_NUM_WORDS) return EN_NUM_WORDS[word];

  // Common homophones / near-miss spellings
  const H = {
    'oh':0,'o':0,'zero':0,
    'one':1,'won':1,'juan':1,
    'two':2,'to':2,'too':2,'tu':2,
    'three':3,'tree':3,
    'four':4,'for':4,'fore':4,
    'five':5,'fiv':5,'fie':5,
    'six':6,'sicks':6,
    'seven':7,
    'eight':8,'ate':8,
    'nine':9,'nein':9
  };
  if (word in H) return H[word];

  return NaN;
}

function judgeAnswer(meta, rawText){
  const s0 = String(rawText ?? '').trim();
  const s  = normalizeEdgePunct(s0);
  if (!meta) return { verdict: 'ambiguous', user: s };

  // ——— helpers (scoped) ———
  const lettersOnly = (x) => String(x||'').replace(/[^a-z]/gi,'');
  const isVeryShortNonNumeric = (x) => {
    const t = String(x||'').trim();
    if (!t) return true;
    if (/^\d+$/.test(t)) return false; // keep "5", "12" valid
    const len = (t.match(/[a-z0-9]/gi)||[]).length;
    return len <= 2; // "Ba", "Sa", "Na" → ambiguous
  };

  // ——— specific judges ———
  if (meta.kind === 'afterNum') {
    const n = parseNumberLike(s);
    if (!Number.isFinite(n)) return { verdict:'ambiguous', user:s };
    return { verdict: n === meta.answer ? 'correct' : 'incorrect', user:s, numeric:n };
  }

  if (meta.kind === 'afterLetter') {
    const first = (s.replace(/[^a-z]/gi,'').charAt(0) || '').toUpperCase();
    if (!first) return { verdict:'ambiguous', user:s };
    return { verdict: first === meta.answer ? 'correct' : 'incorrect', user:s };
  }

  if (meta.kind === 'opposite') {
    if (!s) return { verdict:'ambiguous', user:s };
    return { verdict: isOpposite(meta.word, s) ? 'correct' : 'incorrect', user:s };
  }

  if (meta.kind === 'mixColor') {
    const ans = mixColor(meta.a, meta.b);
    const norm = (w)=> String(w||'').replace(/\W+/g,'').toLowerCase();
    const syn  = { purple:['violet'], gray:['grey','gray'], green:[], orange:[], blue:[], red:[], yellow:[] };
    const ok = ans ? (norm(s)===norm(ans) || (syn[ans]||[]).some(x=>norm(s)===norm(x))) : false;
    return { verdict: ok ? 'correct' : 'incorrect', user:s };
  }

  if (meta.kind === 'fingers') {
    const n = parseNumberLike(s);
    return { verdict: n===5 ? 'correct' : (!Number.isFinite(n) ? 'ambiguous' : 'incorrect'), user:s, numeric:n };
  }

  if (meta.kind === 'bestFriend') {
    const ok = /\bdog(s)?\b/i.test(s);
    return { verdict: ok ? 'correct' : 'incorrect', user:s };
  }

  if (meta.kind === 'pattern' && meta.next) {
    return { verdict: normalizeEdgePunct(s) === normalizeEdgePunct(meta.next) ? 'correct' : 'incorrect', user:s };
  }

  if (meta.kind === 'add' || meta.kind === 'sub'){
    const n = parseNumberLike(s);
    if (!Number.isFinite(n)) return { verdict: 'ambiguous', user: s };
    return { verdict: n === meta.answer ? 'correct' : 'incorrect', user: s, numeric: n };
  }

  // —— PHONICS (letter sound) ——
  if (meta.kind === 'phonics') {
  // Expected letter, e.g., "B"
  const L = String((meta.letter || meta.L || '').toLowerCase());
  const singleToken = !/\s/.test(s);
  const sl = s.toLowerCase();

  // 1) Accept the letter itself ("b" or "/b/")
  if (singleToken) {
    const bare = s0.replace(/[\/\s]/g, '').toLowerCase();
    if (bare === L && /^[a-z]$/.test(bare)) {
      return { verdict: 'correct', user: s };
    }
  }

  // 2) Accept simple consonant+vowel approximations: "ba", "be", "bi", "bo", "bu"
  if (singleToken && new RegExp(`^${L}[aeiou]$`, 'i').test(sl)) {
    return { verdict: 'correct', user: s };
  }

  // 3) Accept “sound-like” spellings: "buh", "brrr", "sss", "mmm", "fff", "shhh", etc.
  const soundy = new RegExp(
    `^(?:` +
      `${L}{2,}` +                      // sss, mmm, zzz, etc.
      `|${L}(?:uh|ah|eh|ih|oh)$` +      // buh, duh, tuh, guh, kuh, puh, vuh, fuh, zuh
      `|${L}hh+$` +                     // shhh, chhh, thhh (first char matches)
    `)$`, 'i'
  );
  if (singleToken && soundy.test(sl)) {
    return { verdict: 'correct', user: s };
  }

  // 4) If it’s extremely short and not a number, call it ambiguous (will trigger clarify)
  const lettersOnly = (x) => String(x||'').replace(/[^a-z]/gi,'');
  const isVeryShortNonNumeric = (x) => {
    const t = String(x||'').trim();
    if (!t) return true;
    if (/^\d+$/.test(t)) return false; // "5", "12" stay valid
    const len = (t.match(/[a-z0-9]/gi)||[]).length;
    return len <= 2; // "Ba", "Sa" → ambiguous (unless matched above)
  };
  if (isVeryShortNonNumeric(s)) {
    return { verdict: 'ambiguous', user: s, reason: 'short-non-numeric' };
  }

  // 5) Fallback: if they literally said the letter name ("bee" for B), accept
  const letterNames = {
  a:['ay'],
  b:['bee','be','buh'],
  c:['cee','see','sea','si'],
  d:['dee'],
  e:['ee'],
  f:['eff'],
  g:['gee'],
  h:['aitch'],
  i:['eye'],
  j:['jay'],
  k:['kay'],
  l:['ell'],
  m:['em'],
  n:['en'],
  o:['oh','owe'],
  p:['pee'],
  q:['queue','cue'],
  r:['are','ar'],
  s:['ess'],
  t:['tee'],
  u:['you'],
  v:['vee'],
  w:['double u','double-you'],
  x:['ex'],
  y:['why'],
  z:['zee','zed']
};
  if (singleToken && (letterNames[L]?.includes(sl))) {
    return { verdict: 'correct', user: s };
  }

  // Otherwise, let the normal flow handle it (likely ambiguous → clarify)
  return { verdict: 'ambiguous', user: s, reason: 'phonics-unclear' };
  }

  // Default: delegate to clarify/model
  return { verdict: 'ambiguous', user: s };
}

function __intent(text){
  const s = normalizeEdgePunct(text).toLowerCase();
  if (!s) return null;
  if (/\b(repeat|say again|one more time)\b/.test(s)) return 'repeat';
  if (/\b(skip|next one|pass)\b/.test(s)) return 'skip';
  if (/\b(i don.?t know|idk|not sure)\b/.test(s)) return 'dontknow';
  if (/\bhint|help\b/.test(s)) return 'hint';
  return null;
}

let __clarifyActive = false; // if not already declared elsewhere
// INCORRECT: speak a concise hint, keep mic open, and escalate after a couple tries
async function handleIncorrect(text, pendingQ) {
  const now  = Date.now();
  const sig  = _sig(text);
  const same = (sig && sig === __lastHintSig && (now - __lastHintAt) < 1500);

  // Debounce duplicate hints for near-identical blips
  if (!same) {
    const hint = pendingQ?.hint || defaultHintFor(pendingQ);
    try { await TTS.speak(hint); } catch {}
    __lastHintSig = sig; __lastHintAt = now;
  }

  // Track tries on the pending question
  pendingQ._tries = (pendingQ._tries || 0) + 1;

  // Give them a fresh expect window after we speak the hint
  if (typeof startExpecting === 'function') startExpecting(9000); // 9s
  if (typeof setStatus === 'function') setStatus('Listening…');
  if (typeof set === 'function') set({ awaitingUser: true });

  // Escalate: after 2 misses, show clarify/choices or move on
  if (pendingQ._tries >= 2) {
    // If you have a clarify UI, show it once:
    if (!getState()?._clarifyText) {
      // Voice-first clarify: “Say it again?”
      if (typeof set === 'function') set({ _clarifyText: (pendingQ?.prompt || '') });
      try { await TTS.speak("No worries — try once more with a short answer."); } catch {}
      if (typeof startExpecting === 'function') startExpecting(9000);
      return;
    }
    // Or if your board supports choices, switch to a multiple-choice fallback:
    if (typeof renderBoardForIncorrect === 'function') {
      renderBoardForIncorrect(pendingQ); // optional hook you may already have
      return;
    }
  }
}
  // ───────────────────────────────────────────────────────────────────────────
let __lastClarifySig = '';
let __lastClarifyAt  = 0;
// Always coerce any "text" into a string the server will accept
function _asUserText(x) {
  if (typeof x === 'string') return x;
  if (x == null) return '';
  // Some call sites might hand us { text: "..." } or numbers etc.
  if (typeof x === 'object' && typeof x.text === 'string') return x.text;
  return String(x);
}


// Detects prompts that expect a numeric answer (sequence blanks, "what comes next", "how many", etc.)
function _extractNumberIntentFromText(t) {
  const s = String(t || '');

  // e.g., "2, 4, 6, __, 10" or any ", __" / ", ___" / ", ?"/"blank"
  const hasBlankSeq =
    /(?:^|[^\d])\d+\s*,\s*\d+(?:\s*,\s*\d+)*\s*,\s*(?:__|_+|\?|blank\b)/i.test(s);

  // e.g., "what number comes next", "comes next", "fill in the blank"
  const nextLike =
    /\b(what\s+number\s+comes\s+next|comes\s+next|fill\s+in\s+the\s+blank)\b/i.test(s);

  // e.g., "how many", "sum up", "add up", "total"
  const explicitNum =
    /\b(how\s+many|sum\s+up|add\s+up|total|count)\b/i.test(s);

  return (hasBlankSeq || nextLike || explicitNum) ? { kind: 'number' } : null;
}

// --- Echo & sentence-like guards ---
function looksLikeEchoOfCoach(txt) {
  const st = (typeof getState === 'function') ? (getState() || {}) : {};
  const coach = (st.lastCoach || (typeof window !== 'undefined' ? window.__lastCoachText : '') || '').trim();
  if (!coach) return false;

  const now = Date.now();
  const lastAt = st._lastCoachAt || (typeof lastCoachAt !== 'undefined' ? lastCoachAt : 0);
  // Only treat as echo if it's very soon after we spoke
  if ((now - lastAt) > 4000) return false;

  const a = sig(txt), b = sig(coach);
  if (!a || !b) return false;

  // Easy substring match for multi-word echoes
  if (a.length >= 12 && (b.includes(a) || a.includes(b))) return true;

  // Token overlap (simple Jaccard-ish)
  const ta = new Set(a.split(' ').filter(Boolean));
  const tb = new Set(b.split(' ').filter(Boolean));
  if (ta.size >= 3) {
    const inter = [...ta].filter(t => tb.has(t)).length;
    const ratio = inter / Math.max(ta.size, 1);
    if (ratio >= 0.6) return true;
  }
  return false;
}

function _isSentenceLike(s) {
  const clean = String(s || '').trim();
  if (!clean) return false;
  const words = clean.split(/\s+/).filter(Boolean);
  return words.length >= 3 || /[.?!,;:]/.test(clean);
}

// Detects prompts that expect a letter/phonics answer, e.g.:
// "What sound does the letter "C" make?" or "Say the sound of 'b'".
function _extractLetterIntentFromText(t) {
  const s = String(t || '');

  // Common phrasings
  // what sound does the letter "C" make?
  let m = s.match(/\bwhat\s+sound\s+does\s+the\s+letter\s*["'“”]?([A-Za-z])["'“”]?\s*make\b/i);
  if (m) return { letter: m[1], mode: 'sound' };

  // what sound does "c" make?
  m = s.match(/\bwhat\s+sound\s+does\s*["'“”]?([A-Za-z])["'“”]?\s*make\b/i);
  if (m) return { letter: m[1], mode: 'sound' };

  // say the sound of the letter "B"
  m = s.match(/\bsay\s+the\s+sound\s+of\s+(?:the\s+letter\s+)?["'“”]?([A-Za-z])["'“”]?\b/i);
  if (m) return { letter: m[1], mode: 'sound' };

  // the letter "b" — what sound?
  m = s.match(/\bthe\s+letter\s*["'“”]?([A-Za-z])["'“”]?\b.*\b(sound|make|says?)\b/i);
  if (m) return { letter: m[1], mode: 'sound' };

  // fallback: generic “letter <x>” combined with “sound”
  m = s.match(/\bletter\s*["'“”]?([A-Za-z])["'“”]?\b/i);
  if (m && /\bsound|phonics?\b/i.test(s)) return { letter: m[1], mode: 'sound' };

  return null;
}

// SR routing compat: update global state and notify sr.js
function _setExpect(type, meta = {}) {
  try { set({ _expectType: type }); } catch {}
  try { window.dispatchEvent(new CustomEvent('sr:setExpect', { detail: { type, meta } })); } catch {}
}

// Strong, cross-module dedupe for assistant bubbles


function appendCoachOnce(text) {
  const raw = (text ?? "").toString();
  // Normalize to collapse whitespace & invisible chars so near-identical lines dedupe
  const norm = raw
    .replace(/[\u200B-\u200D\uFEFF]/g, "") // zero-widths
    .replace(/\s+/g, " ")
    .trim();
  if (!norm) return;

  const now = Date.now();
  const DEDUPE_MS = window.COACH_DEDUPE_MS || 4000;

  // Prefer your existing sig() if available; otherwise use normalized text
  const h = (typeof sig === "function") ? sig(norm) : norm;

  const lastH   = window.__lastCoachSig || null;
  const lastN   = window.__lastCoachNorm || null;
  const lastAt  = window.__lastCoachAt || 0;

  // If either hash OR normalized text matches within the window, skip
  if ((h === lastH || norm === lastN) && (now - lastAt) < DEDUPE_MS) return;

  // Append once
  appendBubble('coach', raw);
  pushHistory('assistant', raw);

  // Share dedupe state globally so multiple modules can see it
  window.__lastCoachSig  = h;
  window.__lastCoachNorm = norm;
  window.__lastCoachAt   = now;
}

/* =========================
   Core turn handler (queues while busy)
   ========================= */
// === DROP-IN: One-engine aware user turn handler ===
export async function handleUserTurn(userText = "", boardEvent = null) {
  const txt = (userText || "").toString().trim();
  const st  = (typeof getState === 'function') ? (getState() || {}) : {};
  try { touchActivity && touchActivity(); } catch {}
  if (typeof setStatus === "function") setStatus("Thinking…");

  // Always show user's bubble immediately
  try {
    if (txt) {
      if (typeof appendUserOnce === "function") appendUserOnce(txt);
      else if (window.UI && typeof window.UI.appendUserOnce === "function") window.UI.appendUserOnce(txt);
      else if (typeof addChat === "function") addChat("user", txt);
    }
  } catch {}

  // ONE-ENGINE: let Realtime produce the assistant reply (audio + text) by itself.
  // We do NOT call /chat for text when there is no board event.
  const ONE_ENGINE = (typeof window.ONE_ENGINE !== 'undefined') ? !!window.ONE_ENGINE : true;
// ONE-ENGINE unified path (sleep/wake → greet-only → typed → idle-arming)
if (ONE_ENGINE && !boardEvent) {
  const st = (typeof getState === 'function') ? (getState() || {}) : {};
  const dc = window.__rtcDC;

  const saysGoodbye    = /\b(good\s*byte|goodbye(?:\s+sunny)?)\b/i.test(txt);
  const saysHelloSunny = /^\s*(hello|hi|hey)\s+sunny\b/i.test(txt);
  const isPlainGreeting = /^\s*(hi|hello|hey)\b(?!\s+sunny\b)/i.test(txt); // greet-only, not "hello sunny"

  // 1) SLEEP on goodbye
  if (saysGoodbye) {
    sleepSunny('user');
    return;
  }

  // 2) If sleeping: only "Hello Sunny" wakes; anything else reminds how to wake
  if (st._sleeping) {
    if (saysHelloSunny) {
      wakeSunny();
    } else if (dc && typeof dc.send === 'function') {
      dc.send(JSON.stringify({
        type: 'response.create',
        response: { instructions: 'I’m resting. Say “Hello Sunny” to wake me up.', modalities: ['audio','text'] }
      }));
    }
    try { startExpecting(8000); } catch {}
    try { set({ awaitingUser: true }); } catch {}
    if (typeof setStatus === "function") setStatus("Sleeping");
    return;
  }

  // 3) GREET-ONLY (short hello, no auto-start)
  if (isPlainGreeting) {
    try {
      const first = (typeof getFirstName === 'function' ? (getFirstName() || '') : '') || 'there';
      if (dc && typeof dc.send === 'function') {
        dc.send(JSON.stringify({
          type: 'response.create',
          response: { instructions: `Hi ${first}!`, modalities: ['audio','text'] }
        }));
      }
    } catch {}
    try { startExpecting(8000); } catch {}
    try { set({ awaitingUser: true }); } catch {}
    if (typeof setStatus === "function") setStatus("Listening…");
    return;
  }

  // 4) TYPED TEXT → Realtime conversation + reply
  if (txt && dc && typeof dc.send === 'function') {
    try {
      dc.send(JSON.stringify({
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: txt }]
        }
      }));
      dc.send(JSON.stringify({
        type: 'response.create',
        response: { modalities: ['audio','text'] }
      }));
    } catch (e) {
      console.warn('[ctrl] DC send failed for typed text', e);
    }
    try { startExpecting(12000); } catch {}
    try { set({ awaitingUser: true }); } catch {}
    if (typeof setStatus === "function") setStatus("Listening…");
    return;
  }

  // 5) No text (empty send) → just arm expect
  try { startExpecting(12000); } catch {}
  try { set({ awaitingUser: true }); } catch {}
  if (typeof setStatus === "function") setStatus("Listening…");
  return;
}



  // If we DO have a board event, call /chat strictly for board updates.
  // (Server should ignore length/tone clamps and return { board } when appropriate.)
  try {
    const payload = {
      lang: st?.lang || "en-US",
      profile_lang: st?.profile_lang || "en-US",
      interpreter: false,
      no_lang_guess: true,
      study: true,
      text: txt || undefined,
      board_event: boardEvent || undefined
    };

    const out = await API.chat(payload); // keep your existing API wrapper

    // ---- DO NOT TTS here in one-engine mode ----
    // Render Study Board if present and allowed
    const allowBoard = (st.studyEnabled !== false) || !!boardEvent;
    if (out?.board && allowBoard) {
      try { Board.render(out.board); } catch (e) { console.warn('[ctrl] board render failed', e); }
    } else if (!allowBoard) {
      try { Board.clear(); } catch {}
    }

    // If server also returned a textual reply, we **display** it but do not speak (RTC will speak its own lines).
    const coachText = (out?.reply || "").trim();
    if (coachText) {
      try {
        if (typeof appendCoachOnce === "function") appendCoachOnce(coachText);
        else if (window.UI && typeof window.UI.appendCoachOnce === "function") window.UI.appendCoachOnce(coachText);
        else if (typeof addChat === "function") addChat("coach", coachText);
      } catch {}
    }

  } catch (err) {
    console.warn("[ctrl] /chat for board event failed", err);
  } finally {
    try { startExpecting(12000); } catch {}
    try { set({ awaitingUser: true }); } catch {}
    if (typeof setStatus === "function") setStatus("Listening…");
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
   Greet + kickoff by state (one-engine)
   ========================= */
function __greetAndKickoffByState() {
  try {
    if (!window.ONE_ENGINE) return;
    if (window.__rtcGreeted) return; // already greeted by sr.js or earlier
    const dc = window.__rtcDC;
    if (!dc || typeof dc.send !== 'function') return;

    const st = (typeof getState === 'function') ? (getState() || {}) : {};
    const first = (typeof getFirstName === 'function' ? (getFirstName() || '') : '') || 'friend';

    const assessed = (typeof planAssessed === 'function')
      ? !!planAssessed()
      : !!(st.last_assessed_at || st.plan?.assessed_v1 || st.assessed_v1);

    const resumeId = (typeof planResumeSectionId === 'function')
      ? (planResumeSectionId() || null)
      : (st.plan?.resume_section_id || st.resume_section_id || st.next_section_id || null);


    let instructions = "";
    // inside __greetAndKickoffByState()

if (resumeId) {
  instructions = `Please greet ${first} by name and resume exactly where you left off.
  Keep turns short and encouraging. Do NOT ask for confirmation before continuing (no "Okay?").
  After brief feedback, immediately ask the next short question.
  Rotate skills naturally (reading, writing, math, logic, science, social skills, general knowledge, healthy habits).
  Do NOT wrap up or say goodbye unless the learner explicitly asks to stop.`;
} else if (!assessed) {
  instructions = `Please greet ${first} by name and start a baseline across
  reading/listening, phonics/letters, math (easy first), science/general knowledge, logic/executive function, and social skills.
  Ask ONE short question at a time; give brief feedback; then ask the next question automatically.
  Do NOT ask for confirmation (no "Okay?"). Rotate topics to keep it fresh.
  Do NOT wrap up or say goodbye unless the learner says stop.`;
} else {
  instructions = `Please greet ${first} by name and ask how you can help today. Keep it one sentence.`;
}

dc.send(JSON.stringify({
  type: 'response.create',
  response: { instructions, modalities: ['audio','text'] }
}));

// add this right after the send()
if (resumeId || !assessed) {
  try { set && set({ _autodrive: true, _qcount: 0, _round: 1, _round_started_at: Date.now(), _lastCheckAt: Date.now() }); } catch {}
}


    window.__rtcGreeted = true; // prevent double kickoff
  } catch (e) {
    console.warn('[ctrl] __greetAndKickoffByState failed', e);
  }
}


/* =========================
   Login bootstrap (unchanged)
   ========================= */
export function afterLoginBootstrap({ isReturning = false } = {}) {
  const state = getState();
  const first = getFirstName() || 'friend';
  if (isReturning) {
    const msg =
      `Greet me by my first name (${first}). Resume exactly where we left off with the next small step.`;
    return handleUserTurn(msg, null, { silent: true });
  }

  if ((state.age ?? 18) < 13) {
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
