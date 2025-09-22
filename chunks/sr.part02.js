=== sr.js PART 2/2 ===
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

  SR._initPromise = (async () => {
    SR._opts = {
      name : (meta.name || '').trim(),
      age  : Number.isFinite(+meta.age) ? +meta.age : 18,
      lang : (meta.lang || 'en-US').trim(),
      model: meta.model || 'gpt-4o-realtime-preview-2024-12-17',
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
    log('loaded');
  })();

  try {
    await SR._initPromise;
  } finally {
    SR._initPromise = null;
  }
}

  async function close() {
    try {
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


=== END PART 2/2 ===
