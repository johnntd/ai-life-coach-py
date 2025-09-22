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
const USE_MINI_MODEL = true; // flip to false when ready for full gpt-4o-realtime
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
  bumpIdleTimer();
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
      bumpIdleTimer();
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
  bumpIdleTimer();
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
}

    // ---------------- USER: input_audio_buffer.* (NEW family) ----------------
    // Start of a new user input buffer
    if (msg.type === 'input_audio_buffer.added' || msg.type === 'input_audio_buffer.started') {
      userSttBuf = '';
      return;
    }

// VAD-only family you are actually receiving (from your logs)
if (msg.type === 'input_audio_buffer.speech_started') {
  userSttBuf = ''; // reset our (unused) server transcript buffer
  __startLocalSTTWhenTTSIdle(4000); // <-- wait for TTS to go idle, then start
  return;
}

if (msg.type === 'input_audio_buffer.speech_stopped') {
  __stopLocalSTT(); // onend will emit emitUserFinal if anything was recognized
  return;
}

if (msg.type === 'input_audio_buffer.committed') {
  // No-op for local STT; kept for completeness
  return;
}

    // Transcription deltas (various naming across builds)
    if (
      msg.type === 'input_audio_buffer.transcription.delta' ||
      msg.type === 'input_audio_buffer.audio_transcription.delta' ||
      msg.type === 'input_audio_buffer.speech_transcription.delta'
    ) {
      const piece = pickText(msg) || pickText(msg.delta);
      if (piece) userSttBuf += piece;
      return;
    }

    // Transcription completed (various naming across builds)
    if (
      msg.type === 'input_audio_buffer.transcription.completed' ||
      msg.type === 'input_audio_buffer.audio_transcription.completed' ||
      msg.type === 'input_audio_buffer.speech_transcription.completed'
    ) {
      const finalText = (msg.transcript && String(msg.transcript).trim()) ||
                        (msg.text && String(msg.text).trim()) ||
                        userSttBuf.trim();
      if (finalText) emitUserFinal(finalText);
      userSttBuf = '';
      return;
    }

    // ------- RT engine transcript completions (conversation-scoped) -------
if (
  msg.type === 'conversation.item.input_audio_transcription.completed' ||
  msg.type === 'conversation.item.audio_transcription.completed' ||
  msg.type === 'conversation.item.transcription.completed'
) {
  const t = String(msg.transcript || msg.text || '').trim();
  if (t) emitUserFinal(t);
  return;
}

// Some builds send assistant text as a conversation item
if (msg.type === 'conversation.item.completed' && msg.item && msg.item.role === 'assistant') {
  // Only emit here if we didn't already stream text or audio transcript
  if (!assistantBuf && !assistantTranscriptBuf) {
    const content = Array.isArray(msg.item.content) ? msg.item.content : [];
    const node = content.find(c => c && ((c.type === 'output_text') || (c.type === 'text')));
    emitAssistantFinal(node?.text, msg.item?.id);
  }
  return;
}


    // Older / legacy user transcript packets
    if (msg.type === 'audio_transcript.done' && msg.text) {
      const t = String(msg.text || '').trim();
      if (t) emitUserFinal(t);
      return;
    }
    if ((msg.type === 'input_text.done' || msg.type === 'response.input_text.done') && msg.text) {
      const t = String(msg.text || '').trim();
      if (t) emitUserFinal(t);
      return;
    }
    // Conversation item with role:user and input_text content
    if (msg.type === 'conversation.item.completed' && msg.item && msg.item.role === 'user') {
      const content = Array.isArray(msg.item.content) ? msg.item.content : [];
      const inputText = content.find(c => c && (c.type === 'input_text' || c.type === 'text'));
      const t = String(inputText?.text || '').trim();
      if (t) emitUserFinal(t);
      return;
    }
    bumpIdleTimer();
    // Optional: uncomment to log first unknown input/response shapes
    if (g.__RT_DEBUG) console.debug('[sr][DC] unknown:', msg.type); // no payload spam by default
  };
}

  function buildInstructions(basePrompt, opts) {
    const name = (opts?.name || '').trim();
    const age  = Number.isFinite(+opts?.age) ? +opts.age : 18;
    const lang = (opts?.lang || 'en-US').trim();

    const greet = name ? `Greet the user by first name: ${name}.` : `Greet the user warmly.`;
    const ageLine =
      age < 13 ? `Start a short, age-appropriate adaptive assessment immediately (≈3 minutes).`
      : age < 18 ? `Offer help on schoolwork and a quick check of strengths.`
      : `Ask what they'd like to accomplish first and proceed efficiently.`;

    return [
      basePrompt,
      '',
      `SESSION CONTEXT`,
      `- Language: ${lang}`,
      `- ${greet}`,
      `- ${ageLine}`,
      `- Speak first, then board; keep board concise.`,
    ].join('\n');
  }  

  function buildKickoff(opts) {
    const name = (opts?.name || '').trim();
    const age  = Number.isFinite(+opts?.age) ? +opts.age : 18;
    if (age < 13) {
      return name
        ? `Hello, ${name}! Let's start with something fun: what sound does the letter "B" make?`
        : `Hello! Let's start with something fun: what sound does the letter "B" make?`;
    }
    if (age < 18) {
      return name
        ? `Hi ${name}! What's one homework task you want help with today?`
        : `Hi! What's one homework task you want help with today?`;
    }
    return name
      ? `Hi ${name}! What would you like to work on first today?`
      : `Hi! What would you like to work on first today?`;
  }

