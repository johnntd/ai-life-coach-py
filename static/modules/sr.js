// static/modules/sr.js  (VAD + EchoGuard, duplex-safe)
import { getState, set } from 'state';
import { toast } from 'ui';

// ---- Config knobs (yours, tuned) ----
// ---- Config knobs ----
const CFG = {
  VAD_MIN_RMS    : 0.012,  // ↓ from 0.020
  VAD_MARGIN     : 2.2,    // ↓ from 2.8
  VAD_RECENT_MS  : 900,    // ↓ a bit
  IOS_RECORD_MS  : 2800,
  ECHO_WINDOW_MS : 8000,
  LOOP_HZ        : 30,
  COOLDOWN_TTS   : 700,
  OPEN_HOT_FRAMES: 1,      // ↓ from 4 (open gate sooner)
  MIN_SPEECH_FRAMES: 3     // ↓ from 10 (require fewer “hot” frames)
};

let hardMuteUntil = 0;      // NEW: timestamp to ignore recordings until
let lastTakeSpeechy = true; // NEW: set by closeGate, read by onRecordingStop
const DEBUG = !!window.DEBUG_SR; // optional: set window.DEBUG_SR = true in DevTools
let meterEl = null;
// ---- State ----
let stream = null;
let ctx = null;
let source = null;
let analyser = null;
let raf = 0;

let recording = false;
let mediaRec = null;
let chunks = [];

let baseline = 0.006;       // moving noise floor
let lastVoiceTs = 0;
let transcribing = false;
let pausedByTTS = false;

const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
// Add at top of sr.js
function isSecureOrigin(){
  // Mic access requires https or a local origin
  return (
    location.protocol === 'https:' ||
    location.hostname === 'localhost' ||
    location.hostname === '127.0.0.1' ||
    location.hostname === '[::1]'
  );
}

// Consider HTTPS or local addresses as secure
// Treat HTTPS and common local hosts as "secure enough" for getUserMedia
function secureContextOK() {
  try {
    if (window.isSecureContext) return true;
    const h = location.hostname;
    return location.protocol === 'https:' || h === 'localhost' || h === '127.0.0.1' || h === '::1';
  } catch { return false; }
}

// Mic stream factory with sane defaults
async function getMicStream() {
  return await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: false,
      channelCount: 1,
    }
  });
}

// Echo guard context
let lastCoachAt = 0;
function ensureMeter(){
  if (!DEBUG || meterEl) return;
  meterEl = document.createElement('div');
  meterEl.style.cssText = 'position:fixed;left:12px;bottom:72px;z-index:9999;min-width:160px;background:#0b1b2a;border:1px solid #24455f;color:#cfe7ff;border-radius:8px;padding:6px 8px;font:12px/1.2 system-ui';
  meterEl.innerHTML = 'VAD <span id="m1"></span><br/><div style="height:6px;background:#11263a;border-radius:4px;overflow:hidden"><div id="bar" style="height:6px;width:0;background:#4db0ff"></div></div>';
  document.body.appendChild(meterEl);
}
function updateMeter(rms, thr){
  if (!DEBUG) return;
  ensureMeter();
  const m1 = meterEl.querySelector('#m1');
  const bar = meterEl.querySelector('#bar');
  m1.textContent = `rms=${rms.toFixed(4)} thr=${thr.toFixed(4)}`;
  bar.style.width = Math.min(100, Math.max(0, (rms/thr)*100)) + '%';
}
// If your controller dispatches the coach utterance, we’ll capture text for better echo matching
let lastCoachText = '';
window.addEventListener('coach:utterance', (e) => {
  lastCoachText = (e?.detail || '').toString();
  lastCoachAt = Date.now();
});

window.addEventListener('tts:started', () => {
  pausedByTTS = true;
  stop();                 // stop MediaRecorder immediately
  // while TTS is playing, we keep the mic "paused"
});

window.addEventListener('tts:ended', () => {
  pausedByTTS = false;
  if (getState().voiceEnabled) {
    // Always give the mic a short breather after Sunny finishes talking
    setTimeout(() => start(), CFG.COOLDOWN_TTS);   // was 0 on desktop before
  }
});

