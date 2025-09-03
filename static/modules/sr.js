// /static/modules/sr.js — tighten quick-answer; keep grace window; clearer reasons (v125)
import { getState, set, emit } from 'state';
import { toast, setStatus } from 'ui';
import * as TTS from 'tts'; 

const USE_DECODE_AGENT = true; // flip to false to fall back instantly

const CFG = {
  VAD_MIN_RMS       : 0.0032,
  VAD_MARGIN        : 1.28,
  VAD_RECENT_MS     : 420,
  ECHO_WINDOW_MS    : 6000,
  COOLDOWN_TTS      : 650,
  OPEN_HOT_FRAMES   : 3,   // require 3 hot frames to open
  MIN_SPEECH_FRAMES : 4,   // require a touch more speech
  MAX_UTTER_MS      : 6000,
  QUICK_AFTER_TTS_MS: 1500,
  DEBOUNCE_TTS_ENDED_MS : 250,   // collapse duplicate ended events
  YN_MIN_LATENCY_MS  : 500,  // don’t accept yes/no <500ms after TTS
  ARTIFACT_WINDOW_MS : 1800, // drop low-entropy artifacts right after TTS
  COOLDOWN_AFTER_ACCEPT_MS: 900,  // new: brief hard mute after accept
};

/* ---------- Smart / adaptive SR routing & clarity gates (no infinite loops) ---------- */
const SHORT_TYPES = new Set(['number','letter','yesno','phoneme','choice']);
let _ttsOpenTimer = null;
// Baseline thresholds (adapt at runtime for free-form speech)
let STT_TRIGGER_MS_BASE = 1150;         // ≥ → likely a sentence → STT-first
const DECODER_CONFIDENCE_MIN = 0.74;    // decoder “high confidence” floor

// Rolling adaptation for free-form durations
const __durBuf = []; const __durBufMax = 12;
function pushDur(ms, expectType) {
  if (SHORT_TYPES.has(expectType)) return;
  __durBuf.push(ms); if (__durBuf.length > __durBufMax) __durBuf.shift();
}
function pctl(arr, q) {
  if (!arr.length) return STT_TRIGGER_MS_BASE;
  const a = [...arr].sort((x,y)=>x-y);
  const i = Math.max(0, Math.min(a.length-1, Math.floor(q*(a.length-1))));
  return a[i];
}
function currentSttTriggerMs() {
  const dyn = pctl(__durBuf, 0.40);                      // 40th percentile
  return Math.max(800, Math.min(1700, dyn));            // clamp
}

// Per-question ambiguity + confirm-guess state
let __ambigCount = 0;           // 0 → repeat → confirm → type
let __confirmGuess = null;      // holds a proposed value awaiting yes/no
let __pendingKey = '';
let __lastPromptAt = 0;

function looksLikeLLMArtifact(t) {
  const s = String(t || '').trim().toLowerCase();
  if (!s) return false;
  return (
    s.startsWith('transcribe the following') ||
    s.startsWith('repeat after me:') ||
    s === 'i am' || s === 'i am.' || s === 'my name is'
  );
}

// Consider an utterance “free-talk eligible” when we weren’t expecting an answer
function eligibleFreeTalk(clean) {
  const s = String(clean || '').trim();
  if (!s) return false;
  // At least 2 words or 8+ chars to avoid tiny blips
  const words = s.split(/\s+/).filter(Boolean);
  if (words.length < 2 && s.length < 8) return false;
  if (looksLikeNoiseText(s)) return false;
  if (looksLikeLLMArtifact(s)) return false;
  return true;
}

function currentPendingKey(st, pq) {
  // Stable fingerprint: last coach text + expected type/letter
  const last = String(st?.lastCoach || '');
  const mini = JSON.stringify({ t: pq?.expectType || 'word', l: pq?.letter || null });
  return `${last}|${mini}`;
}
function resetAmbiguity() { __ambigCount = 0; __confirmGuess = null; try { set({confirmGuess:null}); } catch {} }

function wordCount(s) { return String(s||'').trim().split(/\s+/).filter(Boolean).length; }
function normalizeYesNo(s='') {
  const t = s.trim().toLowerCase();
  if (!t) return '';
  if (/(^|[^a-z])(yes|yeah|yep|correct|right|exactly|uh-huh)([^a-z]|$)/i.test(' '+t+' ')) return 'yes';
  if (/(^|[^a-z])(no|nope|nah|incorrect|wrong|uh-uh)([^a-z]|$)/i.test(' '+t+' ')) return 'no';
  return '';
}

// Some baselines have isQuickAnswer; provide a safe fallback
const __hasQuick = (typeof isQuickAnswer === 'function');
function quickAnswer(s, langTag) { return __hasQuick ? isQuickAnswer(s, langTag) : (String(s||'').trim().length <= 3); }

// Clarity gates
function sttIsClear(text, { expectType, utterMs, langTag }) {
  const s = String(text||'').trim();
  if (!s) return false;
  if (SHORT_TYPES.has(expectType)) return quickAnswer(s, langTag);
  if (s.length >= 6) return true;
  if (wordCount(s) >= 2) return true;
  if (utterMs >= 1400 && s.length >= 3) return true;
  return false;
}
function isAmbiguousSTT(text, ctx) {
  const s = String(text||'').trim();
  if (!s) return true;
  if (SHORT_TYPES.has(ctx.expectType)) return !quickAnswer(s, ctx.langTag);
  return (s.length < 3) && (ctx.utterMs < 1000);
}
function decoderIsConfident(meta) {
  const r = meta || {};
  const score = (typeof r.confidence === 'number') ? r.confidence
              : (typeof r.score === 'number') ? r.score
              : (r.flags && r.flags.highConfidence ? 0.9 : 0);
  return score >= DECODER_CONFIDENCE_MIN;
}

// Best-guess synthesizer (decoder n-best → fallback to STT text)
function bestGuess(decMeta, sttText, expectType) {
  const m = decMeta || {};
  const nbest = m.nbest || m.alternatives || [];
  const cand = Array.isArray(nbest) ? (nbest.find(x => x && x.text)?.text || '') : '';
  let guess = (cand || m.text || '').trim();
  if (!guess) guess = String(sttText || '').trim();

  if (expectType === 'letter') {
    guess = (guess.match(/[a-z]/i)?.[0] || guess).toLowerCase();
    if (guess.length > 1) guess = guess[0];
  }
  if (expectType === 'number') {
    const num = (guess.match(/-?\d+/)?.[0]);
    if (num) guess = num;
  }
  if (expectType === 'yesno') {
    const yn = normalizeYesNo(guess); if (yn) guess = yn;
  }
  return guess;
}

