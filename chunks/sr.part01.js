=== sr.js PART 1/2 ===
/* static/modules/sr.js (v52)
 *
 * Realtime WebRTC client for Sunny (AI Life Coach).
 * ---------------------------------------------------------------------------
 * ✅ DO NOT RENAME exported names:
 *    - window.SR.init(meta)
 *    - window.SR.on(type, handler) / window.SR.off(type, handler)
 *    - (optionally) window.SR.close()
 *
 * ✅ PURPOSE & PROMPT DISCIPLINE (do not drift):
 *    - We always load prompts/coach_system_prompt.md and push it to the
 *      Realtime session via session.update. This keeps Sunny’s role, rules,
 *      and assessment/teaching cycle consistent across chat and realtime.
 *    - We greet the learner by FIRST NAME and immediately start a short,
 *      age-appropriate assessment/lesson (voice-first, then board).
 *
 * ✅ RENDER ORDER INVARIANT (controller.js relies on this):
 *    - SR emits 'assistant-final' when the model finishes a line.
 *    - Controller renders bubble → TTS → asks server /chat to derive board.
 *
 * ✅ This file speaks directly to api.openai.com using an ephemeral key from
 *    /rt/ephemeral (minted by your FastAPI backend).
 * ---------------------------------------------------------------------------
 */

let enabled = false;             // true while voice mode ON
let reconnectTimer = null;       // any pending re-open timer
const isDisabled = () => (window.__rtDisabled === true || enabled === false);
const isGloballyDisabled = () => window.__rtDisabled === true;
(function () {
  const g = (typeof window !== 'undefined') ? window : self;
  const LOG = '[sr]';
  const log  = (...a) => console.log(LOG, ...a);
  const warn = (...a) => console.warn(LOG, ...a);
  const error= (...a) => console.error(LOG, ...a);

  // -------------------------------------------------------------------------
  // Prompt handling — always try the official path first; fall back safely.
  // -------------------------------------------------------------------------
  const COACH_PROMPT_URLS = [
    '/prompts/coach_system_prompt.md',
    '/coach_system_prompt.md',
    '/static/prompts/coach_system_prompt.md'
  ];

  const EMBEDDED_COACH_PROMPT = `
ROLE
You are “Sunny,” a warm, adaptive life/study coach. Greet the learner by FIRST NAME when known.
Use the Study Board and Drawing Board for visuals and tracing. Keep turns short and interactive.

ASSESSMENT & TEACHING (age-aware)
- Child (<13): 3-minute adaptive check across reading, writing/phonics, math, logic, science, social.
  Use drawing/spelling on the board; one small step at a time; frequent praise.
- Teen (13–17): Tutor for school subjects, writing, programming, languages, social skills.
- Adult (18+): Direct, practical; prioritize goals and tasks.

ONE ENGINE RULES (Realtime Session)
1) Generate all assistant turns inside this realtime session.
2) Speak first, then board (chat bubble/audio → board update).
3) Prefer visuals on the board; don’t duplicate long prose there.
4) If expecting a specific user answer, ask clearly and wait.
5) Include daily second-language practice.

STUDY BOARD
- For spelling: place a big word + drawpad id "spell:WORD".
- For writing/trace: drawpad id "write:WORD".
- Accept drawing events with ids starting scratch:, draw:, write:, trace: and respond.

GREETING & KICKOFF
- Greet by FIRST NAME and immediately start an age-appropriate assessment or lesson.
- Friendly, short, and interactive.

OUTPUT STYLE
- Stay in the session language.
- One step at a time; end with a question to continue.
`.trim();

  async function loadCoachPrompt() {
    for (const url of COACH_PROMPT_URLS) {
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (res.ok) {
          const txt = await res.text();
          if (txt && txt.trim().length > 0) return txt;
        }
      } catch (_) { /* try next */ }
    }
    warn('coach_system_prompt.md fetch failed; using embedded fallback');
    return EMBEDDED_COACH_PROMPT;
  }

  // -------------------------------------------------------------------------
  // Tiny event hub — controller listens for 'assistant-final'
  // -------------------------------------------------------------------------
  const listeners = new Map(); // event -> Set(handler)
  function on(ev, fn) {
    if (!listeners.has(ev)) listeners.set(ev, new Set());
    listeners.get(ev).add(fn);
  }
  function off(ev, fn) {
    listeners.get(ev)?.delete(fn);
  }
  function emit(ev, detail) {
    listeners.get(ev)?.forEach(fn => {
      try { fn(detail); } catch (e) { error('listener error', e); }
    });
  }

  // -------------------------------------------------------------------------
  // WebRTC core
  // -------------------------------------------------------------------------
  let pc = null;
  let dc = null;
  let micStream = null;
  let textBuf = '';
let __rtUnlockInstalled = false;
function __installRealtimeAudioUnlock() {
  if (__rtUnlockInstalled) return;
  __rtUnlockInstalled = true;

  const tryPlay = () => {
    const el = document.getElementById('realtimeAudio');
    if (!el) return;
    try { el.muted = false; } catch {}
    try { el.play?.(); } catch {}
  };

  ['pointerdown','touchstart','keydown','click'].forEach(evt =>
    window.addEventListener(evt, tryPlay, { once:true, capture:true })
  );
}
  
  function makePeer() {
    const _pc = new RTCPeerConnection({
      iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }]
    });

  const _dc = _pc.createDataChannel('oai-events');
  /*
  _dc.onopen = () => {
    if (isGloballyDisabled()) {
      try { _dc.close(); } catch {}
      return;
    }
    log('datachannel open');
    ensureSession(_dc).catch(e => warn('ensureSession failed', e));
    // Optionally: emit a local bus event if you want controller hooks
    try { emit('dc:open', {}); } catch {}
  };
  */

  _dc.onopen = () => {
  log('datachannel open');
  // If voice is globally disabled right this moment, don't close the DC.
  // We’ll let the click-to-ON flip __rtDisabled=false and then call SR.init(),
  // which will safely call ensureSession() on this already-open channel.
  if (!isGloballyDisabled()) {
    ensureSession(_dc).catch(e => warn('ensureSession failed', e));
  } else {
    console.debug('[sr] dc open while __rtDisabled=true; waiting for re-enable…');
  }
  try { emit('dc:open', {}); } catch {}
  };

    _dc.onerror = (e) => emit('error', e);

    // Remote audio from the model
    _pc.ontrack = (evt) => {
      const id = 'realtimeAudio';
      let el = g.document?.getElementById(id);
      if (!el) {
        el = g.document.createElement('audio');
        el.id = id;
        el.autoplay = true;
        el.playsInline = true;
        g.document.body.appendChild(el);
      }
      el.srcObject = evt.streams[0];
      __installRealtimeAudioUnlock();
      el.muted = false;
      try { el.play?.(); } catch {}
    };
    return { pc: _pc, dc: _dc };
  }