// ---- Public API ----
export async function start() {
  if (pausedByTTS) return;
  if (recording || raf) return; // already running

  // Basic environment checks
  if (!navigator.mediaDevices?.getUserMedia) {
    toast('This browser does not support getUserMedia for microphone.');
    return;
  }
  // Do NOT hard-stop on non-HTTPS; just warn (some browsers allow localhost over http)
  if (!secureContextOK()) {
    console.warn('[sr] Not a secure context; some browsers block mic outside HTTPS/localhost.');
  }

  try {
    // (Re)acquire a live stream
    if (!stream) stream = await getMicStream();

    // Create / resume audio context after a gesture
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') {
      try { await ctx.resume(); } catch {}
    }

    // Guard against ended tracks (e.g., permission changed)
    if (stream.getAudioTracks().some(t => t.readyState !== 'live')) {
      stream = await getMicStream();
    }

    // Nodes
    if (!source) source = ctx.createMediaStreamSource(stream);
    if (!analyser) {
      analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.8;
      source.connect(analyser);
    }

    // iOS: half-duplex snapshots
    if (isIOS) {
      scheduleIOSBurst();
      return;
    }

    // Desktop: full-duplex VAD loop
    loop();
  } catch (err) {
    console.warn('[sr] start error', err);
    const n = (err && err.name) || '';
    if (n === 'NotAllowedError') {
      toast('Mic permission denied. Please allow microphone access.');
    } else if (n === 'NotFoundError' || n === 'DevicesNotFoundError') {
      toast('No microphone found.');
    } else if (n === 'NotReadableError') {
      toast('Mic is in use by another application.');
    } else if (n === 'OverconstrainedError') {
      toast('Mic constraints not supported by your device.');
    } else if (n === 'AbortError' || n === 'SecurityError') {
      toast('Mic start aborted. Check site permissions & https.');
    } else {
      toast('Mic unavailable. Check browser permissions.');
    }
  }
}

export function stop() {
  if (raf) {
    cancelAnimationFrame(raf);
    raf = 0;
  }
  if (recording) {
    try { mediaRec?.stop(); } catch {}
    recording = false;
  }
  lastVoiceTs = 0;
  // keep stream/context alive for faster restart
}

// ---- Core VAD loop (desktop/full-duplex) ----
function loop() {
  const buf = new Float32Array(analyser.fftSize);
  let hotFrames = 0;
  let speechFrames = 0; // counts hot frames while recording

  const tick = () => {
    raf = requestAnimationFrame(tick);
    analyser.getFloatTimeDomainData(buf);

    // RMS
    let sum = 0;
    for (let i=0;i<buf.length;i++) sum += buf[i]*buf[i];
    const rms = Math.sqrt(sum / buf.length);

    // Update baseline when not recording
    if (!recording) baseline = (baseline * 0.97) + (rms * 0.03);

    const threshold = Math.max(CFG.VAD_MIN_RMS, baseline * CFG.VAD_MARGIN);
    const above = rms > threshold;

    updateMeter(rms, threshold);

    if (!recording) {
      hotFrames = above ? (hotFrames + 1) : 0;
      if (hotFrames >= CFG.OPEN_HOT_FRAMES) {
        speechFrames = 0;
        openGate(rms, threshold);
        hotFrames = 0;
      }
    } else {
      if (above) {
        speechFrames++;
        lastVoiceTs = 0;
      } else {
        if (!lastVoiceTs) lastVoiceTs = Date.now();
        if (Date.now() - lastVoiceTs > CFG.VAD_RECENT_MS) {
          const lookedLikeSpeech = (speechFrames >= CFG.MIN_SPEECH_FRAMES);
          closeGate(lookedLikeSpeech, rms, threshold);
        }
      }
    }
  };
  tick();
}

// ---- iOS half-duplex bursts ----
function scheduleIOSBurst() {
  if (pausedByTTS) return;
  if (Date.now() < hardMuteUntil) {
    // try again after the mute window
    const wait = Math.max(50, hardMuteUntil - Date.now() + 50);
    setTimeout(scheduleIOSBurst, wait);
    return;
  }
  startMediaRecorder();
  setTimeout(() => {
    try { mediaRec?.stop(); } catch {}
    recording = false;
    if (getState().voiceEnabled && !pausedByTTS) {
      setTimeout(scheduleIOSBurst, CFG.COOLDOWN_TTS);
    }
  }, CFG.IOS_RECORD_MS);
}

// ---- Gate control ----
function openGate(rms, thr) {
  // console.debug('[sr] OPEN', rms?.toFixed?.(4), thr?.toFixed?.(4));
  if (recording) return;
  startMediaRecorder();
}

function closeGate(lookedLikeSpeech = true, rms, thr) {
  // console.debug('[sr] CLOSE', lookedLikeSpeech, rms?.toFixed?.(4), thr?.toFixed?.(4));
  if (!recording) return;
  lastTakeSpeechy = !!lookedLikeSpeech;  // <- robust flag for the *next* onstop
  try { mediaRec?.stop(); } catch {}
  recording = false;
}