// Gentle rate-limited TTS prompts
async function speakOncePer2s(msg) {
  const now = Date.now();
  if (now - __lastPromptAt < 2000) return;
  __lastPromptAt = now;
  try { await TTS.speak(msg); } catch {}
}
async function askRepeat(expectType='word') {
  let prompt = 'Sorry, I didn’t catch that. Could you say it again?';
  if (expectType === 'number')  prompt = 'One more time — just say the number.';
  if (expectType === 'letter')  prompt = 'Say the single letter one more time.';
  if (expectType === 'yesno')   prompt = 'Please say “yes” or “no”.';
  await speakOncePer2s(prompt);
}
async function askConfirm(g) {
  if (!g) return;
  await speakOncePer2s(`I heard “${g}”. Is that right? Please say yes or no.`);
}
async function askToType() {
  await speakOncePer2s('I’m still not sure. Please type your answer in the box.');
  try { emit('sr:wantTyping', {expectType: (getState?.().pendingQ?.expectType || 'word')}); } catch {}
}



// Yes/No interceptor for confirm stage
function tryConfirmIntercept(text) {
  if (!__confirmGuess) return false;
  const yn = normalizeYesNo(text);
  if (!yn) return false;
  if (yn === 'yes') {
    const val = __confirmGuess;
    resetAmbiguity();
    emitFinalSafely(val);   // send the guessed value (not the word "yes")
    return true;
  } else {
    __confirmGuess = null;
    try { set({confirmGuess:null}); } catch {}
    __ambigCount = Math.max(__ambigCount, 2);  // next → type fallback
    return false;
  }
}

// Ambiguity escalator: repeat → confirm → type (then stop)
async function handleStillUnclear({ decMeta, sttText, expectType }) {
  __ambigCount++;
  if (__ambigCount === 1) { await askRepeat(expectType); return; }
  if (__ambigCount === 2) {
    const g = bestGuess(decMeta, sttText, expectType);
    if (g) {
      __confirmGuess = g;
      try { set({confirmGuess:g}); } catch {}
      await askConfirm(g);
      return;
    }
  }
  __confirmGuess = null;
  try { set({confirmGuess:null}); } catch {}
  await askToType(); // stage 3+: request typing; no more loops
}

// Map profile_language → STT / Web Speech language tags
const LANG_MAP = {
  'en': 'en-US', 'en-US': 'en-US',
  'vi': 'vi-VN', 'vi-VN': 'vi-VN',
  'es': 'es-ES', 'es-ES': 'es-ES',
  'ja': 'ja-JP', 'ja-JP': 'ja-JP',
  'ko': 'ko-KR', 'ko-KR': 'ko-KR',
  'zh': 'zh-CN', 'zh': 'zh-CN', 'zh-CN': 'zh-CN', 'zh-TW': 'zh-TW'
};

const audioConstraints = {
  audio: {
    echoCancellation: { ideal: true },
    noiseSuppression: { ideal: true },
    autoGainControl: { ideal: true },
    channelCount: { ideal: 1 },
    sampleRate: { ideal: 48000 }
  },
  video: false
};

const SHORT_FROM_TAG = (tag)=> String(tag||'en-US').split('-')[0].toLowerCase();
const TAG_FROM_SHORT = (s)=> ({en:'en-US', vi:'vi-VN', es:'es-ES', ja:'ja-JP', ko:'ko-KR', zh:'zh-CN'})[String(s||'en').toLowerCase()] || 'en-US';
let listenLangOverride = null; // next-turn override from server detection
// ---- lightweight "voice profile" via spectral centroid ----
let freqBuf = null;
let userCentroid = parseFloat(localStorage.getItem('sunny:userCentroid') || '0') || 0;
let userCentroidN = parseInt(localStorage.getItem('sunny:userCentroidN') || '0', 10) || 0;
let srExpecting = false;
window.addEventListener('expecting:start', () => { srExpecting = true; });
window.addEventListener('expecting:stop',  () => { srExpecting = false; });



function spectralCentroid() {
  if (!analyser) return 0;
  if (!freqBuf || freqBuf.length !== analyser.frequencyBinCount)
    freqBuf = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteFrequencyData(freqBuf);
  let num = 0, den = 0;
  const nyquist = (ctx?.sampleRate || 48000) / 2;
  for (let i = 0; i < freqBuf.length; i++) {
    const mag = freqBuf[i]; if (!mag) continue;
    const f = (i / freqBuf.length) * nyquist;
    num += f * mag; den += mag;
  }
  return den ? (num / den) : 0;
}

function updateVoiceProfile(c) {
  if (!c || !isFinite(c)) return;
  userCentroid = userCentroid ? (userCentroid * 0.85 + c * 0.15) : c;
  userCentroidN++;
  try {
    localStorage.setItem('sunny:userCentroid', String(userCentroid.toFixed(2)));
    localStorage.setItem('sunny:userCentroidN', String(userCentroidN));
  } catch {}
}
function pickUserLang() {
  // prefer profile_language; fall back to study_lang; default en-US
  const s = (getState?.() || {}).profile_language
        || (getState?.() || {}).study_lang
        || 'en-US';
  return LANG_MAP[s] || s; // if already a valid BCP-47 tag, use as-is
}

let stream=null, ctx=null, source=null, analyser=null, raf=0;
let recording=false, mediaRec=null, chunks=[], transcribing=false;

let pausedByTTS=false;
let baseline=0.006;
let lastVoiceTs=0;
let lastTakeSpeechy=true;
let recordMaxTimer=null;

let lastCoachText='', lastCoachAt=0;
let lastTtsEndedAt=0;

let lastStatusAt=0, lastStatusText='';
let expectUntil=0;
let hardMuteUntil=0;
let vadFreezeUntil = 0;
const AUTO_MIC = false; // turn off mic between turns to clear the browser indicator
let recordStartedAt=0;
const MIN_UTTER_MS=360;
const HARD_LOCK_LANG = true; // set false to auto-adapt to the user's speech
function stopMicTracks(){
  try { stream?.getTracks().forEach(t => t.stop()); } catch {}
  stream = null;
  try { source?.disconnect(); } catch {}
  try { analyser?.disconnect(); } catch {}
  source = analyser = null;
  try { ctx?.close(); } catch {}
  ctx = null;
}
/* utils (unchanged except for quick-answer / noise tweaks) */
// Normalize current app state → BCP-47 tag (e.g., en-US, vi-VN)
// Normalize current app state → BCP-47 tag (e.g., en-US, vi-VN)
function activeLangTag() {
  const st  = (getState?.() || {});
  const raw = listenLangOverride
           || st.currentLang
           || st.profileLang
           || st.profile_language
           || st.study_lang
           || 'en-US';
  return LANG_MAP[raw] || raw;
}
// sr.js — add this helper near the top (after imports)

