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
// Single selector used everywhere to avoid drift
//const __BOARD_ROOT_SELECTOR = '#boardContent, #studyBoard #boardContent, #studyBoard, #board, #study-board, [data-role="board"]';

/**
 * Robust board renderer:
 * - Ensures container exists & is visible
 * - Prefers UI.Board.render → Board.render → window.__renderBoard
 * - Falls back to event bus (board:set)
 * - As last resort, does a tiny DOM render so something is always visible
 */
function safeRenderBoard(board) {
  try {
    if (!board || !Array.isArray(board.blocks) || board.blocks.length === 0) {
      console.debug('[board] safeRenderBoard: empty board payload');
      return false;
    }

    // 0) Make sure the official container is visible (no layout changes)
    try {
      const cont = document.querySelector('#studyBoard');
      if (cont) {
        cont.style.display = '';
        cont.style.visibility = 'visible';
        cont.style.pointerEvents = 'auto';
        cont.style.opacity = cont.style.opacity || '1';
        cont.style.zIndex = cont.style.zIndex || '1';
      }
    } catch {}

    // 1) Prefer UI’s renderer path (this preserves your reconciler & events)
    try {
      if (window.UI && UI.Board && typeof UI.Board.render === 'function') {
        UI.Board.render(board);
        console.debug('[board] render path → UI.Board.render');
        return true;
      }
    } catch (e) {
      console.warn('[board] UI.Board.render failed', e);
    }

    // 2) Try the Board module directly
    try {
      if (window.Board && typeof window.Board.render === 'function') {
        window.Board.render(board);
        console.debug('[board] render path → Board.render');
        return true;
      }
    } catch (e) {
      console.warn('[board] Board.render failed', e);
    }

    // 3) Try the universal shim
    try {
      if (typeof window.__renderBoard === 'function') {
        window.__renderBoard(board);
        console.debug('[board] render path → __renderBoard');
        return true;
      }
    } catch (e) {
      console.warn('[board] __renderBoard failed', e);
    }

    // 4) Event bus: let any listeners (ui.js) take over
    try {
      window.dispatchEvent(new CustomEvent('board:set', { detail: { board } }));
      window.dispatchEvent(new CustomEvent('set_board',  { detail: { board } }));
      console.debug('[board] render path → event bus (board:set)');
      return true;
    } catch (e) {
      console.warn('[board] event bus dispatch failed', e);
    }

    // 5) LAST RESORT: minimal DOM render so users see *something*
    try {
      const host =
        document.querySelector(__BOARD_ROOT_SELECTOR) ||
        (function () {
          const r = document.createElement('div');
          r.id = 'study-board';
          const h =
            document.querySelector('#boardContent') ||
            document.querySelector('#studyBoard') ||
            document.querySelector('#board-host, #studyboard-host') ||
            document.body;
          h.appendChild(r);
          return r;
        })();

      host.innerHTML = '';
      if (board.title) {
        const t = document.createElement('div');
        t.textContent = board.title;
        t.style.fontWeight = '700';
        t.style.margin = '6px 0 8px 0';
        host.appendChild(t);
      }
      for (const b of board.blocks) {
        if (!b) continue;
        if (b.type === 'text') {
          const d = document.createElement('div');
          d.textContent = (b.md || b.text || '').replace(/^#\s+/, '');
          d.style.margin = '6px 0';
          host.appendChild(d);
        } else if (b.type === 'input') {
          const wrap = document.createElement('div');
          wrap.style.margin = '6px 0';
          const inp = document.createElement('input');
          inp.type = 'text';
          inp.placeholder = b.prompt || 'Type here';
          inp.style.width = '100%';
          const go = document.createElement('button');
          go.textContent = 'OK';
          go.style.marginTop = '4px';
          go.onclick = () => {
            const v = (inp.value || '').trim();
            if (!v) return;
            try { (typeof handleUserTurn === 'function') && handleUserTurn(v); } catch {}
          };
          wrap.appendChild(inp); wrap.appendChild(go); host.appendChild(wrap);
        } else if (b.type === 'quiz') {
          const q = document.createElement('div');
          const p = document.createElement('div');
          p.textContent = b.question || 'Question';
          p.style.marginBottom = '4px';
          q.appendChild(p);
          (b.options || []).forEach(opt => {
            const btn = document.createElement('button');
            btn.textContent = String(opt);
            btn.style.marginRight = '6px';
            btn.onclick = () => { try { handleUserTurn && handleUserTurn(String(opt)); } catch {} };
            q.appendChild(btn);
          });
          host.appendChild(q);
        } else if (b.type === 'drawpad') {
          // very light drawpad; your full drawpad still works when UI/Board paths succeed
          const c = document.createElement('canvas');
          c.width = host.clientWidth || 640;
          c.height = Math.max(220, Math.floor(c.width * 0.5));
          c.style.background = 'rgba(0,0,0,0.15)';
          c.style.borderRadius = '12px';
          c.style.touchAction = 'none';
          c.style.display = 'block';
          c.style.margin = '8px 0';
          const ctx = c.getContext('2d');
          ctx.lineWidth = 4; ctx.lineCap = 'round';
          let drawing = false, lx=0, ly=0;
          const pos = e => ('touches' in e ? e.touches[0] : e);
          const start = e => { drawing = true; const p = pos(e); const r = c.getBoundingClientRect(); lx=p.clientX-r.left; ly=p.clientY-r.top; e.preventDefault(); };
          const move  = e => { if (!drawing) return; const p = pos(e); const r = c.getBoundingClientRect(); const x=p.clientX-r.left, y=p.clientY-r.top; ctx.beginPath(); ctx.moveTo(lx,ly); ctx.lineTo(x,y); ctx.stroke(); lx=x; ly=y; e.preventDefault(); };
          const end   = e => { drawing = false; e.preventDefault(); };
          c.addEventListener('pointerdown', start, {passive:false});
          c.addEventListener('pointermove',  move,  {passive:false});
          c.addEventListener('pointerup',    end,   {passive:false});
          c.addEventListener('pointerleave', end,   {passive:false});
          host.appendChild(c);

          const send = document.createElement('button');
          send.textContent = '📤 Send drawing';
          send.style.marginTop = '6px';
          send.onclick = () => {
            try {
              const dataURL = c.toDataURL('image/png');
              window.dispatchEvent(new CustomEvent('board:event', {
                detail: { id: (b.id || 'sketch') + ':png', kind: 'image', dataURL }
              }));
            } catch {}
          };
          host.appendChild(send);
        }
      }
      console.debug('[board] render path → DOM minimal fallback');
      return true;
    } catch (e) {
      console.warn('[board] minimal DOM fallback failed', e);
      return false;
    }
  } catch (e) {
    console.warn('[board] safeRenderBoard: fatal', e);
    return false;
  }
}

(function initPendingTypedFlush(){
  if (window.__pendingFlushInstalled) return;
  window.__pendingFlushInstalled = true;

  function flushPending() {
    const t = (window.__pendingUserText || '').trim();
    if (!t) return;
    const dc = window.__rtcDC;
    if (!dc || typeof dc.send !== 'function' || (dc.readyState && dc.readyState !== 'open')) return;

    try {
      dc.send(JSON.stringify({
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: t }]
        }
      }));
      if (window.DEBUG) console.debug('[ctrl] flushed pending typed text');
      window.__pendingUserText = '';
    } catch (e) {
      console.warn('[ctrl] failed to flush pending typed text', e);
    }
  }

  // Flush when DC opens, and also once after rtc:connected
  window.addEventListener('rtc:datachannel_open', flushPending);
  window.addEventListener('rtc:connected', () => setTimeout(flushPending, 50));
})();

