// static/modules/sr.js
// Robust SR: Web Speech when available; quick /transcribe fallback; echo-guard; iOS half-duplex safe.
import { getState } from 'state';
import { transcribe } from 'api';

let rec;
let mediaRecorder;
let chunks = [];
let interimBuf = '';
let lastInterimAt = 0;
let finalTimer;

const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
const NO_FINAL_TIMEOUT = 1600;   // if only interim for this long, force a fallback
const FALLBACK_SLICE_MS = 180;   // MediaRecorder slice
const FALLBACK_BURST_MS = 1500;  // how long to capture for fallback
const ECHO_WINDOW = 2500;

export function start() {
  const st = getState();
  if (isIOS && (st.talking || st.cooldown)) return; // half-duplex guard

  if (initWebSpeech()) {
    try { rec.start(); } catch {}
  } else {
    // no WebSpeech: go straight to burst capture
    quickBurstAndTranscribe();
  }
}

export function stop() {
  try { rec?.stop(); } catch {}
  try { mediaRecorder?.stop(); } catch {}
  clearTimeout(finalTimer);
}

export function setLang(lang) {
  // (re)apply language immediately if recognition is active
  try {
    if (rec) {
      const wasRunning = !!rec._running;
      try { rec.stop(); } catch {}
      rec.lang = lang || 'en-US';
      if (wasRunning) rec.start();
    }
  } catch {}
}

// ---------- Web Speech ----------
function initWebSpeech() {
  if (!('webkitSpeechRecognition' in window || 'SpeechRecognition' in window)) return false;
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  rec = new SR();
  rec.lang = getState().currentLang || 'en-US';
  rec.continuous = true;
  rec.interimResults = true;

  rec.onstart = ()=> { interimBuf=''; lastInterimAt=Date.now(); rec._running = true; };
  rec.onerror = (e)=> {
    // network/no-speech → fallback
    if (e?.error === 'no-speech' || e?.error === 'network' || e?.error === 'aborted') {
      quickBurstAndTranscribe();
    }
  };
  rec.onend = ()=> {
    rec._running = false;
    // auto-restart if we’re in voiceEnabled and not talking
    if (getState().voiceEnabled && !getState().talking) {
      try { rec.start(); } catch {}
    }
  };
  rec.onresult = onResult;
  return true;
}

function onResult(e) {
  let finalText = '';
  let interimText = '';

  for (let i = e.resultIndex; i < e.results.length; i++) {
    const r = e.results[i];
    const t = (r[0] && r[0].transcript) || '';
    if (r.isFinal) finalText += t;
    else interimText += t;
  }

  if (interimText) {
    interimBuf += interimText;
    lastInterimAt = Date.now();
    window.dispatchEvent(new CustomEvent('speech:interim', { detail: sanitize(interimText) }));

    // If we're stuck with only interim for a while, do a quick fallback capture
    clearTimeout(finalTimer);
    finalTimer = setTimeout(() => {
      if (!finalText && interimBuf.trim().length > 1) {
        try { rec.stop(); } catch {}
        quickBurstAndTranscribe();
        interimBuf = '';
      }
    }, NO_FINAL_TIMEOUT);
  }

  if (finalText) {
    clearTimeout(finalTimer);
    interimBuf = '';
    const txt = sanitize(finalText);
    if (!echoGuard(txt)) {
      window.dispatchEvent(new CustomEvent('speech:final', { detail: txt }));
    }
  }
}

// ---------- Quick fallback recording ----------
function quickBurstAndTranscribe() {
  navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      sampleRate: 48000,
      noiseSuppression: true,
      echoCancellation: true,
      autoGainControl: true
    }
  }).then(stream => {
    chunks = [];
    mediaRecorder = new MediaRecorder(stream, { mimeType: 'audio/webm' });
    mediaRecorder.ondataavailable = e => { if (e.data?.size) chunks.push(e.data); };
    mediaRecorder.onstop = async () => {
      stream.getTracks().forEach(t => t.stop());
      if (!chunks.length) return;

      const blob = new Blob(chunks, { type: 'audio/webm' });
      chunks = [];
      try {
        const out = await transcribe(blob);
        const txt = sanitize(out?.text || '');
        // ONLY update SR language if interpreter mode
        const st = getState();
        if (st.mode === 'interpreter' && out?.lang && out.lang !== st.currentLang) {
          try { set({ currentLang: out.lang }); setLang(out.lang); } catch {}
    }
        if (txt && !echoGuard(txt)) {
          window.dispatchEvent(new CustomEvent('speech:final', { detail: txt }));
        }
      } catch (err) {
        console.error('[sr] transcribe error', err);
      }
    };
    mediaRecorder.start(FALLBACK_SLICE_MS);
    setTimeout(()=> { try { mediaRecorder.stop(); } catch {} }, FALLBACK_BURST_MS);
  }).catch(err => console.error('[sr] getUserMedia error', err));
}

// ---------- Utils ----------
function sanitize(s) { return (s || '').replace(/\s+/g, ' ').trim(); }

function echoGuard(text) {
  const st = getState();
  if (!st.lastCoach) return false;
  const now = Date.now();
  const lastAt = st._lastCoachAt || 0;
  if (now - lastAt < ECHO_WINDOW) {
    const a = norm(text), b = norm(st.lastCoach);
    if (a === b || a.includes(b) || b.includes(a)) return true;
  }
  return false;
}
function norm(s) { return (s || '').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').trim(); }