function emitFinalSafely(payload) {
  // Accepts a string or a decode candidate object {text, value, ...}
  let t = '';
  if (payload && typeof payload === 'object') {
    const val  = payload.value != null ? String(payload.value) : '';
    const text = payload.text  != null ? String(payload.text)  : '';
    t = (val || text).trim();
  } else {
    t = (payload ?? '').toString().trim();
  }
  if (!t) return;
  try {
    window.dispatchEvent(new CustomEvent('speech:final', { detail: t }));
  } catch (e) {
    console.warn('[sr] emitFinalSafely failed', e);
  }
}

function acceptNow(clean, why){
  if (window.DEBUG_SR) console.debug('[sr] accept →', {why, text: clean});
  try { emitFinalSafely(clean); } catch (e) { console.warn('[sr] acceptNow emit failed', e); }
  setMicStatus('Heard you.');
  // NEW: brief cool-down to prevent grabbing a second blip before TTS starts
  hardMuteUntil = Math.max(hardMuteUntil, Date.now() + CFG.COOLDOWN_AFTER_ACCEPT_MS), vadFreezeUntil = Date.now() + 350;
  transcribing = false;
}
// Optional pretty label if you ever want it elsewhere
async function hasMic() {
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    return devs.some(d => d.kind === 'audioinput');
  } catch { return false; }
}
function activeLangLabel() {
  const tag = activeLangTag();              // e.g., "vi-VN"
  const short = tag.split('-')[0];          // "vi"
  const pretty = { en:'English', vi:'Tiếng Việt', es:'Español', ja:'日本語', ko:'한국어', zh:'中文' }[short] || tag;
  return `${pretty} · ${tag}`;
}
function secureContextOK(){ try{ if (window.isSecureContext) return true; const h=location.hostname; return location.protocol==='https:'||h==='localhost'||h==='127.0.0.1'||h==='::1'||h==='[::1]'; }catch{ return false; } }
async function getMicStream(){ return await navigator.mediaDevices.getUserMedia(audioConstraints); }
function setMicStatus(text){ const now=Date.now(); if (now-lastStatusAt<100) return; lastStatusAt=now; if (text===lastStatusText) return; lastStatusText=text; setStatus(text); }
function vuBar(r){ const ratio=Math.max(0,Math.min(1.6,r||0)); const n=Math.round((ratio/1.6)*12); return '█'.repeat(n)+' '.repeat(12-n); }
function norm(s){ return String(s||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[\.\,\!\?\-:;'"“”’]/g,' ').replace(/\s+/g,' ').trim(); }
function looksLikeEcho(a,b){
  const s = norm(a), t = norm(b); if (!s||!t) return false;
  const A = new Set(s.split(' ').slice(0,16).map((w,i,arr)=> i<arr.length-1?arr[i]+' '+arr[i+1]:null).filter(Boolean));
  const B = new Set(t.split(' ').slice(0,16).map((w,i,arr)=> i<arr.length-1?arr[i]+' '+arr[i+1]:null).filter(Boolean));
  const inter = new Set([...A].filter(x => B.has(x)));
  const jac = (A.size||B.size) ? inter.size / new Set([...A,...B]).size : 0;
  const toksA = s.split(' '), toksB = t.split(' ');
  const lcs = (()=>{ const m=toksA.length,n=toksB.length; if(!m||!n) return 0; const dp=Array(m+1).fill(0).map(()=>Array(n+1).fill(0)); for(let i=1;i<=m;i++) for(let j=1;j<=n;j++) dp[i][j]=(toksA[i-1]===toksB[j-1])?dp[i-1][j-1]+1:Math.max(dp[i-1][j],dp[i][j-1]); return dp[m][n]/Math.max(m,n); })();
  return jac>=0.82 || lcs>=0.88;
}

function looksLikeNoiseText(t){
   const s = String(t||'').trim();
   if (!s) return true;
   if (s.length <= 2 && /\p{L}/u.test(s)) return false; // allow "b", "ba"
   if (/^[\p{P}\p{S}\p{N}\s]+$/u.test(s)) return true;  // only punct/digits/space → noise
   return false;
 }

 // --- Script detection (Unicode-aware) ---
const RX = {
  han:  /\p{Script=Han}/u,        // Chinese/Japanese Kanji
  hira: /\p{Script=Hiragana}/u,
  kana: /\p{Script=Katakana}/u,
  hang: /\p{Script=Hangul}/u,
  latin:/\p{Script=Latin}/u,
};

function shortFromTag(tag){ return String(tag||activeLangTag()||'en-US').split('-')[0].toLowerCase(); }

/** Ensure transcript matches the expected language's script. */
function langScriptOK(text, tag){
  const s = String(text||'').trim();
  if (!s) return false;
  const L = shortFromTag(tag);

  // Always allow pure digits like "7"
  if (/^\d{1,6}$/.test(s)) return true;

  // Latin-family: forbid CJK/Hangul; require at least one Latin letter (or digit)
  if (L === 'en' || L === 'es' || L === 'vi') {
    if (RX.han.test(s) || RX.hira.test(s) || RX.kana.test(s) || RX.hang.test(s)) return false;
    return RX.latin.test(s) || /\d/.test(s);
  }
  if (L === 'ja') return RX.hira.test(s) || RX.kana.test(s) || RX.han.test(s);
  if (L === 'ko') return RX.hang.test(s);
  if (L === 'zh') return RX.han.test(s);

  return true; // fallback
}

// TIGHTER quick answers: digits, single Latin letter (for Latin langs), yes/no, small number words

const SMALL_NUM_WORD = /^(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)$/i;

function stripEdgePunct(s){ return String(s||'').replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu,''); }

function isQuickAnswer(t, langTag){
  const s = stripEdgePunct(t).trim().toLowerCase();
  if (!s) return false;

  // Numbers 0–999
  if (/^\d{1,3}$/.test(s)) return true;

  const L = shortFromTag(langTag);

  // Yes/No (English only here)
  if (/^(yes|no|yep|nope|yeah|ok|okay)$/i.test(s)) return ['en','es','vi'].includes(L);
    // Single-phoneme like "/b/" or bare letter for Latin langs
  if (/^\/?[a-z]\/?$/i.test(s)) return ['en','es','vi'].includes(L);

  // Common kid phonics utterances (keep conservative)
  if (/^(buh|mmm+|shh+|uhh+|bah|mah)$/i.test(s)) return ['en','es','vi'].includes(L);

  if (SMALL_NUM_WORD.test(s)) return L === 'en';

  // Single-letter answers only for Latin languages (A/B/C, etc.)
  if (/^\p{L}$/u.test(s)) return ['en','es','vi'].includes(L) && RX.latin.test(s);

  return false;
}

// --- expectation-aware tiny normalizer (numbers & letters) ---
function normalizeByExpectation(text) {
  const exp = (getState()?._expectType || '').toLowerCase();
  let s = String(text || '').trim().toLowerCase()
    .replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu,''); // edge punct

  if (exp === 'number') {
    const numMap = {
      'oh':'0','o':'0','zero':'0',
      'one':'1','won':'1','juan':'1',
      'two':'2','to':'2','too':'2','tu':'2',
      'three':'3','tree':'3',
      'four':'4','for':'4','fore':'4',
      'five':'5','fiv':'5','fie':'5',
      'six':'6','sicks':'6',
      'seven':'7',
      'eight':'8','ate':'8',
      'nine':'9'
    };
    if (numMap[s]) return numMap[s];
  }

  if (exp === 'letter') {
    const letterMap = {
      'a':'a','ay':'a',
      'bee':'b','be':'b','buh':'b',
      'see':'c','sea':'c','cee':'c','si':'c',
      'dee':'d',
      'ee':'e','e':'e',
      'eff':'f',
      'gee':'g',
      'aitch':'h','h':'h',
      'eye':'i','i':'i',
      'jay':'j',
      'kay':'k',
      'ell':'l',
      'em':'m',
      'en':'n',
      'oh':'o','owe':'o','o':'o',
      'pee':'p',
      'queue':'q','cue':'q',
      'are':'r','ar':'r',
      'ess':'s',
      'tee':'t',
      'you':'u','u':'u',
      'vee':'v',
      'double u':'w','double-you':'w','w':'w',
      'ex':'x',
      'why':'y',
      'zee':'z','zed':'z'
    };
    if (letterMap[s]) return letterMap[s];
    // If they literally said a single letter plus a trailing vowel ("ba", "be", …) use the first char.
    if (/^[a-z][aeiou]$/.test(s)) return s[0];
  }

  return text;
}

// --- run /decode and /transcribe in parallel and pick the winner ---


function passesLangGuard(text){
  const s = String(text||'').trim();
  if (/^\d{1,6}$/.test(s)) return true; // digits ok
  return /\p{L}/u.test(s);
}
function hashText(s){
  let h = 2166136261 >>> 0;
  for (let i=0;i<s.length;i++){ h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16);
}

/* expecting window and tts coordination */
function looksLikeQuestion(txt){ const s=String(txt||'').toLowerCase(); return s.includes('?') || /^(what|which|when|where|why|how|can you|could you|spell|say|count|find|choose|tell me|what is)\b/.test(s); }
// --- Soft-accept / buffer for near-window utterances ---
let __pendingUtter = null, __pendingUntil = 0;
window.addEventListener('expecting:start', () => {
  if (__pendingUtter && Date.now() <= __pendingUntil) {
    if (window.DEBUG_SR) console.debug('[sr] replay buffered', __pendingUtter);
    emitFinalSafely(__pendingUtter);         // existing helper you already use
    __pendingUtter = null; __pendingUntil = 0;
  }
});
function maybeAcceptOrBuffer(text, why){
  const now = Date.now();
  const inWin = expectUntil && (now < expectUntil);
  if (inWin) {            // only accept if we’re actually expecting
    acceptNow(text, why || 'expecting');
    return;
  }
  // otherwise, buffer briefly and do NOT emit speech:final
  __pendingUtter = String(text || '');
  __pendingUntil = now + 1000;          // small grace in case a window opens
  setMicStatus('🎤 Listening');
  transcribing = false;
  ensureLoop();
}

// ---- Quick-answer decoder (yn / number / letter) ----
const YES_SET = new Set(['yes','y','yeah','yep','sure','ok','okay','true']);
const NO_SET  = new Set(['no','n','nope','false']);

const NUM_WORDS = {
  zero:0, one:1, two:2, three:3, four:4, five:5, six:6, seven:7, eight:8, nine:9, ten:10,
  eleven:11, twelve:12, thirteen:13, fourteen:14, fifteen:15, sixteen:16,
  seventeen:17, eighteen:18, nineteen:19, twenty:20
};

const LETTER_SYNONYMS = {
  a:["a","ay","eh","ei","alpha"], b:["b","bee","be","buh","bravo"],
  c:["c","see","cee","charlie"],  d:["d","dee","di","delta"],
  e:["e","ee","echo"],            f:["f","ef","eff","foxtrot"],
  g:["g","gee","ji","golf"],      h:["h","aitch","hotel"],
  i:["i","eye","india"],          j:["j","jay","juliet","juliett"],
  k:["k","kay","kilo"],           l:["l","el","lima"],
  m:["m","em","mike"],            n:["n","en","november"],
  o:["o","oh","oscar"],           p:["p","pee","papa"],
  q:["q","cue","queue","quebec"], r:["r","ar","romeo"],
  s:["s","ess","sierra"],         t:["t","tee","tango"],
  u:["u","you","uniform"],        v:["v","vee","victor"],
  w:["w","double u","whiskey","whisky"],
  x:["x","ex","x-ray","xray"],    y:["y","why","yankee"],
  z:["z","zee","zed","zulu"]
};

function normalizeLetterWord(text){
  const s = (text||'').toLowerCase().trim();
  const m1 = s.match(/(?:^|\b)(?:the\s+)?letter\s+([a-z])\b/);
  if (m1) return m1[1];
  const m2 = s.match(/^([a-z])\s*(?:sound)?$/);
  if (m2) return m2[1];
  for (const [k,arr] of Object.entries(LETTER_SYNONYMS)){
    if (arr.includes(s)) return k;
  }
  return null;
}

function decodeQuickAnswer(s){
  const w = stripEdgePunct(String(s||'').trim().toLowerCase());

  // yes/no
  if (YES_SET.has(w)) return { type:'yn', value:'yes', conf: (w==='yes'||w==='y') ? 0.98 : 0.9 };
  if (NO_SET.has(w))  return { type:'yn', value:'no',  conf: (w==='no'||w==='n')  ? 0.98 : 0.9 };

  // number (digits)
  if (/^[+-]?\d{1,3}(\.\d+)?$/.test(w)) {
    return { type:'number', value:String(w), conf:0.98 };
  }
  // number (small words)
  if (NUM_WORDS[w] != null) {
    return { type:'number', value:String(NUM_WORDS[w]), conf:0.92 };
  }

  // letter
  if (/^[a-z]$/.test(w)) {
    return { type:'letter', value:w, conf:0.98 };
  }
  const l = normalizeLetterWord(w);
  if (l) {
    return { type:'letter', value:l, conf:0.86 };
  }

  // not a structured quick answer
  return null;
}

window.addEventListener('coach:utterance', (e) => {
  lastCoachText = (e?.detail || '').toString();
  lastCoachAt   = Date.now();
  // Always extend the expect window on a fresh question (don’t rely on it being zero)
  if (looksLikeQuestion(lastCoachText)) {
    const now = Date.now();
    const target = now + 6000; // 6s expect window
    expectUntil = Math.max(expectUntil || 0, target);
    // 🔺 If AUTO_MIC killed the mic during TTS, bring it back now
   if (AUTO_MIC && !stream && !raf) {
     start().catch(()=>{});
   }
  }
});

// ✅ keep this exact version in sr.js
// Don’t stop the loop — just pause acceptance and hard-mute mic

// put this near the bottom of sr.js (once), after start()/stop() are defined
if (!window.__sunnyMicHotplug) {
  window.__sunnyMicHotplug = true;
  navigator.mediaDevices?.addEventListener?.('devicechange', async () => {
    if (await hasMic()) {
      setStatus('🎙️ Microphone detected — reconnecting…');
      // only rebuild if graph isn’t live
      if (!stream || !analyser) { try { await start(); } catch {} }
    } else {
      setStatus('⚠️ Microphone disconnected');
      stop(); // releases tracks & turns off the mic indicator
    }
  });
}
// When Sunny speaks, kill the mic so TTS can't echo into it AND the indicator turns off
window.addEventListener('tts:started', () => {
  pausedByTTS = true;
  hardMuteUntil = Number.MAX_SAFE_INTEGER;
  if (raf) { cancelAnimationFrame(raf); raf = 0; }
  if (AUTO_MIC) stopMicTracks();
  baseline = 0.006;
  lastVoiceTs = Date.now();
  const L = activeLangTag?.() || 'en-US';
  setMicStatus(`🔈 Sunny is speaking… [${L}]`);
});

window.addEventListener('tts:ended', async () => {
  const now = Date.now();
  if ((now - lastTtsEndedAt) < CFG.DEBOUNCE_TTS_ENDED_MS) return; // collapse double ended
  vadFreezeUntil = now + 300;
  lastTtsEndedAt = now;
  hardMuteUntil  = now + CFG.COOLDOWN_TTS;
  pausedByTTS = false;          // allow status + baseline updates again
  setMicStatus('🎤 Listening'); // UI unfreezes promptly
  // keep/extend expect window only when a real question was asked
  const st = (getState?.() || {});
  if (looksLikeQuestion(lastCoachText) || !!st.pendingQ) {
    expectUntil = Math.max(expectUntil || 0, now + 6000);
  }

  // Defer opening the recorder until hard mute fully expires
  if (_ttsOpenTimer) { try { clearTimeout(_ttsOpenTimer); } catch {} _ttsOpenTimer = null; }
  const delay = Math.max(0, hardMuteUntil - Date.now());
  _ttsOpenTimer = setTimeout(() => {
    _ttsOpenTimer = null;
    if (expectUntil && Date.now() < expectUntil) openGate();
  }, delay);

  ensureLoop();
  if (AUTO_MIC && !stream) { try { await start(); } catch {} }
  if (window.DEBUG_SR) console.debug('[sr] tts:ended', { now, expectUntil, hardMuteUntil });
});


window.addEventListener('expecting:start', async (e) => {
  const ms = Number(e?.detail?.ms || 0);
  expectUntil = Date.now() + ms;

  // If we killed the loop during TTS, ensure it's back up
  if (AUTO_MIC && !stream && !raf) await start();
  ensureLoop(); // <— guarantee the RAF is running
});

window.addEventListener('expecting:stop', () => {
  expectUntil = 0;
  if (AUTO_MIC) setTimeout(() => { if (!recording) stop(); }, 1200);
});
let __lastQuickSig = '', __lastQuickAt = 0;

window.addEventListener('ctrl:turn:begin', (e) => {
  __lastQuickSig = '';
  __lastQuickAt  = 0;
  // so onRecordingStop can drop utterances that started before the *current* turn
  lastTurnBeginAt = Number(e?.detail?.ts || Date.now());
});

window.addEventListener('sr:hold', (e) => {
  const ms = Math.max(0, Number(e?.detail?.ms || 600));
  hardMuteUntil = Math.max(hardMuteUntil, Date.now() + ms);
  // If we were mid-recording, stop and drop that snippet.
  if (recording) { try { mediaRec?.stop(); } catch {} }
});

/* public API */
export async function start(){
  // Allow initialization even while TTS is active; acceptance is still gated by hardMuteUntil
  if (raf && analyser && stream) return;
  if (!(await hasMic())) {
  toast('⚠️ No microphone detected. Plug in or enable a mic.');
  setStatus('⚠️ No microphone detected');
  return;
}
  if (!navigator.mediaDevices?.getUserMedia) { toast('This browser does not support microphone capture.'); return; }
  if (!secureContextOK()) console.warn('[sr] Not a secure context; some browsers block mic outside HTTPS/localhost.');

  try{
    if (!stream) stream = await getMicStream();
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') { try{ await ctx.resume(); }catch{} }
    if (stream.getAudioTracks().some(t => t.readyState !== 'live')) stream = await getMicStream();
    if (!source) source = ctx.createMediaStreamSource(stream);
    if (!analyser) { analyser = ctx.createAnalyser(); analyser.fftSize = 1024; analyser.smoothingTimeConstant = 0.8; source.connect(analyser); }
    loop(); // start VAD loop regardless of pausedByTTS; hardMuteUntil blocks openGate
  }catch(err){
    console.warn('[sr] start error', err);
    const n = (err && err.name) || '';
    if (n === 'NotAllowedError') toast('Mic permission denied. Please allow microphone access.');
    else if (n === 'NotFoundError' || n === 'DevicesNotFoundError') toast('No microphone found.');
    else if (n === 'NotReadableError') toast('Mic is in use by another application.');
    else if (n === 'OverconstrainedError') toast('Mic constraints not supported by your device.');
    else if (n === 'AbortError' || n === 'SecurityError') toast('Mic start aborted. Check site permissions & https.');
    else toast('Mic unavailable. Check browser permissions.');
    setMicStatus('🎙️ Mic unavailable');
  }
}
export function stop(){
  if (raf) { cancelAnimationFrame(raf); raf = 0; }
  if (recording) { try { mediaRec?.stop(); } catch {} recording = false; }
  lastVoiceTs = 0;

  // fully release mic so the browser indicator turns off
  stopMicTracks();

  setStatus('🎙️ Mic idle');
}

/* VAD loop */
function loop(){
  // If someone accidentally calls loop() twice, don't stack RAFs
  if (raf) { cancelAnimationFrame(raf); raf = 0; }

  let buf = null;                 // ❗ allocate lazily once analyser is present
  let hotFrames = 0, speechFrames = 0;

  const tick = () => {
    raf = requestAnimationFrame(tick);

    // If audio graph is torn down (e.g., during TTS), idle gracefully
    if (!analyser) { 
      setMicStatus('🎙️ Mic idle'); // optional, harmless (throttled)
      return; 
    }

    // (Re)allocate buffer if analyser exists or fftSize changed
    if (!buf || buf.length !== analyser.fftSize) {
      buf = new Float32Array(analyser.fftSize);
    }

    analyser.getFloatTimeDomainData(buf);

    // RMS
    let sum = 0;
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    const rms = Math.sqrt(sum / buf.length);

    const now = Date.now();

    // Freeze baseline during TTS and while recording
    if (!recording && !pausedByTTS && Date.now() > vadFreezeUntil) {
      baseline = (baseline * 0.97) + (rms * 0.03);
      // optional clamp to avoid drift too low/high
      if (baseline < 0.0008) baseline = 0.0008;
      if (baseline > 0.02)   baseline = 0.02;
    }

    const thr   = Math.max(CFG.VAD_MIN_RMS, baseline * CFG.VAD_MARGIN);
    const above = rms > thr;
    const ratio = rms / thr;

    // Status (throttled inside setMicStatus)
    if (!pausedByTTS) {
      const L = activeLangTag();
      const badge = `[${L}]`;
      setMicStatus(
        recording ? `🎤 Hearing ${vuBar(ratio)} ${badge}`
                  : `🎤 Listening ${vuBar(ratio)} ${badge}`
      );
    }

    if (!recording) {
      // Hard mute (during/just after TTS)
      if (now < hardMuteUntil || now < vadFreezeUntil) {
        setMicStatus('⏳ Cooldown…');
        return;
      }
// Open gate after N consecutive hot frames — ONLY when expecting an answer
hotFrames = above ? (hotFrames + 1) : 0;
if (hotFrames >= CFG.OPEN_HOT_FRAMES) {
  const asked = (expectUntil && now < expectUntil) &&
                (looksLikeQuestion(lastCoachText) || !!(getState?.().pendingQ));
  if (asked) {
    speechFrames = 0;
    openGate();
  }
  hotFrames = 0;
}
      return;
    }

    // ---- recording == true ----
    if (above) {
      speechFrames++;
      lastVoiceTs = 0;
    } else {
      if (!lastVoiceTs) lastVoiceTs = now;

const _asked = (looksLikeQuestion(lastCoachText) || !!(getState?.().pendingQ));
const inHotExpect =
  (now < expectUntil) ||
  (_asked && ((now - lastTtsEndedAt) <= CFG.QUICK_AFTER_TTS_MS));
      const minFrames = inHotExpect ? 2 : CFG.MIN_SPEECH_FRAMES;

      // End of utterance if we've had > VAD_RECENT_MS below threshold
      if (now - lastVoiceTs > CFG.VAD_RECENT_MS) {
        closeGate(speechFrames >= minFrames);
      }

      // Hard stop long rambles
      if (recordStartedAt && (now - recordStartedAt) > CFG.MAX_UTTER_MS) {
        closeGate(true);
      }
    }
  };

  tick();
}

/* Recorder */
function openGate() {
  if (recording || !stream) return;
  const now = Date.now();
  if (now < hardMuteUntil || now < vadFreezeUntil) {
    if (window.DEBUG_SR) console.debug('[sr] openGate blocked by mute', { now, hardMuteUntil, vadFreezeUntil });
    return;
  }
  try {
    __emitted = false; 
    chunks = [];
    const mt = pickMime();
    mediaRec = mt ? new MediaRecorder(stream, { mimeType: mt }) : new MediaRecorder(stream);
    mediaRec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    mediaRec.onstop = onRecordingStop;
    mediaRec.start(100);
    recording = true;
    recordStartedAt = Date.now();
    lastVoiceTs = 0;
    if (window.DEBUG_SR) console.debug('[sr] openGate ▶️ recording');
    clearTimeout(recordMaxTimer);
    recordMaxTimer = setTimeout(() => { if (recording) { if (window.DEBUG_SR) console.debug('[sr] MAX_UTTER_MS reached → closeGate'); closeGate(true); } }, CFG.MAX_UTTER_MS + 50);
  } catch (err) {
    console.warn('[sr] MediaRecorder error', err);
    setMicStatus('🎙️ Recorder error');
  }
}

function closeGate(looksSpeech=true){
  if (!recording) return;
  lastTakeSpeechy = !!looksSpeech;
  try{ mediaRec?.stop(); }catch{}
  recording = false;
  clearTimeout(recordMaxTimer);
  setMicStatus('⏳ Processing…');
  if (window.DEBUG_SR) console.debug('[sr] closeGate ⏹ looksSpeech=', looksSpeech);
}

function pickMime(){
  const cand = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4;codecs=mp4a.40.2',
    'audio/mp4',
    'audio/ogg;codecs=opus',
    'audio/ogg'
  ];
  for (const m of cand) if (MediaRecorder.isTypeSupported?.(m)) return m;
  return ''; // will trigger constructor without options
}