(function initRespQueueShim(){
  if (window.__respQueueShimInstalled) return;
  window.__respQueueShimInstalled = true;

  window.__respBusy = false;
  window.__respQ = [];

function pump() {
  if (window.__respBusy) return;

  const dc = window.__rtcDC;
  // Wait until DC is actually open before consuming the queue
  if (!dc || typeof dc.send !== 'function' || (dc.readyState && dc.readyState !== 'open')) {
    setTimeout(pump, 80);
    return;
  }

  const next = window.__respQ && window.__respQ[0];
  if (!next) return;

  window.__respBusy = true;
  try {
    dc.send(JSON.stringify({ type: 'response.create', response: next }));
    // only consume AFTER a successful send
    window.__respQ.shift();
    if (window.DEBUG) console.debug('[respQ] sent', next);
  } catch (e) {
    console.warn('[respQ] send failed', e);
    window.__respBusy = false;
    // keep the item in the queue and retry shortly
    setTimeout(pump, 120);
  }
}

  // Public enqueue helper
  window.sendResponseCreateSafe = function(responseObj){
    if (!responseObj) return;
    window.__respQ.push(responseObj);
    if (window.DEBUG) console.debug('[respQ] enq', responseObj);
    pump();
  };

  // Release queue lock on multiple end signals
  function release(tag){
    window.__respBusy = false;
    if (window.DEBUG) console.debug('[respQ] release', tag);
    setTimeout(pump, 40);
  }
  window.addEventListener('rtc:assistant-final',               () => release('assistant-final'));
  window.addEventListener('rtc:response.done',                  () => release('response.done'));
  window.addEventListener('rtc:output_audio_buffer.stopped',    () => release('audio.stopped'));
  window.addEventListener('rtc:response.audio_transcript.done', () => release('transcript.done'));
  window.addEventListener('rtc:error',                          () => release('error'));

  // Hijack ANY stray dc.send(response.create) from anywhere
  function installDCShim(){
    const dc = window.__rtcDC;
    if (!dc || dc.__respShimmed || typeof dc.send !== 'function') return;
    const orig = dc.send.bind(dc);
    dc.__respShimmed = true;
    dc.send = function(msg){
      try {
        const obj = typeof msg === 'string' ? JSON.parse(msg) : msg;
        if (obj && obj.type === 'response.create') {
          if (window.DEBUG) console.debug('[respQ] hijack response.create', obj.response);
          window.sendResponseCreateSafe(obj.response || {});
          return;
        }
      } catch {}
      return orig(msg);
    };
    if (window.DEBUG) console.debug('[respQ] DC shim installed');
  }
  installDCShim();
  const dcTimer = setInterval(installDCShim, 3000);
  window.addEventListener('rtc:datachannel_open', installDCShim);
})();

