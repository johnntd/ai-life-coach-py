// /static/modules/sr.js — tighten quick-answer; keep grace window; clearer reasons (v37)
import { getState } from 'state';
import { toast, setStatus } from 'ui';

const CFG = {
  VAD_MIN_RMS       : 0.006,
  VAD_MARGIN        : 1.6,
  VAD_RECENT_MS     : 450,
  ECHO_WINDOW_MS    : 5000,
  COOLDOWN_TTS      : 700,
  OPEN_HOT_FRAMES   : 1,
  MIN_SPEECH_FRAMES : 2,
  MAX_UTTER_MS      : 6000,
  QUICK_AFTER_TTS_MS: 8000,
};

const MIC_CONSTRAINTS = {
  audio: { channelCount: 1, sampleRate: 48000, noiseSuppression: true, echoCancellation: true, autoGainControl: true },
};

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

let recordStartedAt=0;
const MIN_UTTER_MS=240;

/* utils (unchanged except for quick-answer / noise tweaks) */
function secureContextOK(){ try{ if (window.isSecureContext) return true; const h=location.hostname; return location.protocol==='https:'||h==='localhost'||h==='127.0.0.1'||h==='::1'||h==='[::1]'; }catch{ return false; } }
async function getMicStream(){ return await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS); }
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

function passesLangGuard(text){
  const s = String(text||'').trim();
  if (/^\d{1,6}$/.test(s)) return true; // digits ok
  return /\p{L}/u.test(s);
}
// TIGHTER quick answers: digits, single letter, yes/no, small numbers spelled 0–10
const SMALL_NUM_WORD = /^(zero|one|two|three|four|five|six|seven|eight|nine|ten)$/i;
function stripEdgePunct(s){
  // remove leading/trailing punctuation & spaces for quick-answer checks
  return String(s||'').replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu,'');
}
function isQuickAnswer(t) {
  const s = stripEdgePunct(t).trim().toLowerCase();
   if (/^\d{1,3}$/.test(s)) return true;
   if (/^\p{L}$/u.test(s)) return true;
   if (/^(yes|no|yep|nope|yeah|ok|okay)$/i.test(s)) return true;
   if (SMALL_NUM_WORD.test(s)) return true;
   return false;
 }

/* expecting window and tts coordination */
window.addEventListener('expecting:start', (e) => { const ms=Number(e?.detail?.ms||0); expectUntil = Date.now() + ms; });

window.addEventListener('expecting:stop', () => { expectUntil = 0; });

function looksLikeQuestion(txt){ const s=String(txt||'').toLowerCase(); return s.includes('?') || /^(what|which|when|where|why|how|can you|could you|spell|say|count|find|choose|tell me|what is)\b/.test(s); }

window.addEventListener('coach:utterance', (e) => {
  lastCoachText = (e?.detail || '').toString();
  lastCoachAt   = Date.now();
  // Always extend the expect window on a fresh question (don’t rely on it being zero)
  if (looksLikeQuestion(lastCoachText)) {
    const now = Date.now();
    const target = now + 10000; // 10s default
    expectUntil = Math.max(expectUntil || 0, target);
  }
});

window.addEventListener('tts:started', () => {
  pausedByTTS = true; stop(); setMicStatus('🔈 Sunny is speaking…');
  hardMuteUntil = Number.MAX_SAFE_INTEGER;
});

window.addEventListener('tts:ended', () => {
  pausedByTTS = false; lastTtsEndedAt = Date.now();
  hardMuteUntil = lastTtsEndedAt + CFG.COOLDOWN_TTS;
  setTimeout(()=>start(), 720);
});

