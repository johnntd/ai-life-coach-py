// static/modules/sr.js  (VAD + EchoGuard, duplex-safe)
import { getState, set } from 'state';
import { toast } from 'ui';

// ---- Config knobs (yours, tuned) ----
const CFG = {
  VAD_MIN_RMS    : 0.018,   // absolute floor (slightly higher than 0.015)
  VAD_MARGIN     : 2.4,     // multiple over baseline to open gate (was 1.8)
  VAD_RECENT_MS  : 1200,    // silence hold before closing
  IOS_RECORD_MS  : 2800,
  ECHO_WINDOW_MS : 6000,    // ignore speech similar to last coach within this window

  LOOP_HZ        : 30,      // analyser loop fps
  COOLDOWN_TTS   : 650,     // resume after TTS on iOS
};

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

// If your controller dispatches the coach utterance, we’ll capture text for better echo matching
let lastCoachText = '';
window.addEventListener('coach:utterance', (e) => {
  lastCoachText = (e?.detail || '').toString();
  lastCoachAt = Date.now();
});

// Fallback: at least timestamp the TTS start to ignore close echoes
window.addEventListener('tts:started', () => {
  lastCoachAt = Date.now();
  pausedByTTS = true;
  stop(); // hard stop to avoid picking up TTS output
});
window.addEventListener('tts:ended', () => {
  pausedByTTS = false;
  if (getState().voiceEnabled) {
    setTimeout(() => start(), isIOS ? CFG.COOLDOWN_TTS : 0);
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
  const stepMs = 1000 / CFG.LOOP_HZ;

  const tick = () => {
    raf = requestAnimationFrame(tick);
    analyser.getFloatTimeDomainData(buf);
    // RMS
    let sum = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = buf[i];
      sum += v * v;
    }
    const rms = Math.sqrt(sum / buf.length);

    // Update baseline only when not speaking
    const now = Date.now();
    if (!recording) {
      baseline = (baseline * 0.97) + (rms * 0.03);
    }

    const threshold = Math.max(CFG.VAD_MIN_RMS, baseline * CFG.VAD_MARGIN);

    if (!recording && rms > threshold) {
      openGate();
    } else if (recording) {
      // close if below threshold for long enough
      if (rms < threshold) {
        if (!lastVoiceTs) lastVoiceTs = now;
        if (now - lastVoiceTs > CFG.VAD_RECENT_MS) {
          closeGate();
        }
      } else {
        lastVoiceTs = 0;
      }
    }
  };

  tick();
}

// ---- iOS half-duplex bursts ----
function scheduleIOSBurst() {
  if (pausedByTTS) return;
  // Record a short fixed window; silence checked server-side or via STT
  startMediaRecorder();
  setTimeout(() => {
    try { mediaRec?.stop(); } catch {}
    recording = false;
    if (getState().voiceEnabled && !pausedByTTS) {
      setTimeout(scheduleIOSBurst, CFG.COOLDOWN_TTS); // gentle cadence
    }
  }, CFG.IOS_RECORD_MS);
}

// ---- Gate control ----
function openGate() {
  if (recording) return;
  startMediaRecorder();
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

function closeGate() {
  if (!recording) return;
  try { mediaRec?.stop(); } catch {}
  recording = false;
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

// ---- On recording finish → send to /transcribe ----
async function onRecordingStop() {
  recording = false;
  if (!chunks.length) return;
  if (transcribing) return; // avoid overlapping turns

  // Build blob
  const blob = new Blob(chunks, { type: chunks[0]?.type || 'audio/webm' });
  chunks = [];

  // Echo guard: if we just spoke, and transcript will likely echo, we’ll drop it after STT.
  // (We still send to server; but we’ll discard locally if similarity is high & within window.)
  transcribing = true;
  try {
    const fd = new FormData();
    fd.append('file', blob, 'speech.webm');
    const res = await fetch('/transcribe', { method: 'POST', body: fd });
    const data = await res.json().catch(()=> ({}));

    const text = (data?.text || '').trim();
    if (!text) { transcribing = false; return; }

    // Echo guard: time + content similarity (very light)
    if (Date.now() - lastCoachAt < CFG.ECHO_WINDOW_MS) {
      const coach = (lastCoachText || getState()?.lastCoach || '').toString().trim();
      if (coach && looksLikeEcho(text, coach)) {
        // drop echo
        transcribing = false;
        return;
      }
    }

    // Dispatch events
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
  return s.toLowerCase()
    .replace(/[\.\,\!\?\-:;'"“”’]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}