/* Recorder → /transcribe */
function ensureLoop() {
  // If analyser got torn down, rebuild the nodes
  if (!analyser && stream && ctx) {
    try {
      source = ctx.createMediaStreamSource(stream);
      analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.8;
      source.connect(analyser);
    } catch {}
  }
  // If no RAF is running and we have an analyser, (re)start the loop
  if (!raf && analyser) {
    if (window.DEBUG_SR) console.debug('[sr] ensureLoop → start RAF');
    loop();
  }
}

// … after we set: const text = (data?.text || '').trim(); const clean = stripEdgePunct(text); …
let __emitted = false;
let lastTurnBeginAt = 0;
function emitOnce(t, why='normal') {
  if (__emitted) return;
  __emitted = true;
  if (window.DEBUG_SR) console.debug('[sr] accept:', why);
  emitFinalSafely(t);         // single canonical emit to controller
}
// Helpers to call endpoints
async function callTranscribeFirst(blob, sendShort, sendTag) {
  const fd = new FormData();
  fd.append('file', blob, 'speech.webm');
  fd.append('lang', sendShort);
  if (window.DEBUG_SR) console.debug('[sr] → /transcribe', { size: blob.size, sendTag });
  const res = await fetch(`/transcribe?lang=${encodeURIComponent(sendShort)}`, {
    method: 'POST',
    headers: { 'Accept-Language': sendTag },
    body: fd
  });
  const rj = await res.json().catch(()=>({}));
  return {
    text: (rj?.text || '').trim(),
    meta: rj,
    usedShort: (rj?.used_lang || rj?.usedShort || rj?.lang || '').toLowerCase() || sendShort,
    from: 'stt'
  };
}