async function getMicStream() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: false,  // AGC can “pump” and fight the remote voice
      channelCount: 1
    },
    video: false
  });
  return stream;
}

function send(evt) {
  if (isGloballyDisabled() || !enabled) return;
  if (dc && dc.readyState === 'open') {
  try { dc.send(JSON.stringify(evt)); } catch (e) { warn('dc send failed', e); }
  }
}

function emitUserFinal(t) {
  const detail = { route: 'rtc', type: 'stt', text: t, value: t, conf: 0.95 };
  emit('speech:final', detail);
  emit('sr:user-final', detail);
  // We only need the DOM 'sr:user-final' for controller.js. Drop 'speech:final' to avoid double DOM logs.
  if (!isDisabled()) { try { window.dispatchEvent(new CustomEvent('sr:user-final', { detail })); } catch {} }
  console.debug('[sr] user-final:', t);
}

// helpers for dc.onmessage handler
// --- Local STT fallback (only used if server doesn't send transcripts) ---
const USE_LOCAL_STT_FALLBACK = false;
let __rec = null, __recActive = false, __recText = '';
const __SRCls = (typeof window !== 'undefined') && (window.SpeechRecognition || window.webkitSpeechRecognition);
let __pendingStartTimer = null, __retryCount = 0;
const __maxRetries = 2;

const __isTTSpeaking = () => {  // checks both Web Speech TTS and your own <audio> flag if you set it in tts.js
  try {
    const a = !!(window.speechSynthesis && window.speechSynthesis.speaking);
    const b = !!window.__ttsPlaying; // optional: set true/false in your tts.js on play/ended
    return a || b;
  } catch { return false; }
};

// Defer STT start until TTS is idle to avoid start() failures on early turns
function __startLocalSTTWhenTTSIdle(maxWaitMs = 4000) {
  if (!USE_LOCAL_STT_FALLBACK || !__SRCls || __recActive) return;
  const t0 = Date.now();
  const tick = () => {
    __pendingStartTimer = null;
    if (!__isTTSpeaking()) {
      __startLocalSTT();
      return;
    }
    if (Date.now() - t0 < maxWaitMs) {
      __pendingStartTimer = setTimeout(tick, 120);
    } else {
      __startLocalSTT(); // final attempt even if still speaking
    }
  };
  tick();
}

