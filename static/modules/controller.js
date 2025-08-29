// /static/modules/controller.js  (v84 — idempotent wiring + duplicate in-flight guard)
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
let pendingQ = null;      // { kind:'add'|'sub'|'phonics', a,b, letter, answer }
let hintTimer = 0;

/* single speech:final listener + dedupe identical queued turns */
let __speechAbort;  // AbortController for the listener
// --- number-word support (en-US 0..20) ---


function parseQuestion(txt){
  const s = String(txt||'').toLowerCase();
  let m = s.match(/what\s+is\s+(\d+)\s*(?:\+|plus)\s*(\d+)/);
  if (m) return { kind:'add', a: Number(m[1]), b: Number(m[2]), answer: Number(m[1])+Number(m[2]) };
  m = s.match(/what\s+is\s+(\d+)\s*(?:-|minus)\s*(\d+)/);
  if (m) return { kind:'sub', a: Number(m[1]), b: Number(m[2]), answer: Number(m[1])-Number(m[2]) };
  m = s.match(/what\s+sound\s+does\s+the\s+letter\s+["']?([a-z])["']?\s+make/);
  if (m) return { kind:'phonics', letter: m[1].toUpperCase() };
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




function clearHintTimer(){ if (hintTimer){ clearTimeout(hintTimer); hintTimer=0; } }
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
window.addEventListener('speech:final', clearHintTimer);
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
  function parseNumberLike(s){
    const asDigits = parseInt(String(s).replace(/[^\d-]/g,''), 10);
    if (Number.isFinite(asDigits)) return asDigits;
    const w = String(s||'').toLowerCase().trim();
    return (w in EN_NUM_WORDS) ? EN_NUM_WORDS[w] : NaN;
  }
  function judgeAnswer(meta, rawText){
    const s = normalizeEdgePunct(rawText);
    if (!meta) return { verdict: 'ambiguous', user: s };

    if (meta.kind === 'phonics'){
      // "/m/", "m", "mmm", "ma", short words starting with the letter
      if (/^\/?[a-z]\/?$/i.test(s)) {
        const letter = s.replace(/\//g,'').toLowerCase();
        return { verdict: letter === String(meta.letter||'').toLowerCase() ? 'correct' : 'incorrect', user: s };
      }
      if (new RegExp(`^${String(meta.letter||'').toLowerCase()}[a-z]{0,4}$`).test(s)) {
        return { verdict: 'correct', user: s };
      }
      if (/^(buh|mmm+|shh+|uhh+|bah|mah)$/i.test(s)) {
        // conservative accept for common kid phonics
        const L = String(meta.letter||'').toLowerCase();
        if ((s.startsWith('m') || s==='mmm' || s==='mah') && L==='m') return { verdict:'correct', user:s };
        if (s==='buh' && L==='b') return { verdict:'correct', user:s };
      }
      return { verdict: 'ambiguous', user: s };
    }

    if (meta.kind === 'add' || meta.kind === 'sub'){
      const n = parseNumberLike(s);
      if (!Number.isFinite(n)) return { verdict: 'ambiguous', user: s };
      return { verdict: n === meta.answer ? 'correct' : 'incorrect', user: s, numeric: n };
    }

    // Default: let the model decide, but via clarify path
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
  // ───────────────────────────────────────────────────────────────────────────

/* =========================
   Core turn handler (queues while busy)
   ========================= */
export async function handleUserTurn(text = '', boardEvent = null, opts = {}) {
  
  const st = getState();
  if (!st.uid) { setStatus('Please sign in to use Sunny.'); return; }

// If this is the clarify UI coming back, resolve it first.
// If user gave a meta-intent while a question is pending, handle locally
if (text && pendingQ) {
  const intent = __intent(text);
  if (intent === 'repeat') {
    try { await TTS.speak('Sure — here it is again.'); } catch {}
    const again = getState()?.lastCoach || 'Can you say that once more?';
    try { await TTS.speak(again); } catch {}
    startExpecting(10_000); awaitingUser = true; setStatus('Listening…'); return;
  }
  if (intent === 'skip') {
    pendingQ = null; clearHintTimer();
    try { await TTS.speak('No worries — we can try a different one.'); } catch {}
    // Let the model pick the next step
  }
  if (intent === 'dontknow' || intent === 'hint') {
    const hint = makeHintBoard(pendingQ);
    if (hint) Board.render(hint);
    try { await TTS.speak('Here’s a little hint.'); } catch {}
    startExpecting(10_000); awaitingUser = true; setStatus('Listening…'); return;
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

  // If a turn is in flight and this "text" is identical to the one we’re already processing, ignore.
  if (busy && text && sig(text) === sig(inflightUserText)) {
    if (DEBUG) console.debug('[ctrl] ignored duplicate in-flight text');
    return;
  }

  // ── ALWAYS-DECIDE: If we have a structured question pending and got user text, classify it
  if (text && pendingQ) {
    const J = judgeAnswer(pendingQ, text);
    if (J.verdict === 'ambiguous') {
      if (DEBUG) console.debug('[ctrl] ambiguous → clarify UI', { text, pendingQ });
      set({ _clarifyText: text }); // stash for confirm
      clarifyHeardUI(text);
      startExpecting(12_000);
      awaitingUser = true;
      setStatus('Did I hear you right?');
      return;
    }
    if (J.verdict === 'incorrect') {
      if (DEBUG) console.debug('[ctrl] incorrect → hint + keep window', { text, pendingQ });
      const hint = makeHintBoard(pendingQ);
      if (hint) Board.render(hint);
      startExpecting(10_000);
      awaitingUser = true;
      setStatus('Let’s try again…');
      return;
    }
    // correct: clear pending and let the model drive the next step
    if (DEBUG) console.debug('[ctrl] correct → continue', { text, pendingQ });
    pendingQ = null;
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

    // Kid cadence: only prompt check-in when due; otherwise resume
    if (opts?.silent && text && text.includes('Greet me by my first name')) {
      try {
        const st2 = getState();
        const age2 = st2?.age ?? 18;
        if (age2 < 13) {
          const now = Date.now();
          const last = st2?.last_assessed_at || 0;
          const count = Number(st2?.plan_json?.assess_count || 0);
          const ladder = [15,30,45,60];          // days
          const target = ladder[Math.min(count, ladder.length-1)];
          const daysSince = last ? Math.floor((now-last)/86400000) : Infinity;
          if (daysSince >= target) {
            text = text.replace(
              'Resume exactly where we left off with the next small step.',
              'Before we continue, it’s been a while — want a 2–3 minute check-in to update your plan? Say "yes" to start, or "skip" to continue.'
            );
          }
        }
      } catch {}
    }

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
        let guess = __parseNumberLike(text);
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
    clearHintTimer();
    if (pendingQ && expectMs) {
      hintTimer = setTimeout(() => {
        const hint = makeHintBoard(pendingQ);
        if (hint) Board.render(hint);
      }, Math.max(1500, expectMs - 1000));
    }

    // Pre-arm the window so SR is ready the instant TTS ends
    if (expectMs) {
      try { startExpecting(expectMs + 4000); } catch {}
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