/* public API */
export async function start(){
  if (pausedByTTS || recording || raf) return;
  if (!navigator.mediaDevices?.getUserMedia) { toast('This browser does not support microphone capture.'); return; }
  if (!secureContextOK()) console.warn('[sr] Not a secure context; some browsers block mic outside HTTPS/localhost.');
  try{
    if (!stream) stream = await getMicStream();
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') { try{ await ctx.resume(); }catch{} }
    if (stream.getAudioTracks().some(t => t.readyState !== 'live')) stream = await getMicStream();
    if (!source) source = ctx.createMediaStreamSource(stream);
    if (!analyser) { analyser = ctx.createAnalyser(); analyser.fftSize = 1024; analyser.smoothingTimeConstant = 0.8; source.connect(analyser); }
    loop();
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
export function stop(){ if (raf) { cancelAnimationFrame(raf); raf = 0; } if (recording) { try{ mediaRec?.stop(); }catch{} recording = false; } lastVoiceTs = 0; setMicStatus('🎙️ Mic idle'); }

/* VAD loop */
function loop(){
  const buf = new Float32Array(analyser.fftSize);
  let hotFrames = 0, speechFrames = 0;
  const tick = () => {
    raf = requestAnimationFrame(tick);
    analyser.getFloatTimeDomainData(buf);
    let sum = 0; for (let i=0;i<buf.length;i++) sum += buf[i]*buf[i];
    const rms = Math.sqrt(sum / buf.length);
    if (!recording) baseline = (baseline * 0.97) + (rms * 0.03);
    const thr = Math.max(CFG.VAD_MIN_RMS, baseline * CFG.VAD_MARGIN);
    const above = rms > thr;
    const ratio = rms / thr;
    if (!pausedByTTS) setMicStatus(recording ? `🎤 Hearing ${vuBar(ratio)}` : `🎤 Listening ${vuBar(ratio)}`);
    if (!recording) {
      if (Date.now() < hardMuteUntil) return;
      hotFrames = above ? (hotFrames + 1) : 0;
      if (hotFrames >= CFG.OPEN_HOT_FRAMES) { speechFrames = 0; openGate(); hotFrames = 0; }
    } else {
      if (above) { speechFrames++; lastVoiceTs = 0; }
      else {
        if (!lastVoiceTs) lastVoiceTs = Date.now();
        if (Date.now() - lastVoiceTs > CFG.VAD_RECENT_MS) closeGate(speechFrames >= CFG.MIN_SPEECH_FRAMES);
        if (recordStartedAt && (Date.now() - recordStartedAt) > CFG.MAX_UTTER_MS) closeGate(true);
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
    chunks = [];
    mediaRec = new MediaRecorder(stream, { mimeType: pickMime() });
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
function pickMime(){ const cand=['audio/webm;codecs=opus','audio/webm','audio/mp4;codecs=mp4a.40.2','audio/ogg']; for (const m of cand) if (MediaRecorder.isTypeSupported?.(m)) return m; return ''; }

/* Recorder → /transcribe */
async function onRecordingStop(){
  if (Date.now() < hardMuteUntil) { chunks = []; setStatus('🎤 Listening'); return; }
  if (!chunks.length || !lastTakeSpeechy) { chunks = []; lastTakeSpeechy = true; setStatus('🎤 Listening'); return; }
  if (recordStartedAt && (Date.now() - recordStartedAt) < MIN_UTTER_MS) { chunks = []; setStatus('🎤 Listening'); return; }
  if (!mediaRec || transcribing) { chunks = []; setStatus('🎤 Listening'); return; }

  const blob = new Blob(chunks, { type: chunks[0]?.type || 'audio/webm' });
  chunks = [];
  transcribing = true;

  try{
    const st = getState();
    const lang = (st.currentLang || st.profileLang || 'en-US');
    const fd = new FormData(); fd.append('file', blob, 'speech.webm');

    if (window.DEBUG_SR) console.debug('[sr] → /transcribe', { size: blob.size, lang });
    const res  = await fetch(`/transcribe?lang=${encodeURIComponent(lang)}`, { method: 'POST', body: fd });
    const data = await res.json().catch(()=>({}));
    const text = (data?.text || '').trim();
    const clean = stripEdgePunct(text);
    if (window.DEBUG_SR) console.debug('[sr] ← /transcribe', { text });

    const inExpect      = expectUntil && (Date.now() < expectUntil);
    const sinceAsk      = Date.now() - (lastCoachAt || 0);
    const quickAfterAsk = (sinceAsk > 250 && sinceAsk < 12000);
    const quickAfterTTS = (Date.now() - lastTtsEndedAt) <= CFG.QUICK_AFTER_TTS_MS;

    // Echo guard
    if (Date.now() - lastCoachAt < CFG.ECHO_WINDOW_MS) {
      const coach = (lastCoachText || getState()?.lastCoach || '').toString().trim();
      if (coach && looksLikeEcho(text, coach)) {
        setMicStatus('🛡️ Ignored (echo)'); if (window.DEBUG_SR) console.debug('[sr] reject: echo'); transcribing=false; return;
      }
    }

    // Fast path: quick answers (tight)
    if (clean && isQuickAnswer(clean) && (inExpect || quickAfterAsk || quickAfterTTS)) {
      const preview = text.length > 60 ? (text.slice(0,57)+'…') : text;  
      setMicStatus(`👂 Heard: “${preview}”`);
      if (window.DEBUG_SR) console.debug('[sr] accept: quick-answer', { inExpect, quickAfterAsk, quickAfterTTS });
      window.dispatchEvent(new CustomEvent('speech:final', { detail: text }));
      transcribing=false; return;
    }

    // Standard guards
    if (!clean || looksLikeNoiseText(clean)) { setMicStatus('🎤 Listening'); if (window.DEBUG_SR) console.debug('[sr] reject: noise/empty'); transcribing=false; return; }
    if (!passesLangGuard(clean))            { setMicStatus('🎤 Listening'); if (window.DEBUG_SR) console.debug('[sr] reject: lang-guard'); transcribing=false; return; }

    // Expecting gate for longer utterances (allow if quick-after-TTS)
    if (!(inExpect || quickAfterTTS)) {
      if (!(quickAfterAsk && isQuickAnswer(clean))) {
        const sample = text.length > 40 ? (text.slice(0,37)+'…') : text;
        setMicStatus(`🛡️ Ignored (not expecting): “${sample}”`);
        if (window.DEBUG_SR) console.debug('[sr] reject: not-expecting', { inExpect, quickAfterAsk, quickAfterTTS });
        transcribing=false; return;
      }
    }

    // OK → dispatch
    const preview = text.length > 60 ? (text.slice(0,57)+'…') : text;
    setMicStatus(`👂 Heard: “${preview}”`);
    if (window.DEBUG_SR) console.debug('[sr] accept: normal', { inExpect, quickAfterAsk, quickAfterTTS });
    window.dispatchEvent(new CustomEvent('speech:final', { detail: text }));
  }catch(err){
    console.warn('[sr] transcribe error', err);
    setStatus('⚠️ Speech-to-text offline — check server');
  }finally{
    transcribing = false;
  }
}

/* Debug helper */
export function __forceStartForDebug(){ start().catch(()=>{}); }
