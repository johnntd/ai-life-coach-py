// /static/modules/sr.js  (v24)
import { getState, set } from 'state';
import { transcribe } from 'api';
import { appendBubble, toast } from 'ui';

const CFG = {
  SILENCE_HOLD_MS : 600,      // not used directly by Web Speech, but you can apply for debouncing if you want
  VAD_MIN_RMS     : 0.015,    // absolute floor (fallback)
  VAD_MARGIN      : 1.8,      // dynamic threshold = noiseFloor * margin
  VAD_RECENT_MS   : 1200,     // must have voice within this window to accept text
  IOS_RECORD_MS   : 2800      // iOS capture window before we /transcribe
};

let rec;                    // Web Speech recognizer
let audioCtx, analyser;     // WebAudio monitor
let monitorStream;          // getUserMedia stream for VAD
let mediaRecorder;          // iOS recorder
let chunks = [];

let noiseFloor = 0.01;      // calibrated at runtime
let vadOn = false;
let lastVoiceMs = 0;

/* ---------------- Public API ---------------- */
export function start() {
  const st = getState();
  try {
    ensureMonitor();
    if (!isIOS()) {
      if (!rec) {
        const Ctor = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!Ctor) { console.warn('[sr] Web Speech not available'); return; }
        rec = new Ctor();
        rec.interimResults = true;
        rec.continuous = true;
        rec.onresult = onResult;
        rec.onerror  = e => console.debug('[sr] error', e.error);
        rec.onend    = () => {}; // keep simple; app restarts when TTS ends
      }
      rec.lang = st.currentLang || st.profileLang || 'en-US';
      rec.start();
    } else {
      beginRecord(); // iOS half-duplex path
    }
  } catch (e) {
    console.warn('[sr] start failed', e);
  }
}

export function stop() {
  try { rec && rec.stop(); } catch {}
  stopRecord();
}

/* ---------------- VAD monitor ---------------- */
async function ensureMonitor() {
  if (monitorStream) return;
  try {
    monitorStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const src = audioCtx.createMediaStreamSource(monitorStream);
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 2048;
    src.connect(analyser);
    calibrateNoiseFloor();     // fire-and-forget
    requestAnimationFrame(monitorLoop);
  } catch (e) {
    console.warn('[sr] VAD monitor failed; SR will work but be noisier', e);
  }
}

function monitorLoop() {
  if (!analyser) return;
  const data = new Uint8Array(analyser.fftSize);
  analyser.getByteTimeDomainData(data);
  let sum = 0;
  for (let i = 0; i < data.length; i++) {
    const v = (data[i] - 128) / 128;
    sum += v * v;
  }
  const rms = Math.sqrt(sum / data.length);
  const threshold = Math.max(CFG.VAD_MIN_RMS, noiseFloor * CFG.VAD_MARGIN);
  vadOn = rms > threshold;
  if (vadOn) lastVoiceMs = Date.now();
  requestAnimationFrame(monitorLoop);
}

async function calibrateNoiseFloor(ms = 500) {
  if (!analyser) return;
  try {
    const samples = [];
    const t0 = performance.now();
    while (performance.now() - t0 < ms) {
      const data = new Uint8Array(analyser.fftSize);
      analyser.getByteTimeDomainData(data);
      let s = 0;
      for (let i = 0; i < data.length; i++) { const v = (data[i] - 128) / 128; s += v * v; }
      samples.push(Math.sqrt(s / data.length));
      await sleep(50);
    }
    samples.sort((a,b)=>a-b);
    noiseFloor = samples[Math.floor(samples.length * 0.5)] || noiseFloor; // median
    console.log('[sr] noiseFloor=', noiseFloor.toFixed(4), 'threshold≈', (Math.max(CFG.VAD_MIN_RMS, noiseFloor*CFG.VAD_MARGIN)).toFixed(4));
  } catch {}
}

/* ---------------- Desktop: Web Speech → gated final ---------------- */
function onResult(e) {
  let finalTxt = '';
  for (const r of e.results) {
    if (r.isFinal) finalTxt += (r[0]?.transcript || '') + ' ';
  }
  finalTxt = finalTxt.trim();
  if (!finalTxt) return;

  const voicedRecently = (Date.now() - lastVoiceMs) < CFG.VAD_RECENT_MS;
  if (!voicedRecently || !looksLikeSpeech(finalTxt)) {
    console.debug('[sr] drop (likely noise):', JSON.stringify(finalTxt));
    return;
  }
  window.dispatchEvent(new CustomEvent('speech:final', { detail: finalTxt }));
}

/* ---------------- iOS: short record → /transcribe (skip if no VAD) ---------------- */
async function beginRecord() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    chunks = [];
    mediaRecorder = new MediaRecorder(stream, { mimeType: 'audio/webm' });
    mediaRecorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    mediaRecorder.onstop = async () => {
      // If no voice during the window, skip transcribe entirely
      if ((Date.now() - lastVoiceMs) > CFG.VAD_RECENT_MS) {
        console.debug('[sr] iOS skip: no recent VAD');
        stream.getTracks().forEach(t=>t.stop());
        return;
      }
      const blob = new Blob(chunks, { type: 'audio/webm' });
      let out;
      try { out = await transcribe(blob); } catch { out = { ok:false }; }

      const st = getState();
      if (st.mode === 'interpreter' && out && out.lang && out.lang !== st.currentLang) {
        set({ currentLang: out.lang });
      }
      const txt = (out?.text || '').trim();
      if (looksLikeSpeech(txt)) {
        window.dispatchEvent(new CustomEvent('speech:final', { detail: txt }));
      } else {
        console.debug('[sr] iOS drop (likely noise):', JSON.stringify(txt));
      }
      stream.getTracks().forEach(t=>t.stop());
    };
    mediaRecorder.start();
    setTimeout(() => { try { mediaRecorder.stop(); } catch {} }, CFG.IOS_RECORD_MS);
  } catch (e) {
    console.warn('[sr] iOS beginRecord failed', e);
  }
}

function stopRecord() {
  try { mediaRecorder && mediaRecorder.state !== 'inactive' && mediaRecorder.stop(); } catch {}
}

/* ---------------- Helpers ---------------- */
function looksLikeSpeech(s) {
  const txt = String(s || '').trim();

  // Too short or just punctuation?
  if (txt.length < 2) return false;
  if (/^[\W_]+$/.test(txt)) return false;

  // Only digits? (often false positives)
  if (/^\d+$/.test(txt)) return false;

  // Repeated short tokens like "uh uh uh uh"
  if (/^(\w{1,2})(\s+\1){3,}$/i.test(txt)) return false;

  return true;
}
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent);
const sleep = (ms)=> new Promise(r=>setTimeout(r, ms));