function extractSentenceToRead(text = "") {
  const t = (text || "").trim();

  // Prefer quoted content: “...”, "..."
  const q = t.match(/[“"']([^“"']{3,200})[”"']/);
  if (q && q[1]) return q[1].trim();

  // Fallback: after "repeat after me:" or "read this sentence:"
  const m = t.match(/(?:repeat\s+after\s+me|read\s+(?:this|the)\s+sentence)\s*:\s*([^.!?]{3,200})/i);
  if (m && m[1]) return m[1].trim();

  // Last resort: take the tail after a colon
  const colon = t.split(":");
  if (colon.length > 1) {
    const tail = colon.slice(1).join(":").trim();
    if (tail.length >= 3) return tail;
  }
  return "";
}
/* --- Dynamic extractors --- */
function extractQuotedWord(t=""){ const m=(t||"").match(/["“”']([a-z]+)["“”']/i); return m?m[1]:null; }
function extractLetter(t=""){ const m=(t||"").match(/\bletter\s+([a-z])\b/i); return m?m[1].toUpperCase():null; }
function parseSeqFromText(t=""){
  const nums=(t||"").match(/\b-?\d+\b/g); if(!nums||nums.length<3) return null;
  const a=nums.map(n=>parseInt(n,10)); const d=a.slice(1).map((v,i)=>v-a[i]);
  if(!d.every(x=>x===d[0])) return null; return { arr:a, step:d[0], next:a[a.length-1]+d[0] };
}
function parseTimeFromText(t=""){ // 3:30, 3 o'clock, half past 3, quarter past/to
  t=(t||"").toLowerCase();
  let m=t.match(/\b(\d{1,2}):(\d{2})\b/); if(m) return `${+m[1]}:${m[2]}`;
  m=t.match(/\b(\d{1,2})\s*o'?clock\b/); if(m) return `${+m[1]}:00`;
  m=t.match(/\bhalf\s+past\s+(\d{1,2})\b/); if(m) return `${+m[1]}:30`;
  m=t.match(/\bquarter\s+past\s+(\d{1,2})\b/); if(m) return `${+m[1]}:15`;
  m=t.match(/\bquarter\s+to\s+(\d{1,2})\b/); if(m){ let h=(+m[1]-1)||12; return `${h}:45`; }
  return null;
}
function pickOptions(correct, pool=[]){ // simple 3-choice builder
  const opts=new Set([String(correct)]);
  for(const x of pool){ if(opts.size>=3) break; if(String(x)!==String(correct)) opts.add(String(x)); }
  while(opts.size<3) opts.add(String(Math.floor(Math.random()*12)+1));
  return Array.from(opts).sort(()=>Math.random()-0.5);
}


function expectTypeForTopic(topic){
  if (topic === 'writing_sentence') return 'free';
  if (topic === 'reading_sentence') return 'free';
  if (topic === 'math_add' || topic === 'logic_seq') return 'number';
  if (topic === 'time_read') return 'choice';
  return 'choice';
}

function inferTopicFromAssistant(line = "") {
  const t = (line || "").toLowerCase();

  // Reading prompts
  if (/\b(read|repeat)\b.*\b(sentence|after me)\b/i.test(t) || /\bcan you read\b/i.test(t)) return 'reading_sentence';

  // Math – addition (symbol or worded)
  if (/\b(\d+)\s*\+\s*(\d+)\b/.test(t)) return 'math_add';
  if ((/\bhow many\b|\btotal\b|\baltogether\b|\bin all\b|\bsum\b/i.test(t)) && /\d/.test(t)) return 'math_add';
  if ((/\bmore\b/.test(t) || /\bcount\b/.test(t)) && /\d/.test(t)) return 'math_add';
  if (/\bapple(s)?\b/.test(t) && /\d/.test(t)) return 'math_add';

  // Logic – sequences
  if (/\bwhat comes (after|next)|sequence|pattern\b/.test(t)) return 'logic_seq';

  // Phonics
  if (/\brhyme(s)?\b/.test(t)) return 'phonics_rhyme';
  if (/\bletter\b.*\b(sound|makes)\b/.test(t)) return 'phonics_sound';

  // Science / Social
  if (/\bplants\s+need\b|\bscience\b/.test(t)) return 'science_basics';
  if (/\bgood\s+friend|friendship|sharing|kind\b/.test(t)) return 'social_skills';

  // Writing
  if (/\b(write|writing)\b.*\bsentence\b/.test(t)) return 'writing_sentence';
  if (/\bspell\b|\bspelling\b/.test(t)) return 'writing_sentence';

  // Time / Shapes (if you added 24B)
  if (/\b(clock|what time|o\'?clock|minutes|hour hand|minute hand)\b/.test(t)) return 'time_read';
  if (/\bshape(s)?\b|\btriangle|square|circle|rectangle|sides\b/.test(t)) return 'shapes';

  return 'general';
}


/* ---------- Render board if assistant speaks JSON ---------- */
/* ---------- Dynamic count visuals: parse nouns + pick emojis ---------- */
function chooseEmojiForNoun(noun = "") {
  const n = (noun || "").toLowerCase().replace(/[^a-z]/g, "").replace(/s$/, "");
  const map = {
    apple: "🍎", banana: "🍌", strawberry: "🍓", grape: "🍇", cherry: "🍒",
    orange: "🍊", lemon: "🍋", watermelon: "🍉", blueberry: "🫐", pear: "🍐",
    cookie: "🍪", donut: "🍩", pizza: "🍕", burger: "🍔", taco: "🌮",
    fish: "🐟", bird: "🐦", cat: "🐱", dog: "🐶", rabbit: "🐰",
    car: "🚗", bus: "🚌", truck: "🚚", rocket: "🚀", star: "⭐",
    book: "📚", ball: "⚽", flower: "🌸", tree: "🌳", heart: "❤️", sun: "☀️"
  };
  if (map[n]) return map[n];
  // fallback by rough category hints
  if (/fruit|berry|apple|banana/.test(n)) return "🍎";
  if (/animal|cat|dog|fish|bird|rabbit/.test(n)) return "🐾";
  if (/car|bus|truck|bike|vehicle/.test(n)) return "🚗";
  // generic fallback shapes (two different ones so rows differ when needed)
  return "🔵";
}

function parseNumbersAndNouns(text = "") {
  const t = (text || "").toLowerCase();
  // capture pairs like "2 apples", "3 more strawberries", "5 blue cars"
  const pairs = [];
  const re = /(\d+)\s+(?:\w+\s+){0,2}?([a-z]+?)(?:\b|s\b)/g; // up to 2 adjectives before the noun
  let m;
  while ((m = re.exec(t)) && pairs.length < 3) {
    const num = parseInt(m[1], 10);
    const noun = (m[2] || "").replace(/[^a-z]/g, "");
    if (num > 0 && noun) pairs.push({ num, noun });
  }
  // also catch "and 3 more apples" (without repeating the noun immediately after the number)
  if (pairs.length === 1) {
    const m2 = t.match(/\b(?:and|plus)\s+(\d+)\s+(?:more\s+)?([a-z]+)\b/);
    if (m2) pairs.push({ num: parseInt(m2[1],10), noun: m2[2] });
  }
  const a = pairs[0]?.num || null;
  const b = pairs[1]?.num || null;
  const n1 = pairs[0]?.noun || null;
  const n2 = pairs[1]?.noun || n1 || null; // if second noun omitted, reuse the first
  return { a, b, n1, n2 };
}

function makeCountBoard({ a=0, b=0, n1=null, n2=null } = {}) {
  // cap to avoid overflow
  const A = Math.max(0, Math.min(+a || 0, 10));
  const B = Math.max(0, Math.min(+b || 0, 10));
  const e1 = chooseEmojiForNoun(n1 || "");
  // ensure row2 isn’t visually identical if nouns are same and emoji equal
  let e2 = chooseEmojiForNoun(n2 || n1 || "");
  if (e2 === e1) e2 = "🟡"; // distinguish visually

  const rowA = A ? e1.repeat(A) : "";
  const rowB = B ? e2.repeat(B) : "";

  return {
    title: "Count Them All",
    blocks: [
      rowA ? { type: "text", md: rowA } : null,
      rowB ? { type: "text", md: rowB } : null,
      { type: "steps", items: ["Count each row.", "Add them together.", "Type the total number."] },
      { type: "input", id: "sum1", prompt: "How many in all?" }
    ].filter(Boolean)
  };
}
/* ---------- Auto-Teach: render board when assistant asks to type/spell/write ---------- */
// Single source of truth for the board root selector (matches your HTML)
const __BOARD_ROOT_SELECTOR = '#boardContent, #studyBoard #boardContent, #studyBoard, #board, #study-board, [data-role="board"]';

/**
 * maybeTeachFromAssistantLine
 * Returns true iff we rendered a board based on the assistant line.
 * This is a strict replacement (no new behavior elsewhere).
 */
function maybeTeachFromAssistantLine(text) {
  if (!text) return false;
  const line  = String(text || '').trim();
  const lower = line.toLowerCase();

  // Ensure the real container is visible (no layout changes)
  try {
    const cont = document.querySelector('#studyBoard');
    if (cont) {
      cont.style.display = '';
      cont.style.visibility = 'visible';
      cont.style.pointerEvents = 'auto';
      cont.style.opacity = cont.style.opacity || '1';
      cont.style.zIndex = cont.style.zIndex || '1';
    }
  } catch {}

  // Locate a valid host root (prefer #boardContent inside #studyBoard)
  const root = document.querySelector(__BOARD_ROOT_SELECTOR);
  if (!root) {
    console.debug('[board] maybeTeachFromAssistantLine: no root found for selector', __BOARD_ROOT_SELECTOR);
    // Do not claim success so a higher-level fallback can try
    return false;
  }

  // 1) Writing / tracing / spelling / drawing → show Drawpad + optional input
  const wantsWrite =
    /\b(write|trace|spell|draw)\b/.test(lower) ||
    /\bwrite the word\b/.test(lower) ||
    /\bcan you write\b/.test(lower);

  if (wantsWrite) {
    const board = {
      title: "Try it here",
      blocks: [
        { type: "text", md: "### Write or trace it below", force: true },
        { type: "input", prompt: "Type your answer (optional)" },
        { type: "drawpad", id: "sketch", label: "Draw here" }
      ]
    };
    try {
      if (typeof window.__renderBoard === 'function') {
        window.__renderBoard(board);
      } else if (window.Board && typeof window.Board.render === 'function') {
        window.Board.render(board);
      } else {
        window.dispatchEvent(new CustomEvent('board:set', { detail: { board } }));
      }
      try { set && set({ _boardActive: true }); } catch {}
      console.debug('[board] render: write/trace/spell/draw fallback');
      return true;
    } catch (err) {
      console.warn('[board] render(write) failed', err);
      // let caller fallback try
      return false;
    }
  }

  // 2) Math cues → simple scratch pad (server may still return a richer number line via /chat)
  const wantsMath =
    /\b(number line|count|skip count|add|plus|minus|subtract|times|multiply|divide)\b/.test(lower);

  if (wantsMath) {
    const board = {
      title: "Math Work Area",
      blocks: [
        { type: "text", md: "### Use the space to count or show your work", force: true },
        { type: "drawpad", id: "scratch", label: "Scratch pad" }
      ]
    };
    try {
      if (typeof window.__renderBoard === 'function') {
        window.__renderBoard(board);
      } else if (window.Board && typeof window.Board.render === 'function') {
        window.Board.render(board);
      } else {
        window.dispatchEvent(new CustomEvent('board:set', { detail: { board } }));
      }
      try { set && set({ _boardActive: true }); } catch {}
      console.debug('[board] render: math scratch fallback');
      return true;
    } catch (err) {
      console.warn('[board] render(math) failed', err);
      return false;
    }
  }

  // 3) No clear board cue → do nothing; caller may try other paths
  return false;
}

/* ---------- UNIVERSAL STUDY BOARD SHIM (render + clear + log) ---------- */
(function(){
  function __clearBoard() {
    try {
      const root = document.querySelector('#boardContent, #studyBoard #boardContent, #studyBoard, #board, #study-board, [data-role="board"]');
      if (root) root.innerHTML = '';
    } catch {}
    try { window.dispatchEvent(new CustomEvent('board:clear')); } catch {}
  }

  function __renderBoard(board) {
    if (!board || !board.blocks) return false;
    let ok = false;

    // Prefer app module if it works
    try {
      if (window.Board && typeof window.Board.render === 'function') {
        window.Board.render(board);
        ok = true;
      }
    } catch {}

    // Event buses
    try { window.dispatchEvent(new CustomEvent('board:set', { detail: { board } })); ok = true; } catch {}
    try { window.dispatchEvent(new CustomEvent('set_board', { detail: { board } })); ok = true; } catch {}

    // DOM fallback
    if (!ok) {
      try {
const root = document.querySelector('#boardContent, #studyBoard #boardContent, #studyBoard, #board, #study-board, [data-role="board"]') ||
  (() => {
    const r = document.createElement('div');
    r.id = 'study-board';
    r.style.padding = '12px';
    r.style.borderRadius = '10px';
    r.style.background = 'rgba(255,255,255,0.06)';
    r.style.marginTop = '8px';
    r.style.lineHeight = '1.35';
    const host =
      document.querySelector('#boardContent') ||
      document.querySelector('#studyBoard') ||
      document.querySelector('#board-host, #studyboard-host') ||
      document.body;
    host.appendChild(r);
    return r;
  })();

// make sure the official container is visible (no layout changes)
try {
  const cont = document.querySelector('#studyBoard');
  if (cont) {
    cont.style.display = '';
    cont.style.visibility = 'visible';
    cont.style.pointerEvents = 'auto';
    cont.style.opacity = cont.style.opacity || '1';
    cont.style.zIndex = cont.style.zIndex || '1';
  }
} catch {}
        root.innerHTML = '';

        if (board.title) {
          const h = document.createElement('div');
          h.textContent = board.title;
          h.style.fontWeight = '700';
          h.style.marginBottom = '8px';
          root.appendChild(h);
        }

        for (const b of board.blocks) {
          if (!b) continue;
          if (b.type === 'text') {
            const d = document.createElement('div');
            const md = (b.md || '').trim();
            if (md.startsWith('# ')) {
              d.textContent = md.replace(/^#\s+/, '');
              d.style.fontSize = '2rem';
              d.style.fontWeight = '800';
              d.style.letterSpacing = '0.04em';
            } else {
              d.textContent = md;
            }
            d.style.margin = '6px 0';
            root.appendChild(d);
          } else if (b.type === 'steps' && Array.isArray(b.items)) {
            const ol = document.createElement('ol');
            ol.style.margin = '6px 0';
            for (const it of b.items) {
              const li = document.createElement('li');
              li.textContent = it;
              ol.appendChild(li);
            }
            root.appendChild(ol);
          } else if (b.type === 'quiz') {
            const q = document.createElement('div');
            q.style.margin = '6px 0';
            const p = document.createElement('div');
            p.textContent = b.question || 'Question';
            p.style.marginBottom = '4px';
            q.appendChild(p);
            (b.options || []).forEach(opt => {
              const btn = document.createElement('button');
              btn.textContent = String(opt);
              btn.style.marginRight = '6px';
              btn.onclick = () => {
                try { (typeof Ctrl?.handleUserTurn === 'function') && Ctrl.handleUserTurn(String(opt)); } catch {}
              };
              q.appendChild(btn);
            });
            if (b.tip) {
              const t = document.createElement('div');
              t.textContent = b.tip;
              t.style.opacity = '0.7';
              t.style.fontSize = '0.85rem';
              t.style.marginTop = '4px';
              q.appendChild(t);
            }
            root.appendChild(q);
          } else if (b.type === 'input') {
            const wrap = document.createElement('div');
            wrap.style.margin = '6px 0';
            const label = document.createElement('div');
            label.textContent = b.prompt || 'Type your answer';
            label.style.marginBottom = '4px';
            const inp = document.createElement('input');
            inp.type = 'text';
            inp.style.width = '100%';
            inp.placeholder = b.prompt || '';
            const go = document.createElement('button');
            go.textContent = 'OK';
            go.style.marginTop = '4px';
            go.onclick = () => {
              const v = (inp.value || '').trim();
              if (!v) return;
              try { (typeof Ctrl?.handleUserTurn === 'function') && Ctrl.handleUserTurn(v); } catch {}
            };
            wrap.appendChild(label);
            wrap.appendChild(inp);
            wrap.appendChild(go);
            root.appendChild(wrap);
          }
        }
        ok = true;
      } catch (e) { console.warn('[board] DOM fallback failed', e); }
    }
    return ok;
  }

  // expose
  window.__renderBoard = window.__renderBoard || __renderBoard;
  window.__clearBoard  = window.__clearBoard  || __clearBoard;
})();

function extractSpellWord(t="") {
  const s = (t || "").toLowerCase();
  let m = s.match(/spell\s+(?:the\s+word\s+)?["“]?([a-z]{2,})["”]?/i);
  if (m && m[1]) return m[1];
  m = s.match(/write\s+(?:the\s+word\s+)?["“]?([a-z]{2,})["”]?/i);
  return (m && m[1]) || null;
}

function tryRenderBoardFromText(text = "") {
  if (!text || !/\"board\"/i.test(text)) return { text };
  // try code-fence first
  const fence = text.match(/```json([\s\S]*?)```/i);
  let raw = fence ? fence[1] : null;

  // fallback: greedy brace match around "board"
  if (!raw) {
    const m = text.match(/\{[\s\S]*"board"[\s\S]*\}/i);
    if (m) raw = m[0];
  }
  if (!raw) return { text };

  // parse
  let obj = null;
  try { obj = JSON.parse(raw); } catch { return { text }; }
  if (!obj || !obj.board) return { text };

  // render the board
  try { Board && Board.render && Board.render(obj.board); } catch {}
  try { set && set({ _boardActive: true, _expectType: expectTypeForTopic?.(getState?._lastTopic || 'general') || 'choice', awaitingUser: true }); } catch {}

  // remove json (and any lead-in phrase)
  let cleaned = text.replace(raw, "").replace(/I'll put that on the board for you\.?/i, "").trim();
  // collapse stray code-fence if present
  cleaned = cleaned.replace(/```json\s*```/i, "").trim();
  return { text: cleaned, board: obj.board };
}

function autoTeachBoard(trigger = "idk") {
  // rate-limit board spam
  const lastAt = window.__lastTeachAt || 0;
  if (Date.now() - lastAt < 8000) return;

  const st = (typeof getState === 'function') ? (getState() || {}) : {};
  const topic = st._lastTopic || 'general';
  const board = boardForTopic(topic);
  if (!board) return;

  try { safeRenderBoard(board); } catch {}
  const expType = expectTypeForTopic(topic);
  try { set && set({ _expectType: expType, awaitingUser: true, _boardActive: true }); } catch {}
  // Ask the model to teach briefly while the board shows
  sendResponseCreateSafe({ instructions: 'Teach briefly using the Study Board just displayed. Give one scaffolded example, then ask the board question.',
                         modalities: ['audio','text'] });

  window.__lastTeachAt = Date.now();
}

/* ---------- Auto-Teach: expected answers from last coach line (simple heuristics) ---------- */
function expectedFromLastLine(line = "", topic = "general") {
  const q = (line || "").toLowerCase();

  // math_add: detect "X + Y" in the coach's last question
  if (topic === 'math_add') {
    const m = q.match(/(\d+)\s*\+\s*(\d+)/);
    if (m) return { kind: 'number', expected: (parseInt(m[1],10) + parseInt(m[2],10)) };
  }

  // logic_seq: detect a simple increasing-by-constant numeric list: "2, 4, 6, 8"
  if (topic === 'logic_seq') {
    const nums = q.match(/\b\d+\b/g);
    if (nums && nums.length >= 3) {
      const arr = nums.map(n => parseInt(n,10));
      const diffs = arr.slice(1).map((v,i)=>v-arr[i]);
      const step = diffs.every(d=>d===diffs[0]) ? diffs[0] : null;
      if (step !== null) return { kind: 'number', expected: arr[arr.length-1] + step };
    }
  }

  return null;
}

function boardForTopic(topic = 'general') {
  const stx  = (typeof getState === 'function') ? (getState() || {}) : {};
  const last = stx._lastCoachLine || '';
  const t    = (last || '').toLowerCase();

  switch (topic) {

    /* ── Reading: sentence (quoted or after "read this sentence:") ───────────────────────── */
    case 'reading_sentence': {
      const sentence = extractSentenceToRead(stx._lastCoachLine || "") || "The dog played in the yard.";
      return {
        title: "Read It Together",
        blocks: [
          { type: "text", md: `# ${sentence}` },                 // big text
          { type: "steps", items: ["Point to each word.", "Read slowly, one word at a time.", "Clap on the period."] }
          // (No input needed for reading; voice handles repetition.)
      ]
      };
    }
    /* ── Logic: sequences ─────────────────────────────────────────────── */
    case 'logic_seq': {
      const dyn = parseSeqFromText(last);
      if (dyn) {
        const shown = dyn.arr.slice(-3).join(', ');
        const opts  = pickOptions(dyn.next, [dyn.next + dyn.step, dyn.next - dyn.step]);
        return {
          title: "Find the Pattern",
          blocks: [
            { type: "text", md: `**Rule:** +${dyn.step} each time` },
            { type: "quiz", id: "seq-1", question: `What comes next? ${shown}, __`, options: opts, tip: `Add ${dyn.step}` }
          ]
        };
      }
      return {
        title: "Find the Pattern",
        blocks: [
          { type: "text", md: "**Tip:** Look for a rule (repeat or +same number)." },
          { type: "quiz", id: "seq-1", question: "What comes next? 2, 4, 6, 8, __", options: ["9","10","12"], tip: "+2 each time" }
        ]
      };
    }

    /* ── Math: addition (dynamic nouns/emoji) ─────────────────────────── */
    case 'math_add': {
      let dynamic = null;
      try {
        const parsed = parseNumbersAndNouns(last);
        if (parsed.a && parsed.b) dynamic = makeCountBoard(parsed);
      } catch {}
      if (dynamic) return dynamic;
      return {
        title: "Add by Counting",
        blocks: [
          { type: "text", md: "🔵🔵  +  🟡🟡🟡  =  ?" },
          { type: "steps", items: ["Count all items.", "Type the total."] },
          { type: "input", id: "add-visual", prompt: "How many in all?" }
        ]
      };
    }

    /* ── Writing: sentence (personalized word) ────────────────────────── */
case 'writing_sentence': {
  const stx = (typeof getState === 'function') ? (getState() || {}) : {};
  const ref = stx._lastCoachLine || "";
  const w = extractSpellWord(ref);
  if (w) {
    const W = w.toUpperCase();
    return {
      title: 'Spell This Word',
      blocks: [
        { type: 'text', md: `# ${W}` }, // BIG word
        { type: 'steps', items: ['Say each letter out loud.', 'Write it slowly.', `Check: does it match "${w}"?`] },
        { type: 'input', id: 'spell-1', prompt: `Type "${w}" here` }
      ]
    };
  }
  // fallback if no target word found
  return {
    title: 'Sentence Builder',
    blocks: [
      { type: 'steps', items: ['Start with a capital.', 'Use who + action.', 'End with a period.'] },
      { type: 'text', md: '**Example:** The dog runs fast.' },
      { type: 'input', id: 'w1', prompt: 'Type a simple sentence using **dog**.' }
    ]
  };
}
    /* ── Time reading (parse time expressions) ────────────────────────── */
    case 'time_read': {
      const tt = parseTimeFromText(last) || "3:30";
      const [hhS, mmS] = tt.split(":");
      const hh = parseInt(hhS, 10), mm = parseInt(mmS, 10);
      const distract = [`${hh}:00`, `${((hh % 12) + 1)}:${String(mm).padStart(2,'0')}`];
      const opts = pickOptions(tt, distract);
      return {
        title: "Read the Clock",
        blocks: [
          { type: "steps", items: ["Read the **hour hand** (short).", "Read the **minute hand** (long).", "Say hour then minutes."] },
          { type: "quiz", id: "time-1", question: "What time is this?", options: opts, tip: "Hour then minutes" }
        ]
      };
    }

    /* ── Shapes (sides/shape pulled from line) ────────────────────────── */
    case 'shapes': {
      const bySides = t.match(/\b(\d)\s+sides?\b/);
      const target  = bySides ? `${bySides[1]} sides`
                   : (t.match(/\btriangle|square|circle|rectangle\b/) || ["shape"])[0];
      return {
        title: "Know Your Shapes",
        blocks: [
          { type: "steps", items: ["Count sides and corners.", "Match the name to the shape.", "Look for equal sides."] },
          { type: "quiz", id: "shape-1", question: `Which matches **${target}**?`, options: ["Triangle","Square","Circle"], tip: "Count sides" }
        ]
      };
    }

    /* ── Phonics: rhyme (word pulled from line) ───────────────────────── */
    case 'phonics_rhyme': {
      const w = extractQuotedWord(last) || (t.match(/\brhymes?\s+with\s+([a-z]+)\b/i)?.[1]) || "cat";
      // simple rhyme pool by common endings
      const end = w.slice(-2).toLowerCase();
      const bank = {
        at: ["hat","bat","cap"],
        og: ["dog","hog","fog"],
        it: ["bit","fit","hit"],
        an: ["man","pan","fan"],
        en: ["pen","hen","ten"]
      };
      const pool = bank[end] || ["hat","bat","cap"];
      const correct = pool.find(x => x !== w) || pool[0];
      const wrongs  = pool.filter(x => x !== correct).slice(0,2);
      const opts = pickOptions(correct, wrongs);
      return {
        title: "Rhymes",
        blocks: [
          { type: "steps", items: ["Say the words.", "Listen to the **ending** sound.", "Match words with same ending."] },
          { type: "quiz", id: "rhyme-1", question: `Which rhymes with **${w}**?`, options: opts, tip: "Same ending sound" }
        ]
      };
    }

    /* ── Phonics: letter sound (letter pulled from line) ──────────────── */
    case 'phonics_sound': {
      const L   = extractLetter(last) || "C";
      const tip = (L === "C") ? "Say kuh" : "Say the first sound in a simple word.";
      return {
        title: "Letter Sounds",
        blocks: [
          { type: "text", md: `**${L}** makes a sound. Listen and pick it.` },
          { type: "quiz", id: "sound-1", question: `Pick the **${L}** sound`, options: ["/k/","/s/","/m/"], tip }
        ]
      };
    }

    /* ── Science / Social (kept concise, topic-agnostic) ──────────────── */
    case 'science_basics':
      return {
        title: "Plants Need",
        blocks: [
          { type: "steps", items: ["Sunlight ☀️","Water 💧","Air 🌬️","Soil 🌱"] },
          { type: "quiz", id: "plant-1", question: "Which do plants **not** need?", options: ["Sun","Music","Water"], tip: "Think basics" }
        ]
      };

    case 'social_skills':
      return {
        title: "Be a Good Friend",
        blocks: [
          { type: "steps", items: ["Share or take turns","Listen with eyes & ears","Use kind words","Help & include others"] },
          { type: "quiz", id: "friend-1", question: "Which is friendly?", options: ["Share a toy","Grab a toy","Ignore"], tip: "Pick the kind choice" }
        ]
      };

    /* ── Default ──────────────────────────────────────────────────────── */
    default:
      return {
        title: "Let’s Learn It",
        blocks: [
          { type: "text", md: "**Quick help:** I’ll show an example, then a tiny question." }
        ]
      };
  }
}

/* ---------- Sleep / Wake / Idle helpers ---------- */
function isoNow() { try { return new Date().toISOString(); } catch { return ""; } }

function sleepSunny(reason = 'user') {
  try { set && set({ _sleeping: true, _autodrive: false, _sleep_reason: reason, _sleep_at: Date.now() }); } catch {}
  try { Board && __clearBoard && __clearBoard(); } catch {}
  try { stopExpecting && stopExpecting(); } catch {}  // ok if undefined
  const dc = window.__rtcDC;

  sendResponseCreateSafe({ instructions: 'Okay, I’ll rest now. Say “Hello Sunny” to wake me up.', modalities: ['audio','text'] });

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
// ---- Response.create queue (One-Engine) ----
window.__respBusy = false;
window.__respQ = [];

function __pumpRespQ() {
  if (window.__respBusy) return;
  const next = window.__respQ.shift();
  if (!next) return;
  const dc = window.__rtcDC;
  if (!dc || typeof dc.send !== 'function') return;
  window.__respBusy = true;
  try { dc.send(JSON.stringify({ type: 'response.create', response: next })); }
  catch (e) { console.warn('[respQ] send failed', e); window.__respBusy = false; setTimeout(__pumpRespQ, 50); }
}

// Public helper to enqueue a response.create payload
function sendResponseCreateSafe(responseObj) {
  if (!responseObj) return;
  window.__respQ.push(responseObj);
  __pumpRespQ();
}

// Mark not-busy when a response truly finishes, then pump the queue
window.addEventListener('rtc:assistant-final', () => {
  // allow a small gap so audio buffer stops too
  setTimeout(() => { window.__respBusy = false; __pumpRespQ(); }, 40);
});

// If sr.js exposes a generic error, also release the lock
window.addEventListener('rtc:error', () => {
  window.__respBusy = false;
  setTimeout(__pumpRespQ, 40);
});

function enableOneEngineRealtime() {
  if (window.ONE_ENGINE) return;
  window.ONE_ENGINE = true;

  // Pass /chat and /analyze through
  try {
    if (!window.__origFetch) window.__origFetch = window.fetch.bind(window);
    window.fetch = async function patchedFetch(input, init) {
      try {
        const u = (typeof input === 'string') ? input : (input?.url || '');
        const url = (() => {
          try { const abs = new URL(u, location.origin); return (abs.origin === location.origin) ? abs.pathname : u; } catch { return u; }
        })();
        if (typeof url === 'string' && (url.startsWith('/chat') || url.startsWith('/analyze'))) {
          return window.__origFetch(input, init);
        }
      } catch {}
      return window.__origFetch(input, init);
    };
  } catch (e) {
    console.warn('[ONE_ENGINE] fetch shim install failed; continuing', e);
  }

  // Stream + buffer
  let currentRid = null;
  const __rtTextBuf = Object.create(null);

window.addEventListener('rtc:assistant-text', (e) => {
  window.__streamingCoach = true;
  const { id, delta } = (e && e.detail) || {};
  if (!id) return;

  if (typeof currentRid === 'undefined' || currentRid !== id) {
    currentRid = id;
    try { beginAssistantStream && beginAssistantStream(id, ""); } catch {}
  }

  if (delta) {
    try { appendAssistantStream && appendAssistantStream(id, delta); } catch {}
    try { __rtTextBuf[id] = (__rtTextBuf[id] || '') + String(delta); } catch {}
  }
});

window.addEventListener('rtc:assistant-final', (e) => {
  const detail = (e && e.detail) || {};
  const id     = detail.id;
  let   text   = (detail.text || "").trim();

  // Use streamed buffer if Realtime didn't provide final text
  if (!text && id && __rtTextBuf[id]) {
    text = String(__rtTextBuf[id]).trim();
  }

  try { touchActivity && touchActivity(); } catch {}
  if (!text) return;

  const { text: cleanedText } = tryRenderBoardFromText(text) || { text };

  if (id) {
    if (typeof currentRid === 'undefined' || currentRid !== id) {
      try { beginAssistantStream && beginAssistantStream(id, ""); } catch {}
    }
    try { finalizeAssistantStream && finalizeAssistantStream(id, cleanedText); } catch {}
    try { window.__lastCoachText = cleanedText; } catch {}
    try { currentRid = null; } catch {}
  } else {
    try { appendCoachOnce && appendCoachOnce(cleanedText); } catch {}
    try { window.__lastCoachText = cleanedText; } catch {}
  }

  // 23B: topic tracking for Auto-Teach
  try { set && set({ _lastCoachLine: text, _lastTopic: inferTopicFromAssistant(text) }); } catch {}

  // 24A.2: Auto-dismiss Study Board on the next NON-board question
  try {
    const st2 = (typeof getState === 'function') ? (getState() || {}) : {};
    const isQuestionNext = /[?]\s*$/.test(text);
    if (st2._boardActive && isQuestionNext) {
      try { Board && __clearBoard && __clearBoard(); } catch {}
      try { set && set({ _boardActive: false }); } catch {}
    }
  } catch {}

// 26B: If the assistant asked to use the board (type/spell/write), render it now
try {
  let did = false;
  if (typeof maybeTeachFromAssistantLine === 'function') {
    did = !!maybeTeachFromAssistantLine(text);
  }

  if (!did) {
    const lower = String(text || '').toLowerCase();

    const wantsWrite = /\b(write|trace|spell|draw)\b/.test(lower) ||
                       /\bwrite the word\b/.test(lower) ||
                       /\bcan you write\b/.test(lower);

    const wantsMath  = /\b(number line|count|skip count|add|plus|minus|subtract|times|multiply|divide)\b/.test(lower);

    if (wantsWrite && typeof window.__renderBoard === 'function') {
      window.__renderBoard({
        title: "Try it here",
        blocks: [
          // short prompt on the board so learner knows what to do
          { type: "text", md: "### Write or trace it below", force: true },
          // optional typed answer field (lets kids type or parents help)
          { type: "input", prompt: "Type your answer (optional)" },
          // actual drawing surface
          { type: "drawpad", id: "sketch", label: "Draw here" }
        ]
      });
      try { set && set({ _boardActive: true }); } catch {}
      did = true;
    } else if (wantsMath && typeof window.__renderBoard === 'function') {
      window.__renderBoard({
        title: "Math Work Area",
        blocks: [
          { type: "text", md: "### Use the space to count or show your work", force: true },
          // keep it simple; your server can still return a richer number-line board via /chat
          { type: "drawpad", id: "scratch", label: "Scratch pad" }
        ]
      });
      try { set && set({ _boardActive: true }); } catch {}
      did = true;
    }
  }
} catch (err) {
  console.warn('[board] maybeTeachFromAssistantLine failed:', err);
}

  // ⭐ DERIVE a Study Board from the assistant's final line via /chat (non-blocking)
  try {
    const line = (cleanedText || text || "").trim();
    if (line) {
      (async () => {
        // NOTE: Do not stub /chat in ONE_ENGINE; our fetch shim must pass this through.
        const res = await fetch('/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: line,
            actor: 'assistant',
            derive_board: true
          })
        });
        const j = await res.json().catch(() => ({}));
        if (j && j.board && Array.isArray(j.board.blocks) && j.board.blocks.length) {
          try { safeRenderBoard && safeRenderBoard(j.board); } catch (err) {
            console.warn('[board] safeRenderBoard failed', err);
          }
        }
      })();
    }
  } catch (err) {
    console.warn('[board] derive-from-assistant failed:', err);
  }

  // --- Auto-continue + adaptive check-ins (autodrive mode) ---
  try {
    const st = (typeof getState === 'function') ? (getState() || {}) : {};
    if (st._autodrive) {
      const isQuestion  = /[?]\s*$/.test(text);
      const now         = Date.now();

      if (isQuestion) {
        try { set && set({ _qcount: (st._qcount || 0) + 1 }); } catch {}
      }

      sendResponseCreateSafe({
        instructions: 'Do not wrap up. Continue immediately with the next short question in a different topic if helpful.',
        modalities: ['audio','text']
      });

      const CHECK_EVERY_Q = 14;
      const MIN_GAP_MS    = 2 * 60 * 1000;
      const qcount        = (st._qcount || 0);
      const lastCheck     = (st._lastCheckAt || 0);

      if (!isQuestion && qcount > 0 && (qcount % CHECK_EVERY_Q === 0) && (now - lastCheck) > MIN_GAP_MS) {
        sendResponseCreateSafe({
          instructions: 'Quick check-in: ask if the learner wants to keep going or switch to a new topic. If they say keep going, continue; otherwise switch topics and continue.',
          modalities: ['audio','text']
        });
        try { set && set({ _lastCheckAt: now, _round: (st._round || 1) + 1 }); } catch {}
      }
    }
  } catch {}

  try { setModelTag && setModelTag('gpt-4o-realtime'); } catch {}
  try { if (id) delete __rtTextBuf[id]; } catch {} // cleanup buffer for this turn
});

  console.debug('[ctrl] ONE_ENGINE active');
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
      // Wake and ACK *awake*, not resting
      wakeSunny();
      sendResponseCreateSafe({
        instructions: 'Hi! I’m awake. Let’s continue.',
        modalities: ['audio','text']
      });
      try { set({ awaitingUser: true }); } catch {}
      try { startExpecting(8000); } catch {}
      if (typeof setStatus === 'function') setStatus('Listening…');
    } else {
      // Still sleeping → remind how to wake
      sendResponseCreateSafe({
        instructions: 'I’m resting. Say “Hello Sunny” to wake me up.',
        modalities: ['audio','text']
      });
      if (typeof setStatus === 'function') setStatus('Sleeping');
    }
    return;
  }

  // Auto-Teach trigger: child expresses uncertainty
  const saysIDK = /\b(i\s*don'?t\s*know|idk|not sure|no idea)\b/i.test(txt);
  if (saysIDK) {
    try { autoTeachBoard(txt); } catch {}
    // Do not return; we still forward text to Realtime below
  }
  // Auto-Teach trigger: likely wrong numeric answer on simple items
  try {
    const lastLine = st._lastCoachLine || "";
    const topic = st._lastTopic || inferTopicFromAssistant(lastLine);
    const exp = expectedFromLastLine(lastLine, topic);

    // child's reply looks like a single integer?
    const mNum = txt.match(/^-?\d+$/);
    if (exp && exp.kind === 'number' && mNum) {
      const userVal = parseInt(mNum[0], 10);
      if (userVal !== exp.expected) {
        try { autoTeachBoard('wrong'); } catch {}
        // Do not return; still forward to model below for natural feedback
      }
    }
  } catch {}
  // 3) GREET-ONLY (short hello, no auto-start)
  if (isPlainGreeting) {
    try {
      const first = (typeof getFirstName === 'function' ? (getFirstName() || '') : '') || 'there';
      sendResponseCreateSafe({
        instructions: `Hi ${first}!`,
        modalities: ['audio','text']
      });
    } catch {}
    try { startExpecting(8000); } catch {}
    try { set({ awaitingUser: true }); } catch {}
    if (typeof setStatus === "function") setStatus("Listening…");
    return;
  }

  // 4) TYPED TEXT → Realtime conversation + reply
    if (txt) {
  const dc = window.__rtcDC;

  try {
    if (dc && typeof dc.send === 'function' && (!dc.readyState || dc.readyState === 'open')) {
      // DC ready → send the user message now
      dc.send(JSON.stringify({
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: txt }]
        }
      }));
    } else {
      // DC not ready → buffer the user message for when DC opens
      window.__pendingUserText = String(txt);
      if (window.DEBUG) console.debug('[ctrl] typed text buffered; will flush on datachannel open');
    }

    // In both cases, enqueue the assistant reply safely
    sendResponseCreateSafe({ modalities: ['audio', 'text'] });

  } catch (e) {
    console.warn('[ctrl] DC send failed for typed text', e);
  }

  try { startExpecting(12000); } catch {}
  try { set({ awaitingUser: true }); } catch {}
  if (typeof setStatus === 'function') setStatus('Listening…');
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
  try { __renderBoard(out.board); } catch (e) { console.warn('[ctrl] board render failed', e); }
} else if (!allowBoard) {
  try { __clearBoard(); } catch {}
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

sendResponseCreateSafe({ instructions, modalities: ['audio','text'] });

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

// Board event helper (unchanged)
/* ==== BOARD DEBUG KIT (non-invasive instrumentation, merged with verified render) ==== */
(function installBoardDebug() {
  if (window.__BOARD_DEBUG_INSTALLED) return;
  window.__BOARD_DEBUG_INSTALLED = true;

  const DEFAULT_SEL = '#boardContent, #studyBoard #boardContent, #studyBoard, #board, #study-board, [data-role="board"]';
  const SEL = window.__BOARD_ROOT_SELECTOR || DEFAULT_SEL;

  const tag = (m, ...a) => console.debug(`[board:dbg] ${m}`, ...a);

  // 1) Root probe helper
  window.__boardProbe = function(label = 'probe') {
    try {
      const root = document.querySelector(SEL);
      const cont = document.querySelector('#studyBoard');
      const rbox = root && root.getBoundingClientRect();
      const cbox = cont && cont.getBoundingClientRect();
      const cs = cont ? getComputedStyle(cont) : null;
      tag(`${label} → root=${!!root} cont=${!!cont}`, {
        sel: SEL,
        rootChildren: root?.children?.length ?? -1,
        rootBox: rbox && { w:rbox.width, h:rbox.height },
        contBox: cbox && { w:cbox.width, h:cbox.height, top:cbox.top },
        contStyle: cont && cs && {
          display: cs.display, visibility: cs.visibility, opacity: cs.opacity,
          pointerEvents: cs.pointerEvents, zIndex: cs.zIndex
        }
      });
      return !!root;
    } catch (e) { tag('probe error', e); return false; }
  };

  // 2) Wrap safeRenderBoard
  if (typeof window.safeRenderBoard === 'function' && !window.safeRenderBoard.__wrapped) {
    const orig = window.safeRenderBoard;
    window.safeRenderBoard = function dbgSafeRenderBoard(board) {
      tag('safeRenderBoard() called', { blocks: board?.blocks?.length, title: board?.title });
      __boardProbe('before safeRenderBoard');
      const out = orig.apply(this, arguments);
      const root = document.querySelector(SEL);
      tag('safeRenderBoard() result', { out, children: root?.children?.length ?? -1 });
      return out;
    };
    window.safeRenderBoard.__wrapped = true;
  }

  // 3) Wrap Board.render (module)
  if (window.Board && typeof window.Board.render === 'function' && !window.Board.render.__wrapped) {
    const orig = window.Board.render;
    window.Board.render = function dbgBoardRender(board) {
      tag('Board.render() in', { blocks: board?.blocks?.length, types: (board?.blocks||[]).map(b=>b.type) });
      __boardProbe('before Board.render');
      const out = orig.apply(this, arguments);
      const root = document.querySelector(SEL);
      tag('Board.render() out', { children: root?.children?.length ?? -1 });
      window.__lastBoard = board;
      return out;
    };
    window.Board.render.__wrapped = true;
  }

  // 4) Wrap universal shim __renderBoard (if present)
  if (typeof window.__renderBoard === 'function' && !window.__renderBoard.__wrapped) {
    const orig = window.__renderBoard;
    window.__renderBoard = function dbgShimRender(board) {
      tag('__renderBoard() in', { blocks: board?.blocks?.length, types: (board?.blocks||[]).map(b=>b.type) });
      __boardProbe('before __renderBoard');
      const out = orig.apply(this, arguments);
      const root = document.querySelector(SEL);
      tag('__renderBoard() out', { out, children: root?.children?.length ?? -1 });
      window.__lastBoard = board;
      return out;
    };
    window.__renderBoard.__wrapped = true;
  }

  // 5) Log event bus flow
  window.addEventListener('board:set',      e => tag('event: board:set',      e?.detail?.board));
  window.addEventListener('set_board',      e => tag('event: set_board',      e?.detail?.board));
  window.addEventListener('board:rendered', e => tag('event: board:rendered', e?.detail));
  window.addEventListener('board:event',    e => tag('event: board:event',    e?.detail));
  window.addEventListener('board:clear',    () => tag('event: board:clear'));

  // 6) Hook /chat derive calls (without breaking One-Engine pass-through)
  try {
    if (!window.__origFetch2_dbg) window.__origFetch2_dbg = window.fetch.bind(window);
    window.fetch = function dbgFetch(input, init) {
      const url = typeof input === 'string' ? input : (input?.url || '');
      if (url && String(url).includes('/chat')) {
        tag('FETCH /chat → body', init?.body);
        return window.__origFetch2_dbg(input, init).then(resp => {
          try {
            const clone = resp.clone();
            clone.json().then(j => tag('FETCH /chat ← json', {
              ok: resp.ok, status: resp.status,
              hasBoard: !!(j && j.board && Array.isArray(j.board.blocks) && j.board.blocks.length),
              boardTypes: j?.board?.blocks?.map(b=>b.type),
              replyLen: (j?.reply||'').length
            })).catch(()=>tag('FETCH /chat ← non-JSON'));
          } catch(e){ tag('FETCH /chat inspect failed', e); }
          return resp;
        });
      }
      return window.__origFetch2_dbg(input, init);
    };
  } catch (e) { tag('dbgFetch install failed', e); }

  // 7) Final startup probe
  tag('debug kit installed. Selector =', SEL);
  __boardProbe('startup');
})();

/* ===== BOARD DERIVE GLUE v2 (persist + safe render, no spam fallback) ===== */
(function installDeriveGlueV2(){
  if (window.__BOARD_DERIVE_GLUE_V2) return;
  window.__BOARD_DERIVE_GLUE_V2 = true;

  const SEL = window.__BOARD_ROOT_SELECTOR ||
              '#boardContent, #studyBoard #boardContent, #studyBoard, #board, #study-board, [data-role="board"]';
  const log = (...a) => console.debug('[board:v2]', ...a);

  // --- helpers --------------------------------------------------------------

  function markActive(board){
    try { window.__boardActive = true; } catch {}
    try { window.__lastBoard = board || window.__lastBoard; } catch {}
    try { typeof set === 'function' && set({ _boardActive: true }); } catch {}
  }

  function ensureContainerVisible(){
    try {
      const cont = document.querySelector('#studyBoard');
      if (cont) {
        const cs = getComputedStyle(cont);
        if (cs.visibility !== 'visible' || cs.display === 'none' || cs.opacity === '0') {
          cont.style.display = '';
          cont.style.visibility = 'visible';
          cont.style.pointerEvents = 'auto';
          cont.style.opacity = '1';
          cont.style.zIndex = cont.style.zIndex || '2';
        }
      }
    } catch {}
  }

  async function renderBoardSmart(board){
    if (!board || !Array.isArray(board.blocks)) return false;
    ensureContainerVisible();

    // Prefer app renderers; do NOT decide success from child counts
    try {
      if (window.UI?.Board?.render) { UI.Board.render(board); markActive(board); return true; }
      if (window.Board?.render)     { Board.render(board);   markActive(board); return true; }
    } catch (e) {
      console.warn('[board:v2] app render failed, falling back to shim', e);
    }

    // Universal shim (and event bus)
    try {
      if (typeof window.__renderBoard === 'function') {
        const ok = !!__renderBoard(board);
        if (ok) { markActive(board); return true; }
      }
    } catch (e) {
      console.warn('[board:v2] shim render failed', e);
    }

    // Last resort: event bus (let a listener consume it)
    try {
      window.dispatchEvent(new CustomEvent('board:set', { detail: { board } }));
      markActive(board);
      return true;
    } catch (e) {
      console.warn('[board:v2] event bus emit failed', e);
      return false;
    }
  }

  function renderMinimalFallback(){
    // Only show a fallback if nothing is active; do NOT overwrite a good board
    if (window.__boardActive) { log('fallback: suppressed (board active)'); return; }
    const board = {
      version: '2',
      title: 'Study Board',
      blocks: [
        { type:'text', md:'### Working here…', force:true },
        { type:'drawpad', id:'scratch', label:'Draw here' }
      ]
    };
    renderBoardSmart(board);
    log('fallback: minimal board rendered');
  }

  // Observe successful renders from anywhere (e.g., server response path)
  window.addEventListener('board:rendered',    () => markActive());
  window.addEventListener('board:set',         e => markActive(e?.detail?.board));
  window.addEventListener('set_board',         e => markActive(e?.detail?.board));

  // --- public: derive from a line ------------------------------------------------
  window.__deriveBoard = async function(line){
    try {
      const text = String(line || '').trim();
      if (!text) { log('derive: skipped (empty line)'); return false; }
      ensureContainerVisible();

      const res = await fetch('/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, actor: 'assistant', derive_board: true })
      });

      let j = {};
      try { j = await res.json(); } catch {}
      const hasBoard = !!(j && j.board && Array.isArray(j.board.blocks) && j.board.blocks.length);

      log('derive: status=', res.status, 'hasBoard=', hasBoard);

      if (hasBoard) {
        await renderBoardSmart(j.board);
        return true;
      }

      // No server board: do NOT clobber an existing board.
      if (window.__boardActive) {
        log('derive: no server board → keep current board');
        return false;
      }

      // Nothing active → provide a minimal fallback once
      renderMinimalFallback();
      return false;
    } catch (e) {
      console.warn('[board:v2] derive failed', e);
      // If derive fails entirely and nothing is active, give the minimal fallback
      if (!window.__boardActive) renderMinimalFallback();
      return false;
    }
  };

  // --- assist: call derive after assistant lines, but never overwrite good boards
  window.addEventListener('rtc:assistant-final', (e) => {
    try {
      const d = e && e.detail || {};
      const id = d.id;
      const text = (d.text || '').trim();
      const buf  = (window.__rtTextBuf && id) ? String(window.__rtTextBuf[id] || '') : '';
      const line = (text || buf).trim();
      log('assistant-final len=', line.length);

      if (!line) return;

      // Try derive; if no server board and something is already active, do nothing.
      window.__deriveBoard(line);
    } catch (err) {
      console.warn('[board:v2] assistant-final handler error', err);
    }
  }, { capture:false });

  log('glue v2 installed. root selector =', SEL);
})();
