// /static/modules/sr.js — tighten quick-answer; keep grace window; clearer reasons (v105)
import { getState } from 'state';
import { toast, setStatus } from 'ui';

const USE_DECODE_AGENT = true; // flip to false to fall back instantly

const CFG = {
  VAD_MIN_RMS       : 0.0032,
  VAD_MARGIN        : 1.28,
  VAD_RECENT_MS     : 420,
  ECHO_WINDOW_MS    : 16000,
  COOLDOWN_TTS      : 650,
  OPEN_HOT_FRAMES   : 3,   // was 1 → require 2 hot frames to open
  MIN_SPEECH_FRAMES : 4,   // was 2 → require a touch more speech
  MAX_UTTER_MS      : 6000,
  QUICK_AFTER_TTS_MS: 1500,
  COOLDOWN_AFTER_ACCEPT_MS: 900,  // new: brief hard mute after accept
};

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

async function sendDecode(blob, ctx) {
  const fd = new FormData();
  fd.append('expectType', ctx.expectType || 'word');
  fd.append('lastCoachHash', ctx.lastCoachHash || '');
  fd.append('profileLang', ctx.profileLang || 'en-US');
  fd.append('audio', blob, 'speech.webm');

  const r = await fetch('/decode', { method: 'POST', body: fd });
  if (!r.ok) throw new Error('decode failed');
  return await r.json();
}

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
const MIN_UTTER_MS=240;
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
function emitFinalSafely(text) {
  const t = (text ?? '').toString().trim();
  if (!t) return;
  try {
    // Single, canonical way to hand the transcript to controller.js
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
let ttsWatchdog = 0;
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

  // 🔻 stop VAD loop before tearing down nodes
  if (raf) { cancelAnimationFrame(raf); raf = 0; }

  if (AUTO_MIC) stopMicTracks();

  // reset VAD sensitivity
  baseline = 0.006;
  lastVoiceTs = Date.now();

  const L = activeLangTag();
  setMicStatus(`🔈 Sunny is speaking… [${L}]`);
});

