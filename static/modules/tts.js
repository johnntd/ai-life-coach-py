// /static/modules/tts.js  — promise-based speak + watchdog + robust cancel (v50)
import { els } from 'ui';
import { getState } from 'state';
import { markCoach, setTalking, startCooldown } from 'state';

function audioEl() { return document.getElementById('ttsAudio'); }
const audioGetter = () => audioEl() || els.ttsAudio;
Object.defineProperty(globalThis, '_ttsAudio', { get: audioGetter }); // dev aid
let audio = audioGetter(); // refresh when needed
const log = (...a) => console.debug('[tts]', ...a);

let unlocked   = false;
let playing    = false;
let queue      = [];
let currentUrl = null;
let wdTimer    = null;
let currentItem = null; // { text, voice, resolve }

/* events */

function fireStarted(detail){ 
  window.dispatchEvent(new CustomEvent('tts:started', { detail: detail || {} })); 
}
function fireEnded(reason='ended'){   
  try { setTalking(false); } catch {}
  try { startCooldown(650); } catch {}
  window.dispatchEvent(new CustomEvent('tts:ended', { detail: { reason } }));
}
function revoke(url){ try{ if(url && url.startsWith('blob:')) URL.revokeObjectURL(url); }catch{} }

function primeAudioEl(){
  audio = audioGetter();
  if (!audio) return;
  try {
    audio.autoplay    = true;
    audio.muted       = false;
    audio.playsInline = true;
    audio.preload     = 'auto';
    audio.crossOrigin = 'anonymous';
  } catch {}
}

export async function unlock(){
  if (unlocked || !audio) return;
  primeAudioEl();
  let ok = false;
  try {
    let res = await fetch('/tts', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ unlock: true }) });
    if (!res.ok) {
      res = await fetch('/tts', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ text:' ', voice:'alloy' }) });
    }
    const blob = await res.blob();
    const url  = URL.createObjectURL(blob);
    audio = audioGetter(); if (!audio) return;
    audio.src = url;
    try { await audio.play(); ok = true; } catch {}
    try { URL.revokeObjectURL(url); } catch {}
  } finally {
    unlocked = ok; // mark unlocked only if play didn't throw
  }
}

/* Cancel everything */

export function cancel(){
  try { audio = audioGetter(); if (audio) { audio.onended = null; audio.onerror = null; audio.pause(); audio.currentTime = 0; } } catch {}
  if (currentItem?.resolve) { try { currentItem.resolve(); } catch {} }
  currentItem = null;
  revoke(currentUrl); currentUrl = null;
  playing = false; queue.length = 0;
  if (wdTimer) { clearTimeout(wdTimer); wdTimer = null; }
  fireEnded('cancel');
}

/* Public speak(): resolves when playback ENDS (or errors/cancels) */
export async function speak(text, voice='alloy'){
  // Fail-safe: never speak when Voice mode is OFF
  try {
    const st = (typeof getState === 'function') ? getState() : null;
    if (!st || !st.voiceEnabled) { fireEnded?.('voice-off'); return; }
  } catch {}

  // Tell SR what Sunny is about to say (for echo guard)
  try {
    const line = String(text || '');
    window.dispatchEvent(new CustomEvent('coach:utterance', { detail: line }));
    // NEW: also mark in state so SR echo-guard can use lastCoach/lastCoachAt
    markCoach(line);
  } catch {}

  audio = audioGetter();
  if (!text || !audio){ fireEnded('no-audio'); return; }

  const v = voice || getState().ttsVoice || 'alloy';
  let resolve;
  const done = new Promise(r => { resolve = r; });

  // enqueue
  queue.push({ text, voice: v, resolve });

  // kick the processor if idle
  if (!playing) process();

  // controller awaits this to gate expect window
  return done;
}

/* Internal: fetch then play with retries */
async function process(){
  if (playing) return;
  const item = queue.shift();
  if (!item) return;
  
  // Voice may have flipped OFF after enqueue — skip safely
  try {
    const st = (typeof getState === 'function') ? getState() : null;
    if (!st || !st.voiceEnabled) {
      playing = false;
      fireEnded?.('voice-off');
      try { item.resolve?.(); } catch {}
      currentItem = null;
      return; // do NOT recurse; allow next call to process() when voice becomes ON again
    }
  } catch {}

  playing = true;
  currentItem = item;

  // Reset element
  revoke(currentUrl); currentUrl = null;
  audio = audioGetter();
  try { audio?.pause(); audio?.removeAttribute('src'); audio?.load(); } catch {}

  try {
    const res  = await fetch('/tts', {
      method:'POST',
      headers:{ 'Content-Type':'application/json' },
      body: JSON.stringify({ text:item.text, voice:item.voice })
    });
    const blob = await res.blob();

    if (!blob || blob.size === 0){
      log('empty blob, skipping');
      playing = false; fireEnded('empty-blob'); item.resolve?.(); currentItem=null; return process();
    }

    currentUrl  = URL.createObjectURL(blob);
    audio = audioGetter();
    if (!audio) { playing=false; fireEnded('no-audio'); item.resolve?.(); currentItem=null; return process(); }
    audio.src   = currentUrl;

    const clearWd = () => { if (wdTimer) { clearTimeout(wdTimer); wdTimer = null; } };

    audio.onended = () => {
      log('ended');
      revoke(currentUrl); currentUrl=null; playing=false; fireEnded();
      try { item.resolve?.(); } catch {}
      currentItem=null; clearWd(); process();
    };
    audio.onerror = (e) => {
      log('audio error', e);
      revoke(currentUrl); currentUrl=null; playing=false; fireEnded('error');
      try { item.resolve?.(); } catch {}
      currentItem=null; clearWd(); process();
    };

    // Try up to 3 times in case autoplay blocks the first attempt
    let ok = false;
    for (let i=0; i<3; i++){
      try {
      await audio.play();
      ok = true;

    // NEW: talking begins only after a real play() success
    try { setTalking(true); } catch {}
    fireStarted({ voice: item.voice });
    log('play ok (try', i+1, ')');
    break;
    } catch (err) {
      log('play blocked (try', i+1, ')', err?.name||err);
      try { await audio.pause(); } catch {}
      try { audio.load(); } catch {}
      await wait(160 + i*120);
    }
    }
    if (!ok) {
      log('play failed after retries');
      audio.onerror?.();
      return;
    }

    // Watchdog: ensure we *always* resolve even if audio event never fires
    const words = String(item.text || '').trim().split(/\s+/).filter(Boolean).length;
    const estimateMs = Math.max(1200, Math.min(20_000, words * 450));
    wdTimer = setTimeout(() => {
      log('watchdog end fired');
      try { audio.onended?.(); } catch {}
    }, estimateMs + 800);
  } catch (e){
    log('fetch/play error', e);
    playing=false; fireEnded('fetch-play-exception');
    try { item.resolve?.(); } catch {}
    currentItem=null; process();
  }
}

function wait(ms){ return new Promise(r=>setTimeout(r, ms)); }