function startMediaRecorder() {
  if (!stream) return;
  try {
    chunks = [];
    mediaRec = new MediaRecorder(stream, { mimeType: pickMime() });
    mediaRec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    mediaRec.onstop = onRecordingStop;
    mediaRec.start(100); // gather chunks
    recording = true;
    lastVoiceTs = 0;
  } catch (err) {
    console.warn('[sr] MediaRecorder error', err);
  }
}



function pickMime() {
  // Prefer webm/opus where available; Safari may only allow audio/mp4
  const cand = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4;codecs=mp4a.40.2',  // often required on Safari
    'audio/ogg',
  ];
  for (const m of cand) {
    if (MediaRecorder.isTypeSupported?.(m)) return m;
  }
  return '';
}
function passesLangGuard(text, langCode = 'en-US') {
  const lang = (langCode || 'en-US').split('-')[0].toLowerCase();

  // All Latin languages (en, es, fr, de, it, pt, etc.) should have Latin letters.
  const latinish = /^(en|es|fr|de|it|pt|nl|sv|da|no|fi|ro|hu|pl|cs|sk|sl|hr)$/;
  if (latinish.test(lang)) {
    const letters = (text.match(/[A-Za-z]/g) || []).length;
    const nonLatin = (text.match(/[^\x00-\x7F]/g) || []).length;
    // Require at least 2 Latin letters and keep non-ASCII low relative to letters
    return letters >= 2 && nonLatin <= Math.max(2, Math.floor(letters * 0.5));
  }

  // For non-Latin target languages, skip guard (or add specific scripts if needed)
  return true;
}
// ---- On recording finish → send to /transcribe ----
function looksLikeNoiseText(t) {
  const s = String(t || '').trim();
  if (!s) return true;
  if (s.length <= 2) return true;
  if (/^[\p{P}\p{S}\p{N}\s]+$/u.test(s)) return true;
  return false;
}
async function onRecordingStop() {
  if (!chunks.length) return;
   // If VAD decided it wasn't speechy enough, drop before STT
  if (!lastTakeSpeechy) { chunks = []; lastTakeSpeechy = true; return; }

  if (!mediaRec) { chunks = []; return; }
  if (transcribing) { chunks = []; return; }

  const blob = new Blob(chunks, { type: chunks[0]?.type || 'audio/webm' });
  chunks = [];

  transcribing = true;
  try {
    const fd = new FormData();
    fd.append('file', blob, 'speech.webm');

    const st = getState();
    const langPref = (st.currentLang || st.profileLang || 'en-US');
    const res = await fetch(`/transcribe?lang=${encodeURIComponent(langPref)}`, {
      method: 'POST',
      body: fd
    });
    const data = await res.json().catch(() => ({}));

    const text = (data?.text || '').trim();
    if (!text || looksLikeNoiseText(text)) { transcribing = false; return; }
    if (!text) { transcribing = false; return; }

    // Drop transcripts that clearly don't match selected language (lightweight)
    if (!passesLangGuard(text, langPref)) {
      transcribing = false;
      return;
    }

    // Echo guard (unchanged)
    if (Date.now() - lastCoachAt < CFG.ECHO_WINDOW_MS) {
      const coach = (lastCoachText || getState()?.lastCoach || '').toString().trim();
      if (coach && looksLikeEcho(text, coach)) {
        transcribing = false;
        return;
      }
    }

    window.dispatchEvent(new CustomEvent('speech:final', { detail: text }));
  } catch (err) {
    console.warn('[sr] transcribe error', err);
  } finally {
    transcribing = false;
  }
}

// ---- Tiny similarity check for echo guard ----
function looksLikeEcho(s, t) {
  const a = norm(s);
  const b = norm(t);
  if (!a || !b) return false;
  if (a.startsWith(b.slice(0, Math.min(16, b.length)))) return true;
  if (b.startsWith(a.slice(0, Math.min(16, a.length)))) return true;
  // Jaccard-ish on tokens
  const A = new Set(a.split(' ').slice(0, 12));
  const B = new Set(b.split(' ').slice(0, 12));
  let inter = 0;
  A.forEach(x => { if (B.has(x)) inter++; });
  const j = inter / Math.max(1, Math.min(A.size, B.size));
  return j >= 0.7;
}


function norm(s) {
  return s.normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')          // strip diacritics
    .toLowerCase()
    .replace(/[\.\,\!\?\-:;'"“”’]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}