async function callDecodeFirst(blob, expType, st, pq, sendShort, sendTag) {
  const fd = new FormData();
  fd.append('audio', blob, 'speech.webm');
  fd.append('expectType', expType);
  if (expType === 'letter' && pq.letter) {
    fd.append('expectedLetter', String(pq.letter).toLowerCase());
  }
  const lastCoach = (st.lastCoach || '').toString();
  const lastCoachHash = (typeof hashText === 'function' && lastCoach) ? hashText(lastCoach) : '';
  if (lastCoachHash) fd.append('lastCoachHash', lastCoachHash);
  fd.append('profileLang', (st.profileLang || sendTag));
  fd.append('lang', sendShort);
  if (window.DEBUG_SR) console.debug('[sr] → /decode', { size: blob.size, sendTag });
  const res = await fetch(`/decode`, { method: 'POST', body: fd });
  if (!res.ok) throw new Error('decode failed');
  const rj = await res.json().catch(()=>({}));
  const short = (rj?.lang || '').toLowerCase().split('-')[0] || sendShort;
  return {
    text: (rj?.text || '').trim(),
    meta: rj,
    usedShort: short,
    from: 'decode'
  };
}

// Add this helper above onRecordingStop()
// ---- decode helper (send the blob; returns { ok, cand }) ----
async function tryDecode(blob, lang){
  const fd = new FormData();
  fd.append('file', blob, 'speech.webm');
  const res = await fetch(`/decode?lang=${encodeURIComponent(lang)}`, { method:'POST', body: fd });
  let j = {};
  try { j = await res.json(); } catch {}

  const cand = {
    text : typeof j.text === 'string' ? j.text.trim() : '',
    route: 'decode',
    type : j.type || 'open',
    value: (j.value != null ? String(j.value) : null),
    conf : typeof j.conf === 'number' ? j.conf : (typeof j.confidence === 'number' ? j.confidence : 0)
  };
  return { ok: !!(cand.text || cand.value != null), cand };
}