async function ensureSession(_dc) {
  const coachPrompt = await loadCoachPrompt();
  const instr = buildInstructions(coachPrompt, SR._opts);

  // Session update can be sent multiple times safely
  send({
    type: 'session.update',
    session: {
      instructions: instr,
      turn_detection: {
        type: 'server_vad',
        threshold: 0.75,
        prefix_padding_ms: 250,
        silence_duration_ms: 1100
      },
      input_audio_transcription: {
        model: 'gpt-4o-transcribe'
      }
    }
  });

  log('session updated');

  // Kickoff MUST be sent only once per engine
  if (!SR._kickSent) {
    const kickoff = buildKickoff(SR._opts);
    send({
      type: 'response.create',
      response: {
        instructions: kickoff,
        modalities: ['audio', 'text'],
        conversation: true
      }
    });
    SR._kickSent = true;
  } else {
    // Optional trace to prove we skipped duplicate kickoff
    // console.debug('[sr] kickoff already sent; skipping');
  }
}

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

async function init(meta = {}) {
    // Hard gate: respect Voice OFF
    if (isGloballyDisabled()) { log('init: blocked (voice OFF)'); return; }
  // ---- Idempotency + in-flight guard ----
  if (SR._initPromise) return SR._initPromise;
  if (SR._active && dc && (dc.readyState === 'open' || dc.readyState === 'connecting')) {
    log('init: already active; skipping');
    return;
  }

  enabled = true;
  const defaultModel = USE_MINI_MODEL ? 'gpt-4o-mini-realtime-preview-2024-12-17' : 'gpt-4o-realtime-preview-2024-12-17';

  SR._initPromise = (async () => {
    SR._opts = {
      name : (meta.name || '').trim(),
      age  : Number.isFinite(+meta.age) ? +meta.age : 18,
      lang : (meta.lang || 'en-US').trim(),
      model: meta.model ||defaultModel ,
      voice: meta.voice || 'alloy'
    };

    // reset per-engine flags
    SR._active   = false;
    SR._kickSent = false;

    // 1) Ephemeral key
    const tokRes = await fetch('/rt/ephemeral', { method: 'POST' });
    if (!tokRes.ok) throw new Error('Failed to get ephemeral token');
    const tok = await tokRes.json();
    const clientSecret =
      (tok && tok.client_secret && (tok.client_secret.value || tok.client_secret)) ||
      tok?.value || tok?.secret || tok?.token;
    if (!clientSecret || typeof clientSecret !== 'string') {
      throw new Error('Ephemeral token missing/invalid');
    }

    // 2) Peer + DataChannel
    const peers = makePeer();
    pc = peers.pc; dc = peers.dc;

    // 3) Mic first (ensure single audio m-line in offer)
    micStream = await getMicStream();
    micStream.getTracks().forEach(t => pc.addTrack(t, micStream));

    // 4) Offer → Answer
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    const baseUrl = 'https://api.openai.com/v1/realtime';
    const model = SR._opts.model;
    const url = `${baseUrl}?model=${encodeURIComponent(model)}&voice=${encodeURIComponent(SR._opts.voice)}`;

    const sdpRes = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${clientSecret}`,
        'OpenAI-Beta': 'realtime=v1',
        'Content-Type': 'application/sdp',
        'Accept': 'application/sdp'
      },
      body: offer.sdp
    });

    const answerText = await sdpRes.text();
    if (!sdpRes.ok) {
      const preview = (answerText || '').slice(0, 200);
      throw new Error(`SDP negotiation failed (${sdpRes.status}): ${preview}`);
    }
    if (!/^v=0/m.test(answerText)) {
      const preview = (answerText || '').slice(0, 120);
      throw new Error(`Unexpected answer (not SDP). Preview: ${preview}`);
    }

    await pc.setRemoteDescription({ type: 'answer', sdp: answerText });

    // 5) Inbound event wiring (already guarded against double-wiring)
    wireInboundEvents();

    // Mark active only after signaling is complete
    SR._active = true;
    enabled = true;
    // ---- idle auto-close guard ----
    if (SR._idleTimer) clearTimeout(SR._idleTimer);
    SR._idleTimer = setTimeout(() => {
      console.debug('[sr] idle timeout → auto-closing RT session');
      try { SR.close(); } catch (e) { console.warn('[sr] auto-close failed', e); }
    }, 5 * 60 * 1000); // 5 min idle

    log('loaded');
    bumpIdleTimer();
  })();

  try {
    await SR._initPromise;
  } finally {
    SR._initPromise = null;
  }
}

  async function close() {
    try {
      if (SR._idleTimer) { clearTimeout(SR._idleTimer); SR._idleTimer = null; }
      SR._active = false;                    // <— ensure future init() doesn’t think we’re still active
      enabled = false;
      try { if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; } } catch {}
      if (dc) { try { dc.close(); } catch {} dc = null; }
      if (pc) { try { pc.close(); } catch {} pc = null; }
      if (micStream) {
        micStream.getTracks()?.forEach(t => { try { t.stop(); } catch {} });
        micStream = null;
      }
      try { wireInboundEvents._wiredDC = null; } catch {}  // <— allow a brand-new DataChannel to be wired next time
    // Ensure remote audio stops immediately and cannot “leak”
      try {
        const el = document.getElementById('realtimeAudio');
        if (el) {
          try { el.pause?.(); } catch {}
          try { el.srcObject = null; } catch {}
          // do NOT remove the element; controller/layout may rely on it existing
        }
      } catch {}
    } catch (e) {
      warn('close failed', e);
    }
  }

  function bumpIdleTimer() {
  if (SR._idleTimer) clearTimeout(SR._idleTimer);
  SR._idleTimer = setTimeout(() => {
    console.debug('[sr] idle timeout → auto-closing RT session');
    try { SR.close(); } catch (e) { console.warn('[sr] auto-close failed', e); }
  }, 5 * 60 * 1000);
  }
  
  const SR = g.SR || {};
  SR.init = init;
  SR.close = close;
  SR.on = on;
  SR.off = off;
  SR._opts = SR._opts || {};
  // Legacy aliases (safe, additive)
  SR.start = init;
  SR.stop  = close;

SR.sendText = function sendTextToRT(text) {
  try {
    // Respect Voice OFF / disabled state
    if (isGloballyDisabled() || !enabled) return false;
    // Resolve the *actual* open DataChannel
    const chan = (typeof dc !== 'undefined' && dc) || (window && window.__rtcDC);
    if (!chan || chan.readyState !== 'open') return false;

    const t = String(text || '').trim();
    if (!t) return false;
    // 1) Add the text to the conversation
    chan.send(JSON.stringify({ type: 'input_text', text: t }));

    // 2) Ask the model to respond (text + audio) in the same conversation
    chan.send(JSON.stringify({
      type: 'response.create',
      response: { modalities: ['audio', 'text'] }
    }));
    bumpIdleTimer();
    return true;
  } catch (e) {
    try { console.warn('[sr] sendText failed', e); } catch {}
    return false;
  }
};

// Export to global
  g.SR = SR;

  log('loaded');
})();

