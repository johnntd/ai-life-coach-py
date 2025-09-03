// /static/modules/controller.js  (v121 — idempotent wiring + duplicate in-flight guard)
import { getState, set, pushHistory, getFirstName } from 'state';
import * as API from 'api';
import * as TTS from 'tts';
import * as Board from 'board';
import { appendBubble, setModelTag, setStatus } from 'ui';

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


/* =========================
   Wiring (idempotent)
   ========================= */
export function initController() {
  if (window[WIRE_KEY]) {
    if (DEBUG) console.debug('[ctrl] initController: already wired, skipping');
    return;
  }
  window[WIRE_KEY] = true;

  // If you keep an AbortController at module scope, reuse it:
  // let __speechAbort;
  if (typeof __speechAbort !== 'undefined' && __speechAbort) __speechAbort.abort?.();
  __speechAbort = new AbortController();

  window.addEventListener('speech:final', async (e) => {
    const cand = parseCandidate(e?.detail);
    const txt  = String(cand.text || '').trim();
    if (DEBUG) console.debug('[ctrl] speech:final received cand:', cand);
    if (!txt && cand.value == null) return;

   // Drop near-duplicate speech within a short window
   const h = sig(txt);
   if (h && h === lastSpeechSig && (Date.now() - lastSpeechAt) < SPEECH_DEDUPE_MS) {
     if (DEBUG) console.debug('[ctrl] dropped near-duplicate speech');
     return;
   }
   lastSpeechSig = h; lastSpeechAt = Date.now();

    // Drop identical duplicate while busy (prevents triple-queue)
    if (busy && _queuedTurn && sig(_queuedTurn.text) === sig(txt)) {
      if (DEBUG) console.debug('[ctrl] dropped duplicate queued turn');
      return;
    }

    if (txt) return handleUserTurn(txt);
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
/* =========================
   Core turn handler (queues while busy)
   ========================= */
export async function handleUserTurn(text = '', boardEvent = null, opts = {}) {
  text = _asUserText(text);    
  const st = getState();
  if (!st.uid) { setStatus('Please sign in to use Sunny.'); return; }

// Voice-only confirm for clarify UI (Yes/No or repeat same text)
if (text && typeof getState === 'function' && getState()._clarifyText) {
  const last = getState()._clarifyText || '';
  const t = String(text).trim().toLowerCase();

  // If they repeat the same thing, auto-confirm YES
  if (sig(text) === sig(last)) {
    if (typeof __clarifyActive !== 'undefined') __clarifyActive = false;
    set({ _clarifyText: '' });
    return handleUserTurn(last, null, opts); // submit as confirmed
  }

  // Explicit YES (add more languages if you like)
  if (/^(yes|yep|yeah|y)$/i.test(t)) {
    if (typeof __clarifyActive !== 'undefined') __clarifyActive = false;
    set({ _clarifyText: '' });
    return handleUserTurn(last, null, opts);
  }

  // Explicit NO
  if (/^(no|nope|nah|n)$/i.test(t)) {
    if (typeof __clarifyActive !== 'undefined') __clarifyActive = false; // re-ask cleanly
    try { await TTS.speak('No problem — say it one more time!'); } catch {}
    startExpecting(10_000); awaitingUser = true; setStatus('Listening…');
    return;
  }

  // Clarify is active, but user said something else → drop it politely
  if (DEBUG) console.debug('[ctrl] clarify guard dropped:', text);
  return;
}

// If user gave a meta-intent while a question is pending, handle — but NEVER stall
if (text && pendingQ) {
  const intent = __intent(text);
  // Allow “bored / something else / let's …” to pivot immediately
const topicShift = /\b(let'?s|can we|i want to|i wanna|i would like to|i'm bored|this is boring|another|something else|different)\b/i;
if (topicShift.test(String(text))) {
  clearHintTimer();
  set({ _clarifyText: '' });
  pendingQ = null; set({ pendingQ: null, _expectType: 'word' });
  // Fall through to /chat to let the coach adapt now
  awaitingUser = false;
}

  if (intent === 'repeat') {
    // Local re-ask; do NOT call /chat here
    clearHintTimer();
    set({ _clarifyText: '' });
    try { await TTS.speak('Sure — here it is again.'); } catch {}
    const again = getState()?.lastCoach || 'Can you say that once more?';
    try { await TTS.speak(again); } catch {}
    startExpecting(10_000);
    awaitingUser = true;
    setStatus('Listening…');
    return; // repeat really is local
  }

  if (intent === 'skip' || intent === 'dontknow') {
    // Encourage, clear any grading state, and MOVE ON now (fall through to /chat)
    clearHintTimer();
    set({ _clarifyText: '' });
    pendingQ = null; set({ pendingQ: null, _expectType: 'word' });
    try {
      await TTS.speak(
        intent === 'skip'
          ? 'No worries — let’s try a different one.'
          : 'That’s okay — let’s try a different one.'
      );
    } catch {}
    awaitingUser = false;               // unlock progression
    // IMPORTANT: do NOT return — fall through to /chat to advance immediately
  } else if (intent === 'hint') {
    // Give a quick hint BUT still fall through to /chat so the coach can adapt
    clearHintTimer();
    set({ _clarifyText: '' });
    const hint = makeHintBoard(pendingQ);
    if (hint) Board.render(hint);
    try { await TTS.speak('Here’s a little hint.'); } catch {}
    pendingQ = null; set({ pendingQ: null, _expectType: 'word' }); // drop local grading so we don’t re-grade
    awaitingUser = false;               // ensure we don’t “wait forever”
    // do NOT return — fall through to /chat
  }
}
// NEW: confirmHeard coming back from board
if (boardEvent?.kind === 'choice' && boardEvent?.id === 'confirmHeard') {
  const saidYes = /yes/i.test(String(boardEvent.choice || ''));
  if (saidYes) {
    const last = (getState()?._clarifyText) || '';
    set({ _clarifyText: '' });
    return handleUserTurn(last, null, opts); // submit buffered text
  } else {
    try { await TTS.speak('No problem — say it one more time!'); } catch {}
    startExpecting(10_000);
    awaitingUser = true;
    setStatus('Listening…');
    return;
  }
}

  // Do not auto-advance with empty input while awaiting a user answer
  if (awaitingUser && !text && !boardEvent) {
    if (DEBUG) console.debug('[ctrl] blocked: awaiting user input');
    return;
  }
// Tell SR a new turn has started (so it can ignore any pre-ask blips)
try {
  window.dispatchEvent(new CustomEvent('ctrl:turn:begin', { detail: { ts: Date.now(), text } }));
  // Small SR hold while we wait for the model reply
  window.dispatchEvent(new CustomEvent('sr:hold', { detail: { ms: 900 } }));
} catch {}
  // If a turn is in flight and this "text" is identical to the one we’re already processing, ignore.
  if (busy && text && sig(text) === sig(inflightUserText)) {
    if (DEBUG) console.debug('[ctrl] ignored duplicate in-flight text');
    return;
  }

// ── ALWAYS-DECIDE: If we have a structured question pending and got user text, classify it
if (text && pendingQ) {
  const J = judgeAnswer(pendingQ, text);

  if (J.verdict === 'correct') {
    if (DEBUG) console.debug('[ctrl] correct → continue', { text, pendingQ });
    pendingQ = null; set({ pendingQ: null, _expectType: 'word' });
    // Fall through to /chat to keep the conversation flowing
  }

  else if (J.verdict === 'incorrect') {
    if (NEVER_BLOCK_ANSWERS) {
      // Optional: nudge, but DO NOT block
      try { await TTS.speak(pendingQ?.hint || defaultHintFor(pendingQ)); } catch {}
      // Clear pending so we don't re-grade on the next blip
      pendingQ = null; set({ pendingQ: null, _expectType: 'word' });
      // Fall through to /chat
    } else {
      console.debug('[ctrl] incorrect → hint + keep window', { text, pendingQ });
      await handleIncorrect(text, pendingQ);
      return; // (legacy blocking path if you ever flip the flag)
    }
  }

  else if (J.verdict === 'ambiguous') {
    if (NEVER_BLOCK_ANSWERS) {
      // Do not launch clarify UI; just let /chat handle it
      pendingQ = null; set({ pendingQ: null, _expectType: 'word', _clarifyText: '' });
      // Fall through to /chat
    } else {
      const now = Date.now();
      const h = sig(text);
      if (h && h === __lastClarifySig && (now - __lastClarifyAt) < 1500) {
        if (DEBUG) console.debug('[ctrl] suppressed duplicate clarify');
        return;
      }
      __lastClarifySig = h; __lastClarifyAt = now;
      if (DEBUG) console.debug('[ctrl] ambiguous → clarify UI', { text, pendingQ });
      set({ _clarifyText: text }); // stash for confirm
      __clarifyActive = true;
      clarifyHeardUI(text);
      startExpecting(12_000);
      awaitingUser = true;
      setStatus('Did I hear you right?');
      return; // (legacy blocking path)
    }
  }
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
      user_text: _asUserText(text),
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
      // Suppress near-duplicate question while we’re already expecting an answer
      if (awaitingUser && coachText) {
        const st3 = getState();
        const lastCoachText = (st3?.lastCoach || '').trim();
        const lastCoachAt = st3?._lastCoachAt || 0;
        if (lastCoachText && coachText.trim() === lastCoachText && (Date.now() - lastCoachAt) < 10000) {
          coachText = ''; // don't repeat
        }
      }
      appendCoachOnce(coachText);

      // (Keep legacy math-hint, but it won't trigger if we already judged earlier.)
      if (text && pendingQ && (pendingQ.kind==='add' || pendingQ.kind==='sub')) {
        let guess = parseNumberLike(text);
        if (Number.isFinite(guess) && guess !== pendingQ.answer) {
          const hint = makeHintBoard(pendingQ);
          if (hint) Board.render(hint);
        }
        if (Number.isFinite(guess)) pendingQ = null;
      }

      set({ lastCoach: coachText, _lastCoachAt: Date.now() });
      try { window.dispatchEvent(new CustomEvent('coach:utterance', { detail: coachText })); } catch {}
    }
    setModelTag(out?.model_used || 'model');

// 👇 INSERT HERE (applies to all ages, but only writes last_assessed_at for kids)
try {
  const stNow = getState() || {};
  const isChild = (stNow.mode === 'child') || ((stNow.age ?? 18) < 13);
  const looksInteractive = /[?？]/.test(coachText) || isInteractive(out?.board);

  // 1) Child-only: mark the baseline assessment as "started" on the first Q/board
  if (isChild && !stNow.last_assessed_at && looksInteractive) {
    set({ last_assessed_at: Date.now() });
  }

  // 2) All ages: record that this session actually started with an interactive turn
  // (harmless for child/teen/adult; can be used to avoid repeated intros after refresh)
  if (!stNow.session_started_at && looksInteractive) {
    set({ session_started_at: Date.now() });
  }
} catch {}
// 👆 END INSERT

    
    // Persist plan JSON if present
    try {
      const plan = extractPlanJSON(coachText);
      if (plan) set({ plan_json: plan, last_assessed_at: Date.now() });
    } catch {}

    // Decide whether to expect an answer
    const expecting = willExpectAnswer(coachText, out?.board);
    const expectMs  = expecting ? (isInteractive(out?.board) ? 20_000 : 10_000) : 0;
    awaitingUser = !!expectMs;

    // Track simple questions and schedule a helpful hint near timeout
  pendingQ = coachText ? parseQuestion(coachText) : null;
 // Tell SR/decoder what shape of answer we expect
 let expectType = 'word';
 if (pendingQ) {
   if (['add','sub','fingers','afterNum'].includes(pendingQ.kind)) expectType = 'number';
   else if (['phonics','afterLetter'].includes(pendingQ.kind))       expectType = 'letter';
 }
 // expose for sr.js (/decode) fast paths
 set({ pendingQ: pendingQ ? { ...pendingQ, expectType } : null, _expectType: expectType });
// ---- hint + fail-safe auto-advance (no-stall) ----
clearHintTimer();

// kill any previous auto-advance from older turns
if (window.__autoAdvanceTimer) {
  clearTimeout(window.__autoAdvanceTimer);
  window.__autoAdvanceTimer = null;
}

if (pendingQ && expectMs) {
  hintTimer = setTimeout(() => {
    const hint = makeHintBoard(pendingQ);
    if (hint) Board.render(hint);
  }, Math.max(1200, expectMs - 1500));
}

// Pre-arm SR so the mic is hot the instant TTS ends
if (expectMs) {
  try { startExpecting(expectMs + 4000); } catch {}

  // ✨ Fail-safe: if no answer arrives by the end of the window, MOVE ON automatically.
  const thisTurn  = token;                                 // snapshot current turn
  const snapshotQ = pendingQ ? JSON.stringify(pendingQ) : '';

  window.__autoAdvanceTimer = setTimeout(async () => {
    // bail if a new turn started or the pending question changed
    if (thisTurn !== turnToken) return;
    const stNow = getState();
    const stillSameQ = snapshotQ === JSON.stringify(stNow?.pendingQ || '');
    if (!stillSameQ) return;

    // unlock progression and clear local grading state
    awaitingUser = false;
    pendingQ = null;
    set({ pendingQ: null, _expectType: 'word', _clarifyText: '' });

    // optional: gentle nudge before advancing
    try { if (getState().voiceEnabled) await TTS.speak("Let's try something different."); } catch {}

    // advance the conversation immediately (empty user_text)
    handleUserTurn('', null, { silent: true });
    // If you prefer to tag it as an explicit skip instead, use:
    // handleUserTurn('skip', null, { silent: true });
  }, expectMs + 1200);
}

    // PRE-RENDER: show any board before TTS so UI matches the prompt
    const allowBoard = (getState().studyEnabled !== false) || !!boardEvent;
    if (out?.board && allowBoard) {
      try { Board.render(out.board); } catch (e) { console.warn('[ctrl] board render failed (pre-render)', e); }
    } else if (!allowBoard) {
      Board.clear();
    }
    // Pre-block SR to avoid the tiny gap before the audio element fires 'play'
    try {
      if (coachText && getState().voiceEnabled) {
        window.dispatchEvent(new CustomEvent('tts:started', { detail: { reason: 'prestart' } }));
        await TTS.speak(coachText); // tts.js will also fire real started/ended
      }
    } catch (e) {
      console.warn('[controller] TTS speak failed', e);
    } finally {
      if (expectMs) startExpecting(expectMs);  // refresh window “from now”
      else          stopExpecting();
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