// REPLACE your existing onRecordingStop() with this hybrid version
async function onRecordingStop(){
  // Basic guards
  if (Date.now() < hardMuteUntil) { chunks = []; setStatus('🎤 Listening'); return; }
  if (!chunks.length || !lastTakeSpeechy) { chunks = []; lastTakeSpeechy = true; setStatus('🎤 Listening'); return; }
  if (recordStartedAt && (Date.now() - recordStartedAt) < MIN_UTTER_MS) { chunks = []; setStatus('🎤 Listening'); return; }
  if (!mediaRec || transcribing) { setStatus('🎤 Listening'); return; }
    // If this recording started before the current turn, drop it
  if (recordStartedAt && lastTurnBeginAt && recordStartedAt < lastTurnBeginAt) {
    chunks = [];
    setStatus('🎤 Listening');
    return;
  }
  const blob = new Blob(chunks, { type: chunks[0]?.type || 'audio/webm' });
  chunks = [];
  transcribing = true;

  try{
    const st   = getState();
    const lang = (st.currentLang || st.profileLang || 'en-US');

    const inExpect      = !!(expectUntil && (Date.now() < expectUntil));
    const sinceAsk      = Date.now() - (lastCoachAt || 0);
    const quickAfterAsk = (sinceAsk > 250 && sinceAsk < 12_000);
    const quickAfterTTS = (Date.now() - lastTtsEndedAt) <= CFG.QUICK_AFTER_TTS_MS;
    // Only relax after TTS if we truly asked something / expect input
    const asked         = looksLikeQuestion(lastCoachText) || !!(st?.pendingQ);
    const allowQuickTTS = quickAfterTTS && asked;

    // --- 1) Try /decode first (fast, normalized) ---
    if (window.DEBUG_SR) console.debug('[sr] → /decode', { size: blob.size, lang });
    const dec = await tryDecode(blob, lang);
    if (window.DEBUG_SR && dec.ok) console.debug('[sr] decode result', dec.cand);

// If decode is confident and we’re within the answer window, accept.
// Lower threshold for structured answers.
const needStructured = (st?._expectType === 'number' || st?._expectType === 'letter');
const CONF_OK = needStructured ? 0.70 : 0.88;
if (dec.ok && dec.cand.conf >= CONF_OK && (inExpect || quickAfterAsk || allowQuickTTS)) {
  // Echo guard …
  const heard = dec.cand.text || String(dec.cand.value ?? '');
  if (Date.now() - lastCoachAt < CFG.ECHO_WINDOW_MS) {
    const coach = (lastCoachText || getState()?.lastCoach || '').toString().trim();
    if (coach && looksLikeEcho(heard, coach)) {
      setMicStatus('🛡️ Ignored (echo)');
      transcribing = false; return;
    }
  }
  setMicStatus(needStructured ? '👂 Heard (decode-structured)' : '👂 Heard (decode)');
  emitFinalSafely(dec.cand);
  transcribing = false; return;
}

    // --- 2) Fallback to full STT (/transcribe) for robustness ---
    const fd = new FormData(); fd.append('file', blob, 'speech.webm');
    if (window.DEBUG_SR) console.debug('[sr] → /transcribe', { size: blob.size, lang });
    const res  = await fetch(`/transcribe?lang=${encodeURIComponent(lang)}`, { method:'POST', body: fd });
    const data = await res.json().catch(()=>({}));
    const text = (data?.text || '').trim();
    let clean = stripEdgePunct(text);

    // Expectation-aware normalization (e.g., map near-misses to digits/letters)
clean = normalizeByExpectation(clean);
    // Language/script guard (force to profile language script)
if (!langScriptOK(clean, lang)) {
  setMicStatus('🛡️ Ignored (wrong language)');
  transcribing = false; 
  return;
}

// ---- anti-ghost guards (YN latency, artifact drop, short QA) ----
const utterMs  = Math.max(0, Date.now() - (recordStartedAt || Date.now()));
const sinceTTS = Date.now() - (lastTtsEndedAt || 0);

// (a) Yes/No latency floor — avoid instant ghosts right after TTS
if (/^(yes|no|ok|okay)$/i.test(clean) && sinceTTS < CFG.YN_MIN_LATENCY_MS) {
  setMicStatus('🛡️ Ignored (too fast Y/N)');
  transcribing = false;
  return;
}

// (b) Artifact guard right after TTS — common STT hallucinations
if (sinceTTS < CFG.ARTIFACT_WINDOW_MS && /^(thank you|your message|to be)$/i.test(clean)) {
  setMicStatus('🛡️ Ignored (artifact)');
  transcribing = false;
  return;
}

// (c) Quick-answer must be at least ~280ms unless we explicitly expect number/letter
const expType = (getState()?._expectType || '').toLowerCase();
if (isQuickAnswer(clean, activeLangTag()) && utterMs < 280 && expType !== 'number' && expType !== 'letter') {
  setMicStatus('🛡️ Ignored (too short)');
  transcribing = false;
  return;
}

// Echo guard for STT: drop likely echoes of our own TTS within the echo window
const coachText2 = (lastCoachText || getState()?.lastCoach || '').toString().trim();
if (coachText2 && (Date.now() - lastCoachAt) < CFG.ECHO_WINDOW_MS && looksLikeEcho(clean, coachText2)) {
  setMicStatus('🛡️ Ignored (echo)');
  transcribing = false;
  return;
}


// Backchannel filter: ignore “ok/okay/hello/hi/hey” unless we’re literally in a yes/no confirm
const backchannelRx = /^(ok|okay|hello|hi|hey)$/i;

if (backchannelRx.test(clean) && expType !== 'yesno') {
  // Don’t block SR on TTS; let the user speak immediately.
  try { speakOncePer2s('Just say the answer, like the number or the letter.'); } catch {}
  transcribing = false;
  return;
}


// Guard: stray single-letter right after we speak (likely TTS echo or a blip)
// Only allow bare letters as quick answers when we are actually expecting a letter.
if (/^[a-z]$/i.test(clean) && expType !== 'letter' && (Date.now() - lastTtsEndedAt) <= CFG.QUICK_AFTER_TTS_MS) {
  setMicStatus('🛡️ Ignored (stray letter)');
  transcribing = false;
  return;
}


// If we expect a number/letter and STT shape doesn’t match, prefer decoder if it has a usable value
if (expType === 'number' && !/^-?\d{1,3}$/.test(clean) && dec.ok && dec.cand && dec.cand.value != null && dec.cand.conf >= 0.60) {
  setMicStatus('👂 Heard (decode-num)');
  emitFinalSafely(dec.cand);
  transcribing = false; 
  return;
}
if (expType === 'letter') {
  const letter = clean.replace(/[^a-z]/gi,'').slice(0,1).toLowerCase();
  if ((!letter || letter.length !== 1) && dec.ok && dec.cand && dec.cand.value && /^[a-z]$/.test(dec.cand.value)) {
    setMicStatus('👂 Heard (decode-letter)');
    emitFinalSafely(dec.cand);
    transcribing = false; 
    return;
  }
}

    if (window.DEBUG_SR) console.debug('[sr] ← /transcribe', { text });
    // If STT gave nothing/noise: fall back to a mid-confidence decode if available.
    if (!clean || looksLikeNoiseText(clean)) {
      if (dec.ok && dec.cand && dec.cand.conf >= 0.60) {
        setMicStatus('👂 Heard (decode-fallback)');
        emitFinalSafely(dec.cand);
      } else {
        setMicStatus('🎤 Listening');
      }
      transcribing = false; return;
    }

// Adaptive free-talk: if we weren't expecting an answer but the utterance looks real,
// welcome it (after language/echo/noise guards).
if (!(inExpect || quickAfterAsk || allowQuickTTS) && eligibleFreeTalk(clean)) {
  acceptNow(clean, 'free-talk');
  return;
}

// Structured questions: only accept true quick answers (digit/letter/yes-no),
// unless the user is clearly pivoting the activity (adaptive).
const pivotRx = /^(i (don'?t )?want to|let'?s|can we|i (want|would like) to)\b/i;
if (SHORT_TYPES.has(expType)) {
  if (pivotRx.test(clean)) {           // explicit pivot like "I don't want to..." / "Let's draw..."
    acceptNow(clean, 'pivot');
    return;
  }
  if (!isQuickAnswer(clean, lang)) {   // not a valid short answer → nudge, non-blocking
    try { speakOncePer2s('Just say the single letter or number.'); } catch {}
    transcribing = false;
    return;
  }
}

// Quick answers can bypass longer gating when timely
if (isQuickAnswer(clean, lang) && (inExpect || (quickAfterAsk && asked) || allowQuickTTS)) {
      const preview = text.length > 60 ? (text.slice(0,57)+'…') : text;  
      setMicStatus(`👂 Heard: “${preview}”`);
      if (window.DEBUG_SR) console.debug('[sr] accept: quick-answer', { inExpect, quickAfterAsk, quickAfterTTS });
      emitFinalSafely(text);
      transcribing = false; return;
    }

    // Expecting gate for longer utterances (still allow quick answer shortly after we asked)
  if (!(inExpect || allowQuickTTS)) {
      if (!(quickAfterAsk && isQuickAnswer(clean))) {
        // Prefer a strong decode if we have one even when not expecting
        if (dec.ok && dec.cand.conf >= 0.88) {
          setMicStatus('👂 Heard (decode-strong)');
          emitFinalSafely(dec.cand);
        } else {
          const sample = text.length > 40 ? (text.slice(0,37)+'…') : text;
          setMicStatus(`🛡️ Ignored (not expecting): “${sample}”`);
        }
        transcribing=false; return;
      }
    }

    // Default accept (STT text) — controller will grade/route it
    const preview = text.length > 60 ? (text.slice(0,57)+'…') : text;
    setMicStatus(`👂 Heard: “${preview}”`);
    if (window.DEBUG_SR) console.debug('[sr] accept: normal', { inExpect, quickAfterAsk, quickAfterTTS });
    emitFinalSafely(text);
  }catch(err){
    console.warn('[sr] hybrid error', err);
    setStatus('⚠️ Speech offline — check server');
  }finally{
    transcribing = false;
  }
}

/* Debug helper */
export function __forceStartForDebug(){ start().catch(()=>{}); }