// --- Always re-open an answer window after TTS and re-arm mic/loop
window.addEventListener('tts:ended', async () => {
  const now = Date.now();
vadFreezeUntil = now + 300;  // pause baseline learning for ~0.6s
  // Guarantee at least 6s to answer after the coach finishes speaking
  const MIN_AFTER_TTS = 6000;
  expectUntil = Math.max(expectUntil || 0, now + MIN_AFTER_TTS);

  // Resume SR but keep a short hard mute to avoid instant echo
  pausedByTTS    = false;
  lastTtsEndedAt = now;
  hardMuteUntil  = now + CFG.COOLDOWN_TTS;

  // Make sure the RAF loop is running, even if stream already exists
  ensureLoop();

  // If AUTO_MIC tore down tracks, bring them back now (don’t gate on expectUntil)
  if (AUTO_MIC && !stream) {
    try { await start(); } catch {}
  }

  if (window.DEBUG_SR) console.debug('[sr] tts:ended', {
    now, expectUntil, hardMuteUntil
  });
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
      if (now < hardMuteUntil) {
    setMicStatus('⏳ Cooldown…'); // throttled; shows why gate isn't opening yet
    return;
  }
      // Open gate after N consecutive hot frames
      hotFrames = above ? (hotFrames + 1) : 0;
      if (hotFrames >= CFG.OPEN_HOT_FRAMES) {
        speechFrames = 0;
        openGate();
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

      const inHotExpect =
        (now < expectUntil) ||
        ((now - lastTtsEndedAt) <= CFG.QUICK_AFTER_TTS_MS);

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
  if (Date.now() < hardMuteUntil) return;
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

async function onRecordingStop(){
  // PRE-ASK RACE GUARD — if this utterance STARTED before the coach's latest prompt, ignore it
  // Drop anything that started before the *current* turn (even if the coach hasn't spoken yet)
  if (recordStartedAt && (lastCoachAt || lastTurnBeginAt) &&
      recordStartedAt < (lastCoachAt || lastTurnBeginAt)) {
    chunks = [];
    setStatus('🎤 Listening');
    transcribing = false;
    ensureLoop();
    return;
  }
  if (Date.now() < hardMuteUntil) { chunks = []; setStatus('🎤 Listening'); return; }
  if (!chunks.length || !lastTakeSpeechy) { chunks = []; lastTakeSpeechy = true; setStatus('🎤 Listening'); return; }

  {
    const nowTs = Date.now();
    const inHotExpect =
      (expectUntil && (nowTs < expectUntil)) ||
      ((nowTs - lastTtsEndedAt) <= CFG.QUICK_AFTER_TTS_MS);
    if (!inHotExpect && recordStartedAt && (nowTs - recordStartedAt) < MIN_UTTER_MS) {
      chunks = []; setStatus('🎤 Listening'); return;
    }
  }

  if (!mediaRec || transcribing) { chunks = []; setStatus('🎤 Listening'); return; }

  const blob = new Blob(chunks, { type: chunks[0]?.type || 'audio/webm' });
  chunks = [];
  transcribing = true;

  try {
    // What we intend to listen in right now
    const sendTag   = listenLangOverride || activeLangTag();
    const sendShort = SHORT_FROM_TAG(sendTag);

    // Decide path
    const useDecode = (typeof USE_DECODE_AGENT !== 'undefined') ? !!USE_DECODE_AGENT : true;

    // ---- Call /decode (preferred) OR /transcribe (fallback) ----
    let data;
    if (useDecode) {
      const fd = new FormData();
      fd.append('audio', blob, 'speech.webm');
      //fd.append('expectType', (getState?.()?.pendingQ?.expectType) || 'word');
      const pq = (getState?.() || {}).pendingQ || {};
      fd.append('expectType', pq.expectType || 'word');
      if (pq.expectType === 'letter' && pq.letter) {
        fd.append('expectedLetter', String(pq.letter).toLowerCase());
    }
      const lastCoach = (getState?.()?.lastCoach || '').toString();
      fd.append('lastCoachHash', lastCoach ? hashText(lastCoach) : '');
      fd.append('profileLang', (getState?.()?.profileLang || sendTag));
      fd.append('lang', sendShort); // short hint for the decoder
      if (window.DEBUG_SR) console.debug('[sr] → /decode', { size: blob.size, sendTag });
      const res = await fetch(`/decode`, { method: 'POST', body: fd });
      if (!res.ok) throw new Error('decode failed');
      const rj = await res.json();

      // Normalize into the shape the rest of this function expects
      const text = (rj?.text || '').trim();
      const usedShort = (rj?.lang || '').toLowerCase().split('-')[0] || sendShort;
      data = {
        text,
        usedShort,
        _decode: rj  // keep the full decode payload for fast-tracks below
      };
      if (window.DEBUG_SR) console.debug('[sr] ← /decode', { text, usedShort, rj });
    } else {
      // Original /transcribe path
      const fd = new FormData();
      fd.append('file', blob, 'speech.webm');
      fd.append('lang', sendShort);

      if (window.DEBUG_SR) console.debug('[sr] → /transcribe', { size: blob.size, sendTag, sendShort });
      const res  = await fetch(`/transcribe?lang=${encodeURIComponent(sendShort)}`, {
        method: 'POST',
        headers: { 'Accept-Language': sendTag },
        body: fd
      });
      const rj = await res.json().catch(()=>({}));
      data = {
        text: (rj?.text || '').trim(),
        usedShort: (rj?.used_lang || rj?.usedShort || rj?.lang || '').toLowerCase()
      };
      if (window.DEBUG_SR) console.debug('[sr] ← /transcribe', data);
    }

    let text      = (data?.text || '').trim();
    let clean     = stripEdgePunct(text);
    let usedShort = data?.usedShort || sendShort;
    let usedTag   = usedShort ? TAG_FROM_SHORT(usedShort) : sendTag;

    // 🔁 Fallback: if /decode succeeded but returned an empty transcript, try /transcribe once.
    if (USE_DECODE_AGENT && !text) {
      const dec = data?._decode || {};
      // If decoder explicitly says "silence/non-speech", just ignore quietly
      const nonSpeech = !!(dec.flags?.silence || dec.flags?.nonSpeechy);
      if (!nonSpeech) {
        try {
          const fd2 = new FormData();
          fd2.append('file', blob, 'speech.webm');
          fd2.append('lang', sendShort);
          const res2 = await fetch(`/transcribe?lang=${encodeURIComponent(sendShort)}`, {
            method: 'POST',
            headers: { 'Accept-Language': sendTag },
            body: fd2
          });
          const tj = await res2.json().catch(()=>({}));
          const t2 = (tj?.text || '').trim();
          if (t2) {
            text = t2;
            clean = stripEdgePunct(text);
            usedShort = (tj?.used_lang || tj?.usedShort || tj?.lang || '').toLowerCase() || sendShort;
            usedTag   = usedShort ? TAG_FROM_SHORT(usedShort) : sendTag;
            if (window.DEBUG_SR) console.debug('[sr] decode empty → used /transcribe fallback:', text);
          } else {
            if (window.DEBUG_SR) console.debug('[sr] decode empty and transcribe empty → ignore');
          }
        } catch (e) {
          if (window.DEBUG_SR) console.debug('[sr] transcribe fallback errored', e);
        }
      }
    }

    // Effective language for this utterance
    const L = usedTag;

    const inExpect      = !!(expectUntil && (Date.now() < expectUntil));
    const sinceAsk      = Date.now() - (lastCoachAt || 0);
    const quickAfterAsk = (sinceAsk > 250 && sinceAsk < 12000);
    const quickAfterTTS = (Date.now() - lastTtsEndedAt) <= CFG.QUICK_AFTER_TTS_MS;

    // Decode-agent specific fast tracks / filters
    if (useDecode && data._decode) {
      const dec = data._decode;

      // Drop obvious echo/non-speech
      if (dec.isEcho || dec.flags?.nonSpeechy) {
        if (window.DEBUG_SR) console.debug('[sr] drop echo/nonSpeechy via decode', dec);
        setMicStatus('🛡️ Ignored');
        transcribing = false; ensureLoop(); return;
      }

      // Yes/No quick confirm (language-aware)
      if (dec.yes_no) {
        emitFinalSafely(dec.yes_no);
        // tiny cool-down
        hardMuteUntil = Math.max(hardMuteUntil, Date.now() + CFG.COOLDOWN_AFTER_ACCEPT_MS);
        vadFreezeUntil = Date.now() + 350;
        transcribing=false; return;
      }

      // Expect-type fast tracks
      const expType = (getState?.()?.pendingQ?.expectType) || 'word';
      if (expType === 'number' && (dec.numeric !== null && dec.numeric !== undefined)) {
        emitFinalSafely(String(dec.numeric));
        hardMuteUntil = Math.max(hardMuteUntil, Date.now() + CFG.COOLDOWN_AFTER_ACCEPT_MS);
        vadFreezeUntil = Date.now() + 350;
        transcribing=false; return;
      }
    if (expType === 'letter' && dec.letter) {
   const lit = String(dec.letter).trim();
   const Lshort = shortFromTag(activeLangTag()); // e.g., 'en'
   // Only accept ASCII letters when we expect Latin
   if (['en','es','vi'].includes(Lshort) && /^[A-Za-z]$/.test(lit)) {
     emitFinalSafely(lit.toLowerCase());
     hardMuteUntil = Math.max(hardMuteUntil, Date.now() + CFG.COOLDOWN_AFTER_ACCEPT_MS);
     vadFreezeUntil = Date.now() + 350;
     transcribing=false; return;
   }
   // Non-Latin single letters: let controller handle/clarify instead of forcing a letter
 }
      // If confidence is low and text is extremely short, let controller clarify
      if ((dec.confidence ?? 1) < 0.55 && clean.length < 3) {
        emitFinalSafely(text || '');
        transcribing=false; ensureLoop(); return;
      }
    }

    // Echo guard (text-based) — protects right after coach speaks
    if (Date.now() - lastCoachAt < CFG.ECHO_WINDOW_MS) {
      const coach = (lastCoachText || getState()?.lastCoach || '').toString().trim();
      if (coach && looksLikeEcho(text, coach)) {
        setMicStatus('🛡️ Ignored (echo)');
        if (window.DEBUG_SR) console.debug('[sr] reject: echo');
        transcribing=false; return;
      }
    }

    const utterMs = recordStartedAt ? (Date.now() - recordStartedAt) : 0;
    const centroidNow = spectralCentroid();

    // Post-TTS: allow long answers; only block super-short junk
    const sinceTTS = Date.now() - lastTtsEndedAt;
    if (sinceTTS >= 0 && sinceTTS <= CFG.COOLDOWN_TTS + 600) {
      const isQuick = isQuickAnswer(clean, L);
      const longEnough = utterMs >= 600;
      if (!isQuick && !longEnough) {
        if (window.DEBUG_SR) console.debug('[sr] reject: post-TTS short fragment', { utterMs });
        setMicStatus('🎤 Listening');
        transcribing = false;
        ensureLoop();
        return;                 // ✅ just ignore — no speech:final here
      }
    }

    // Prefer the signed-in user's voice for short clips (drop background talk) — not during expect
    if (userCentroid && userCentroidN >= 8 && centroidNow && !inExpect) {
      const delta = Math.abs(centroidNow - userCentroid) / Math.max(1, userCentroid);
      const likelyMismatch = delta > 0.6; // a little looser
      if (likelyMismatch && utterMs < 1400 && !isQuickAnswer(clean, L)) {
        if (window.DEBUG_SR) console.debug('[sr] reject: voice mismatch', { centroidNow, userCentroid });
        setMicStatus('🛡️ Ignored (voice mismatch)');
        transcribing = false; ensureLoop(); return;
      }
    }

    if (clean && !langScriptOK(clean, L)) {
      // Never drop — kids mix languages; controller will clarify if needed.
      maybeAcceptOrBuffer(clean, 'lang-mismatch-soft'); return;
    }

const expectedLetter = (getState?.()?.pendingQ?.letter || '').toLowerCase();
if (expType === 'letter' && expectedLetter && clean) {
  const lower = clean.toLowerCase();
  // single letter or /x/ always ok
  if (/^\/?[a-z]\/?$/.test(lower)) {
    // let the usual quick path proceed
  } else if (/^[a-z][aeiou]$/.test(lower)) {
    // CV like "ba", "ma"
    if (lower[0] !== expectedLetter) {
      // not the letter we’re asking for → treat as non-quick (don’t reject; just avoid quick-accept)
      __lastQuickSig = ''; // ensure we don't lock a quick path on this
    }
  }
}

    // QUICK path
    const quickish = isQuickAnswer(clean, L);
    if (clean && quickish && (inExpect || quickAfterAsk)) {
      const preview = text.length > 60 ? (text.slice(0,57)+'…') : text;
      const badge   = `${sendTag}${usedTag!==sendTag?`→${usedTag}`:''}`;
      setMicStatus(`👂 Heard [${badge}]: “${preview}”`);
      // drop duplicate quick blips within ~1.2s
      const qsig = clean.toLowerCase();
      if (qsig && qsig === __lastQuickSig && (Date.now() - __lastQuickAt) < 1200) {
        if (window.DEBUG_SR) console.debug('[sr] drop dup quick emit:', qsig);
      } else {
        emitFinalSafely(text);
        __lastQuickSig = qsig; __lastQuickAt = Date.now();
      }
      // tiny cool-down so we don't capture an extra blip before TTS starts
      hardMuteUntil = Math.max(hardMuteUntil, Date.now() + CFG.COOLDOWN_AFTER_ACCEPT_MS);
      vadFreezeUntil = Date.now() + 350;

      // Adapt next turn language only if NOT hard-locked
      if (!HARD_LOCK_LANG) {
        if (usedTag !== sendTag && clean.length >= 2) listenLangOverride = usedTag;
        else if (usedTag === sendTag && listenLangOverride) listenLangOverride = null;
      } else {
        if (listenLangOverride) listenLangOverride = null;
      }
      transcribing=false; return;
    }

    // Hard min for non-quick answers (so tiny blips don’t pass)
    const tooShort = utterMs < (inExpect ? 380 : 480);
    if (tooShort && !isQuickAnswer(clean, L)) {
      if (window.DEBUG_SR) console.debug('[sr] reject: too-short non-quick', { utterMs, clean, inExpect });
      setMicStatus('🎤 Listening'); transcribing=false; return;
    }

    // still keep echo guard when we *know* it’s our own recent TTS
    const st = getState?.() || {};
    const lastCoach = (st.lastCoach || '').toLowerCase();
    if (
      lastCoach &&
      lastCoach.includes(clean.toLowerCase()) &&
      (Date.now() - (st._lastCoachAt || 0) < 8000)
    ) {
      setMicStatus('🛡️ Ignored echo');
      transcribing = false;
      return;
    }

    // Standard guards
    if (!clean || looksLikeNoiseText(clean)) {
      setMicStatus('🎤 Listening');
      if (window.DEBUG_SR) console.debug('[sr] reject: noise/empty');
      transcribing=false; return;
    }

    // Expecting gate for longer utterances
    if (!inExpect) {
      if (!(quickAfterAsk && isQuickAnswer(clean, L))) {
        const sample = text.length > 40 ? (text.slice(0,37)+'…') : text;
        setMicStatus(`🛡️ Ignored (not expecting): “${sample}”`);
        maybeAcceptOrBuffer(clean, 'not-expecting-allowed'); return;
      }
    }

    // NORMAL accept
    const preview = text.length > 60 ? (text.slice(0,57)+'…') : text;
    const badge   = `${sendTag}${usedTag!==sendTag?`→${usedTag}`:''}`;
    setMicStatus(`👂 Heard [${badge}]: “${preview}”`);
    if (window.DEBUG_SR) console.debug('[sr] accept: normal', { inExpect, quickAfterAsk, quickAfterTTS });
    emitOnce(text, 'normal');
    updateVoiceProfile(centroidNow); // learn your voice from accepted speech

    // Adapt next turn language only if NOT hard-locked
    if (!HARD_LOCK_LANG) {
      if (usedTag !== sendTag && clean.length >= 2) listenLangOverride = usedTag;
      else if (usedTag === sendTag && listenLangOverride) listenLangOverride = null;
    } else if (listenLangOverride) {
      // keep SR pinned to profile language
      listenLangOverride = null;
    }

    return;

  } catch(err){
    console.warn('[sr] decode/transcribe error', err);

    // Fallback: try /transcribe if decode failed and we haven't tried it
    try {
      const fd = new FormData();
      fd.append('file', blob, 'speech.webm');
      const sendTag   = listenLangOverride || activeLangTag();
      const sendShort = SHORT_FROM_TAG(sendTag);
      fd.append('lang', sendShort);
      const res  = await fetch(`/transcribe?lang=${encodeURIComponent(sendShort)}`, {
        method: 'POST',
        headers: { 'Accept-Language': sendTag },
        body: fd
      });
      const rj   = await res.json().catch(()=>({}));
      const text = (rj?.text || '').trim();
      if (text) emitFinalSafely(text);
    } catch (e2) {
      console.error('[sr] /transcribe fallback failed', e2);
      setStatus('⚠️ Speech-to-text offline — check server');
    }
  } finally {
    transcribing = false;
    ensureLoop();
  }
}

/* Debug helper */
export function __forceStartForDebug(){ start().catch(()=>{}); }
