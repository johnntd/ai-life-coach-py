// /static/modules/tts.js  — robust TTS (unlock + retries + diagnostics)
import { els } from 'ui';
import { set } from 'state';

function audioEl() { return document.getElementById('ttsAudio'); }
const audioGetter = () => audioEl() || els.ttsAudio;
Object.defineProperty(globalThis, '_ttsAudio', { get: audioGetter }); // dev aid
const audio = audioGetter(); // keep current references working
// Diagnostics helper
const log = (...a) => console.debug('[tts]', ...a);

let unlocked   = false;
let playing    = false;
let queue      = [];
let currentUrl = null;

function fireStarted(){ set({ talking:true });  window.dispatchEvent(new Event('tts:started')); }
function fireEnded(){   set({ talking:false }); window.dispatchEvent(new Event('tts:ended'));  }
function revoke(url){   try{ if(url && url.startsWith('blob:')) URL.revokeObjectURL(url); }catch{} }

// in tts.js
export async function unlock(){
  if (unlocked || !audio) return;
  primeAudioEl();
  try {
    // prefer silent unlock
    let res = await fetch('/tts', {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ unlock: true })
    });

    // fallback if server didn't implement unlock yet
    if (!res.ok) {
      res = await fetch('/tts', {
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ text:' ', voice:'alloy' })
      });
    }

    const blob = await res.blob();
    const url  = URL.createObjectURL(blob);
    audio.src  = url;
    try { await audio.play(); } catch {}
    try { URL.revokeObjectURL(url); } catch {}
  } finally {
    unlocked = true;
  }
}

// Cancel everything
export function cancel(){
  try { audio?.pause(); } catch {}
  try { if (audio) audio.currentTime = 0; } catch {}
  revoke(currentUrl); currentUrl = null;
  playing = false; queue.length = 0;
  fireEnded();
}

// Public speak()
export async function speak(text, voice='alloy'){
  if (!text || !audio){ fireEnded(); return; }
   const v = voice || getState().ttsVoice || 'alloy';
   queue.push({ text, voice: v });
  if (!playing) process();
}

// Internal: fetch then play with retries
async function process(){
  if (playing) return;
  const item = queue.shift();
  if (!item) return;
  playing = true;

  // Reset element
  revoke(currentUrl); currentUrl = null;
  try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch {}

  try {
    const res  = await fetch('/tts', {
      method:'POST',
      headers:{ 'Content-Type':'application/json' },
      body: JSON.stringify({ text:item.text, voice:item.voice })
    });
    const blob = await res.blob();

    // Accept ANY non-empty blob (wav or mp3). No more size threshold problems.
    if (!blob || blob.size === 0){
      log('empty blob, skipping');
      playing = false; fireEnded(); return process();
    }

    currentUrl  = URL.createObjectURL(blob);
    audio.src   = currentUrl;

    // Wire events
    audio.onended = () => {
      log('ended');
      revoke(currentUrl); currentUrl=null; playing=false; fireEnded(); process();
    };
    audio.onerror = (e) => {
      log('audio error', e);
      revoke(currentUrl); currentUrl=null; playing=false; fireEnded(); process();
    };

    // Try up to 3 times in case autoplay blocks the first attempt
    fireStarted();
    let ok = false;
    for (let i=0; i<3; i++){
      try {
        await audio.play();
        ok = true;
        log('play ok (try', i+1, ')');
        break;
      } catch (err) {
        log('play blocked (try', i+1, ')', err?.name||err);
        // Try nudging the element, then retry shortly after
        try { await audio.pause(); } catch {}
        try { audio.load(); } catch {}
        await wait(160 + i*120);
      }
    }
    if (!ok) {
      // Give up gracefully so the app continues
      log('play failed after retries');
      audio.onerror?.();
    }
  } catch (e){
    log('fetch/play error', e);
    playing=false; fireEnded(); process();
  }
}

function wait(ms){ return new Promise(r=>setTimeout(r, ms)); }