function __startLocalSTT() {
  if (!USE_LOCAL_STT_FALLBACK || !__SRCls || __recActive) return;
  try {
    __rec = new __SRCls();
    __rec.lang = (window?.Ctrl && window?.Ctrl.__lang) ? window.Ctrl.__lang : (navigator.language || 'en-US');
    __rec.interimResults = true;
    __rec.maxAlternatives = 1;
    __rec.continuous = false;
    __recText = '';
    __retryCount = 0; // <-- added

    __rec.onresult = (e) => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal && r[0] && r[0].transcript) {
          __recText = (__recText + ' ' + r[0].transcript).trim();
        }
      }
    };
    __rec.onerror = (ev) => {            // <-- added robust error handling + bounded retry
      const kind = (ev && ev.error) || 'unknown';
      console.debug('[sr][local-stt] error:', kind);
      __recActive = false;
      if (__retryCount < __maxRetries && !__isTTSpeaking()) {
        __retryCount++;
        try { __rec.start(); __recActive = true; } catch { __recActive = false; }
      }
    };
    __rec.onend = () => {
      const t = (__recText || '').trim();
      __recActive = false;
      __recText = '';
      if (t) emitUserFinal(t); // <- emits both SR and DOM (you already implemented)
    };
    __rec.start();
    __recActive = true;
    console.debug('[sr][local-stt] started');
  } catch (e) {
    console.debug('[sr][local-stt] start failed', e && e.message);
    __recActive = false;
  }
}

function __stopLocalSTT() {
  if (__pendingStartTimer) { clearTimeout(__pendingStartTimer); __pendingStartTimer = null; } // <-- cancel deferred start
  try { if (__rec && __recActive) __rec.stop(); } catch {}
}

function wireInboundEvents() {
  if (!dc) return;

  // Guard against double wiring on the same DataChannel
  if (wireInboundEvents._wiredDC === dc) return;
  wireInboundEvents._wiredDC = dc;

  // Assistant buffers (text-first + audio-first)
  let assistantBuf = '';
  let assistantTranscriptBuf = '';

  // User STT buffer (handles the new input_audio_buffer.* deltas)
  let userSttBuf = '';

  const pickText = (x) => {
    if (!x) return '';
    if (typeof x === 'string') return x;
    if (typeof x.text === 'string') return x.text;
    if (typeof x.delta === 'string') return x.delta;
    if (typeof x.transcript === 'string') return x.transcript;
    if (Array.isArray(x.content)) return x.content.map(c => c?.text || c?.content || '').join('');
    return '';
  };

  const emitAssistantFinal = (t, id) => {
    const txt = String(t || '').trim();
    if (!txt) return;
    const detail = { id: id || ('resp_' + Date.now()), text: txt };
    console.debug('[sr] assistant-final:', txt);
    emit('assistant-final', detail);
    if (!isDisabled()) { try { window.dispatchEvent(new CustomEvent('assistant-final', { detail })); } catch {} }
  };

  dc.onmessage = (m) => {
    let msg = null;
    try { msg = JSON.parse(m.data); } catch {}
    if (!msg || !msg.type) return;

    // ---------------- ASSISTANT: text-first variants ----------------
    if (msg.type === 'response.output_text.delta') {
      const piece = pickText(msg) || pickText(msg.delta);
      if (piece) assistantBuf += piece;
      return;
    }
    if (msg.type === 'response.output_text.done' || msg.type === 'response.completed') {
      let t = assistantBuf.trim();
      emitAssistantFinal(t, msg.response_id || msg.response?.id);
      assistantBuf = '';
      return;
    }

// ---------------- ASSISTANT: audio-first variants ----------------
if (msg.type === 'response.created' || msg.type === 'response.output_item.added') {
  // new assistant turn (audio path likely starting) → reset buffer
  assistantTranscriptBuf = '';
  return;
}

if (msg.type === 'response.audio_transcript.delta') {
  // incremental transcript chunks while audio is being generated/played
  const piece = pickText(msg) || pickText(msg.delta);
  if (piece) assistantTranscriptBuf += piece;
  return;
}

if (msg.type === 'response.audio_transcript.done') {
  // server provided a full transcript explicitly
  const t = (msg.transcript && String(msg.transcript).trim())
         || (msg.text && String(msg.text).trim())
         || assistantTranscriptBuf.trim();
  if (t) emitAssistantFinal(t, msg.response_id || msg.response?.id);
  assistantTranscriptBuf = '';
  return;
}

if (msg.type === 'response.audio.done') {
  // audio chunk finished; flush whatever has been buffered
  const t = assistantTranscriptBuf.trim();
  if (t) emitAssistantFinal(t, msg.response_id || msg.response?.id);
  assistantTranscriptBuf = '';
  return;
}

// Safety nets: if the item or entire response ends without an explicit audio.done,
// emit any remaining buffered transcript once.
if (
  (msg.type === 'response.output_item.done' ||
   msg.type === 'response.content_part.done' ||
   msg.type === 'response.done') &&
  assistantTranscriptBuf && assistantTranscriptBuf.trim()
) {
  const t = assistantTranscriptBuf.trim();
  if (t) emitAssistantFinal(t, msg.response_id || msg.response?.id);
  assistantTranscriptBuf = '';
  return;
}

// Some builds send assistant text as a conversation item
if (msg.type === 'conversation.item.completed' && msg.item && msg.item.role === 'assistant') {
  const content = Array.isArray(msg.item.content) ? msg.item.content : [];
  const node = content.find(c => c && ((c.type === 'output_text') || (c.type === 'text')));
  if (node?.text) emitAssistantFinal(node.text, msg.item?.id);
  return;

=== END PART 1/2 ===
