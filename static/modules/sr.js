// /static/modules/sr.js — tighten quick-answer; keep grace window; clearer reasons (v153)
import { getState, set, emit } from 'state';
import { toast, setStatus } from 'ui';
import * as TTS from 'tts'; 
window.DEBUG_RTC_EVENTS = true; // or true when debugging deeply
const USE_DECODE_AGENT = true; // flip to false to fall back instantly

const CFG = {
  // Calib & margins
  VAD_MIN_RMS: 0.0038,       // was 0.0052
  VAD_MARGIN: 1.25,

  // Open/close behavior
  OPEN_HOT_FRAMES: 6,        // was 6
  MIN_SPEECH_FRAMES: 4,      // was 7
  VAD_RECENT_MS: 460,
  MAX_UTTER_MS: 6000,

  // Echo / timing windows
  ECHO_WINDOW_MS: 3200,
  COOLDOWN_TTS: 650,
  TTS_POST_HARD_MUTE_MS: 3000,
  QUICK_AFTER_TTS_MS: 5500,           // <- keep only this one (remove the split duplicate)
  DEBOUNCE_TTS_ENDED_MS: 250,
  YN_MIN_LATENCY_MS: 1000,
  ARTIFACT_WINDOW_MS: 2800,
  TS_FREE_TALK_DELAY_MS: 2000,
  COOLDOWN_AFTER_ACCEPT_MS: 900,
  EXPECT_AFTER_COACH_MS: 6500,
  EARLY_HOLD_OPEN_MS: 900,
  REOPEN_COOLDOWN_MS: 350,
  // Logging
  VAD_LOG_EVERY_N_FRAMES: 0,         // set to 0 to disable
  
  // Speechiness use/scale
  USE_SPEECHINESS: true,
  SPEECHINESS_MIN: 0.008,
  SPEECHINESS_SOFT_MIN: 0.006,        // outside expect
  SPEECHINESS_SOFT_MIN_EXPECT: 0.005, // easier while expecting
  SPEECHINESS_WEIGHT: 15,             // boosts sp in blended score
  GATE_SCORE: 1.25
};

// --- DEBUG + CFG guards (top of file) ---
window.DEBUG_SR ??= false;          // flip true only when actively debugging
const DEBUG = !!window.DEBUG_SR;
const TTS_ECHO_GUARD_MS = 1200; // hard floor after TTS
// Safe diag (won’t double declare)
const diag = (...args) => { if (DEBUG) console.debug('[sr:diag]', ...args); };

// ONE-ENGINE: assistant transcript buffer (safe global)
window.__rtcTextBuf = window.__rtcTextBuf || new Map(); // responseId -> full text
const _rtcTextByResponse = new Map(); // response.id -> { text: "" }
// === Realtime WebRTC (experimental) ===
let __rtc = {
  pc: null,
  dc: null,
  mic: null,
  audioEl: null,
  connected: false
};

// --- RTC speech helpers ---
// --- RTC state (local fallbacks) ---
let __rtcDC = null;
let __rtcConnected = false;
let _rtcLastResponseId = null;
let _rtcPendingTurn = null;

// ---- One-engine compatibility shims (safe to export) ----
export function rtcIsActive() {
  try {
    const pc = window.__rtc?.pc;
    const dc = window.__rtc?.dc || window.__rtcDC;
    return !!(
      dc && dc.readyState === "open" &&
      pc && pc.connectionState === "connected"
    );
  } catch {
    return false;
  }
}

/**
 * rtcSpeak(text, meta) → sends a realtime response.create so the MODEL speaks
 * Returns true if sent over RTC; false if RTC not ready (so controller may fallback).
 */
export function rtcSpeak(text, meta = {}) {
  const dc = window.__rtc?.dc || window.__rtcDC;
  if (!text || !dc || dc.readyState !== "open") return false;

  const { source = "controller", expectType = undefined, ...rest } = meta || {};
  const payload = {
    type: "response.create",
    response: {
      // The *exact* text you want spoken.
      // Do NOT wrap with “Read verbatim …” strings—just send the text.
      instructions: String(text),
      modalities: ["audio", "text"],        // model says it *and* we get text
      metadata: { source, expectType, ...rest }
    }
  };

  try {
    dc.send(JSON.stringify(payload));
    return true;
  } catch (e) {
    console.warn("[rtc] rtcSpeak failed", e);
    return false;
  }
}

/** Optional helper for single-flight: cancel the last response we initiated. */
export function rtcCancelLast() {
  try {
    const dc = window.__rtc?.dc || window.__rtcDC;
    if (dc && window._rtcLastResponseId) {
      dc.send(JSON.stringify({ type: "response.cancel", response_id: window._rtcLastResponseId }));
      window._rtcLastResponseId = null;
    }
  } catch {}
}

const RTC_MODEL = 'gpt-4o-realtime-preview-2024-12-17';

function __rtcSend(obj){
  try { __rtc.dc?.send(JSON.stringify(obj)); }
  catch (e) { console.warn('[rtc] send failed', e); }
}

// --- OpenAI Realtime WebRTC (minimal) ---------------------------------------
function __rtEmitSpeechFinal(text) {
  const t = String(text || '').trim();
  if (!t) return;
  try {
    window.dispatchEvent(new CustomEvent('speech:final', {
      detail: { route: 'rt', type: 'word', text: t, value: null, conf: 0.99 }
    }));
  } catch (e) { console.warn('[rtc] emit speech:final failed', e); }
}

function __rtExtractUserTextFromItem(item) {
  if (!item) return '';
  // Common shapes: item.content:[{type:"input_text",text:"..."}, {type:"input_audio_transcription",text:"..."}]
  let out = '';
  const parts = Array.isArray(item.content) ? item.content : [];
  for (const p of parts) {
    if (!p) continue;
    if (typeof p === 'string') { out += p; continue; }
    if (p.text) out += p.text;
    else if (p.transcript) out += p.transcript;
  }
  return String(out || '').trim();
}

export async function rtcConnect(opts = {}) {
  if (window.__rtc?.pc && ["connected","connecting"].includes(window.__rtc.pc.connectionState)) {
    console.log("[rtc] already connected:", window.__rtc.pc.connectionState);
    return window.__rtc;
  }

  // 1) Get ephemeral (minimal, unambiguous shape)
  const r = await fetch("/rt/ephemeral", { method: "POST" });
  if (!r.ok) {
    const txt = await r.text().catch(()=>String(r.status));
    console.error("[rtc] /rt/ephemeral failed:", r.status, txt);
    throw new Error("ephemeral_failed");
  }
  const j = await r.json().catch(() => ({}));

  // ✅ ONLY accept client_secret.value as a string
const EPHEMERAL = (j && j.client_secret && typeof j.client_secret.value === "string")
  ? j.client_secret.value : "";
if (!EPHEMERAL) { throw new Error("no_ephemeral_key"); }

// Use server-declared model; guard it must be a realtime model
let MODEL = (j && typeof j.model === "string" && j.model) || "gpt-4o-realtime-preview-2024-12-17";
if (!/realtime/.test(MODEL)) {
  console.warn("[rtc] /rt/ephemeral returned a non-realtime model:", MODEL,
               "→ overriding to gpt-4o-realtime-preview-2024-12-17");
  MODEL = "gpt-4o-realtime-preview-2024-12-17";
}
console.log("[rtc] connecting…", { model: MODEL });

  // 2) Peer connection + media
  const pc = new RTCPeerConnection({ bundlePolicy: "max-bundle" });
  const remoteStream = new MediaStream();
  const audioEl = document.createElement("audio");
  audioEl.autoplay = true;
  audioEl.playsInline = true;
  audioEl.srcObject = remoteStream;
  audioEl.muted = true;
  audioEl.style.display = "none";
  document.body.appendChild(audioEl);
  window.__rtcAudioEl = audioEl;

  pc.ontrack = (ev) => {
    (ev.streams?.[0]?.getAudioTracks() || []).forEach(t => remoteStream.addTrack(t));
    audioEl.play().catch(() => {
      console.warn("[rtc] autoplay blocked — user gesture needed");
    });
    console.log("[rtc] remote track attached");
  };

  try { pc.addTransceiver && pc.addTransceiver("audio", { direction: "recvonly" }); } catch {}

  let micStream = null;
  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    micStream.getAudioTracks().forEach(track => pc.addTrack(track, micStream));
    console.log("[rtc] mic attached");
  } catch (err) {
    console.warn("[rtc] getUserMedia failed:", err);
  }

  pc.onconnectionstatechange = () => console.log("[rtc] pc state:", pc.connectionState);

  // 3) DataChannel
  const dc = pc.createDataChannel("oai-events");

dc.onopen = async () => {
  console.log("[rtc] datachannel open");

  // Mark connected (unchanged)
  try { window.__rtc = window.__rtc || {}; window.__rtc.dc = dc; window.__rtc.connected = true; } catch {}
  try { window.__rtcDC = dc; window.__rtcConnected = true; } catch {}

// Resolve learner first name with a longer async poll (wait for state hydration)
async function _resolveFirstName(maxMs = 3000) {
  const pick = (st) => {
    // Broad coverage of likely fields
    let raw =
      st?.user?.firstName || st?.user?.firstname || st?.user?.first_name ||
      st?.profile?.firstName || st?.profile?.firstname || st?.profile?.first_name ||
      st?.user?.name || st?.profile?.name || st?.displayName ||
      st?.student?.firstName || st?.kid?.firstName ||
      st?.firstName || st?.firstname || "";
    if (typeof raw !== "string") raw = "";
    raw = raw.trim();
    // If a full name is present, keep first token
    if (raw.includes(" ")) raw = raw.split(/\s+/)[0];
    // Strip common punctuation
    raw = raw.replace(/[.,;:!?]/g, "");
    return raw;
  };
  const deadline = Date.now() + maxMs;
  let nm = "";
  while (!nm && Date.now() < deadline) {
    try {
      const st = (typeof getState === "function" ? (getState() || {}) : (window.__APP_STATE__ || {}));
      nm = pick(st);
      if (!nm) {
        // Try a second source if present
        nm = pick(window.STATE || {});
      }
    } catch {}
    if (!nm) await new Promise(r => setTimeout(r, 50));
  }
  console.debug("[rtc] name resolver →", nm || "<none>");
  return nm;
}
const name = await _resolveFirstName(3000);

// Persist resolved name for later (kickoff / future turns)
try { window.__rtcResolvedName = name || ""; } catch {}

// Send session.update (no audio chain changes)
  try {
    dc.send(JSON.stringify({
      type: "session.update",
      session: {
        voice: "alloy",
        modalities: ["audio", "text"],
        output_audio_format: "pcm16",
        input_audio_format: "pcm16",
        turn_detection: { type: "server_vad", silence_duration_ms: 700 },
        input_audio_transcription: { model: "gpt-4o-mini-transcribe", language: "en" }
      }
    }));
    console.debug("[rtc] session.update sent (no client instructions; name=%s)", name || "<none>");
  } catch (e) {
    console.warn("[rtc] session.update failed; continuing", e);
  }

  // Emit model to status badge immediately
  try {
    const tag = (typeof MODEL !== "undefined" && MODEL) ? MODEL : "realtime";
    window.dispatchEvent(new CustomEvent("ui:model", { detail: tag }));
    if (window.UI?.setModelTag) UI.setModelTag(tag);
  } catch {}

// Arm kickoff; we’ll actually fire it after the first session.updated
  try {
    window.__rtcResolvedName = name || "";
    window.__rtcWantKickoff = true;
    console.debug("[rtc] kickoff armed (waiting for session.updated)");
  } catch {}

  // Let controller/UI know SR is live (unchanged)
  try { window.dispatchEvent(new CustomEvent('sr:listening')); } catch {}
};

dc.onclose = () => {
  console.log("[rtc] datachannel closed");
  window.__rtcConnected = false;
  window.__rtcDC = null;
};


dc.onclose = () => {
  console.log("[rtc] datachannel closed");

  // Tell UI/echo-guard that audio has stopped
  try { window.dispatchEvent(new CustomEvent("rtc:audio-stopped")); } catch {}
  try { window.dispatchEvent(new CustomEvent("tts:ended", { detail: { route: "rtc", reason: "dc-close" } })); } catch {}

  // Mute & pause the hidden audio element (prevents phantom audio)
  try {
    if (window.__rtcAudioEl) {
      window.__rtcAudioEl.muted = true;
      window.__rtcAudioEl.pause();
    }
  } catch {}

  // Stop mic tracks and close the PeerConnection (fresh reconnect will recreate both)
  try {
    const pc = window.__rtc?.pc;
    const ms = window.__rtc?.micStream;
    if (ms) ms.getTracks().forEach(t => t.stop());
    if (pc && pc.connectionState !== "closed") pc.close();
  } catch {}

  // Clear RTC globals/flags
  try {
    window.__rtcConnected = false;
    window.__rtcDC = null;
    if (window.__rtc) {
      window.__rtc.dc = null;
      window.__rtc.pc = null;
      window.__rtc.micStream = null;
    }
  } catch {}

  // Clear any per-turn assistant text buffers used by onmessage
  try { if (window.__rtcTextBuf) window.__rtcTextBuf.clear(); } catch {}

  // Notify controller so it can decide to reconnect or update status
  try { window.dispatchEvent(new CustomEvent("sr:disconnected")); } catch {}
};
// --- DROP-IN: sr.js (inside rtcConnect, after you create `dc`) ---

// Track assistant text per-response
const __textBuf = new Map(); // id -> { text: "" }
// DROP-IN: sr.js — full dc.onmessage
dc.onmessage = (e) => {
  // Per-response text buffer (assistant side)
  const textBuf = (window.__rtcTextBuf ||= new Map()); // responseId -> { text: "" }

  let msg;
  try {
    msg = JSON.parse(e.data);
  } catch {
    console.log("[rtc] msg (non-JSON):", e.data);
    return;
  }

  if (window.DEBUG_RTC_EVENTS) console.log("[rtc] evt:", msg.type, msg);
// --- A) Model badge from session events ---
if (msg?.type === "session.created" || msg?.type === "session.updated") {
  const mdl =
    msg?.session?.default_model ||
    msg?.session?.model ||
    (typeof MODEL !== "undefined" ? MODEL : "realtime");
  try { window.dispatchEvent(new CustomEvent("ui:model", { detail: mdl })); } catch {}
  // DOM fallback if UI helper isn't listening
  try {
    const el = document.querySelector("[data-model-tag]") || document.getElementById("model-badge");
    if (el) el.textContent = mdl;
  } catch {}
  // 🔸 Fire kickoff once the session is ready
  try {
    if (msg?.type === "session.updated" && window.__rtcWantKickoff && !window.__rtcGreeted) {
      const nm = (window.__rtcResolvedName || "").trim();
      dc.send(JSON.stringify({
        type: "response.create",
        response: {
          // Keep this minimal so the server’s coaching prompt remains in effect
          instructions: nm
            ? `Please greet ${nm} by name and ask the first coaching question.`
            : "Please greet the learner and ask the first coaching question.",
          modalities: ["audio"]
        }
      }));
      window.__rtcGreeted = true;
      window.__rtcWantKickoff = false;
      console.debug("[rtc] kickoff fired after session.updated (name=%s)", nm || "<none>");
    }
  } catch (err) {
    console.warn("[rtc] deferred kickoff failed", err);
  }
}

// --- Server error visibility + single safe kickoff retry ---
if (msg?.type === "error") {
  // 1) See the real server error
  try { console.warn("[rtc] server error:", msg?.error || msg); } catch {}
  // 2) One retry if kickoff was armed but never greeted
  try {
    if (!window.__rtcGreeted && window.__rtcWantKickoff && !window.__rtcKickoffRetried) {
      window.__rtcKickoffRetried = true;
      const nm = (window.__rtcResolvedName || "").trim();
      setTimeout(() => {
        try {
          dc.send(JSON.stringify({
            type: "response.create",
            response: {
              instructions: nm
                ? `Please greet ${nm} by name and ask the first coaching question.`
                : "Please greet the learner and ask the first coaching question.",
              modalities: ["audio"]
            }
          }));
          console.debug("[rtc] kickoff RETRY sent after error (name=%s)", nm || "<none>");
        } catch (err) {
          console.warn("[rtc] kickoff retry failed", err);
        }
      }, 400);
    }
  } catch {}
}

  // ============= ASSISTANT TEXT STREAMS =============
  // 1) Prefer direct text events when they exist
  if (msg?.type === "response.output_text.delta" || msg?.type === "response.text.delta") {
    const rid   = msg?.response?.id || msg?.response_id;
    const delta = String(msg?.delta || msg?.text || "").trim();
    if (rid && delta) {
      const entry = textBuf.get(rid) || { text: "" };
      entry.text += delta;
      textBuf.set(rid, entry);
      try {
        window.dispatchEvent(new CustomEvent("rtc:assistant-text", {
          detail: { id: rid, delta, full: entry.text }
        }));
      } catch {}
    }
  }

  // 2) Some runtimes send chunks as an array
  if (msg?.type === "response.output_text" && Array.isArray(msg?.output_text)) {
    const rid   = msg?.response?.id || msg?.response_id;
    const chunk = msg.output_text.join("");
    if (rid && chunk) {
      const entry = textBuf.get(rid) || { text: "" };
      entry.text += chunk;
      textBuf.set(rid, entry);
      try {
        window.dispatchEvent(new CustomEvent("rtc:assistant-text", {
          detail: { id: rid, delta: chunk, full: entry.text }
        }));
      } catch {}
    }
  }
  // 2b) RUNTIME VARIANT: content-part events with output_text
  // Some sessions stream assistant text via response.content_part.added
  // with item.type === "output_text". Accumulate and forward as usual.
  if (msg?.type === "response.content_part.added" && msg?.item?.type === "output_text") {
    const rid   = msg?.response_id || msg?.response?.id;
    // text may be under item.text OR item.output_text OR content?.[0]?.text across runtimes
    const chunk = String(
      msg?.item?.text ??
      msg?.item?.output_text ??
      (Array.isArray(msg?.item?.content) ? msg.item.content.map(p => p?.text || "").join("") : "")
    ).trim();
    if (rid && chunk) {
      const entry = textBuf.get(rid) || { text: "" };
      // add a space if we already have text and new chunk looks like a word
      entry.text += entry.text && chunk ? (" " + chunk) : chunk;
      textBuf.set(rid, entry);
      try {
        window.dispatchEvent(new CustomEvent("rtc:assistant-text", {
          detail: { id: rid, delta: chunk, full: entry.text }
        }));
      } catch {}
    }
  }
  // 3) Your session is emitting audio transcript events — consume those too
  if (msg?.type === "response.audio_transcript.delta") {
    const rid   = msg?.response_id || msg?.response?.id;
    const delta = String(msg?.delta || "").trim();
    if (rid && delta) {
      const entry = textBuf.get(rid) || { text: "" };
      entry.text += (entry.text && delta ? " " : "") + delta;
      textBuf.set(rid, entry);
      try {
        window.dispatchEvent(new CustomEvent("rtc:assistant-text", {
          detail: { id: rid, delta, full: entry.text }
        }));
      } catch {}
    }
  }

  // When transcript is done, emit final AND (if needed) render a fallback bubble
if (msg?.type === "response.audio_transcript.done") {
  const rid   = msg?.response_id || msg?.response?.id;
  const final = (msg?.transcript || "").trim();
  const entry = textBuf.get(rid) || { text: "" };
  const text  = final || entry.text || "";
  if (rid && text) {
    // Notify controller/UI (your existing listener should render the coach bubble)
    try {
      console.debug("[rtc] assistant-final (audio_transcript.done)", { id: rid, text });
      window.dispatchEvent(new CustomEvent("rtc:assistant-final", {
        detail: { id: rid, text }
      }));
    } catch {}

    // Fallback renderer ONLY if the controller hook isn't installed
    if (!window.__ctrlRtcAssistantHooked) {
      try {
        if (typeof appendCoachOnce === "function") {
          appendCoachOnce(text);
        } else if (window.UI?.appendBubble) {
          UI.appendBubble("coach", text);
        } else {
          const host =
            document.querySelector("[data-chat-list]") ||
            document.getElementById("chat-list") ||
            document.getElementById("chat") ||
            document.body;
          const li = document.createElement("div");
          li.className = "bubble coach";
          li.textContent = text;
          host.appendChild(li);
        }
      } catch {}
    }

    textBuf.delete(rid);
  }
}
  // 3b) Some runtimes finalize each item without a global response.done
  // Flush any buffered assistant text when an output item completes.
  if (msg?.type === "response.output_item.done") {
    const rid = msg?.response_id || msg?.response?.id;
    if (rid) {
      const entry = textBuf.get(rid);
      const text = (entry?.text || "").trim();
      if (text) {
        try {
          console.debug("[rtc] assistant-final (audio_transcript.done)", { id: rid, text });
          window.dispatchEvent(new CustomEvent("rtc:assistant-final", {
            detail: { id: rid, text }
          }));
        } catch {}
        textBuf.delete(rid);
      }
    }
  }


  // Defensive: if runtime only sends response.done
  if (msg?.type === "response.done") {
    const rid   = msg?.response?.id || msg?.response_id;
    const entry = rid ? textBuf.get(rid) : null;
    if (rid && entry && entry.text) {
      try {
        console.debug("[rtc] assistant-final (audio_transcript.done)", { id: rid, text });
        window.dispatchEvent(new CustomEvent("rtc:assistant-final", {
          detail: { id: rid, text: entry.text }
        }));
      } catch {}
      textBuf.delete(rid);
    }
  }

  // ============= USER STT (pass-through to your controller) =============
  if (msg?.type === "conversation.item.input_audio_transcription.delta") {
    try {
      const partial = String(msg?.delta ?? msg?.transcript ?? "").trim();
      if (partial) {
        window.dispatchEvent(new CustomEvent("speech:partial", {
          detail: { route: "rtc", type: "stt", text: partial, value: partial }
        }));
      }
    } catch (err) { console.warn("[rtc] partial forwarding failed", err); }
  }

  if (msg?.type === "conversation.item.input_audio_transcription.completed") {
    try {
      const text = String(msg?.transcript ?? "").trim();
      if (text) {
        window.dispatchEvent(new CustomEvent("speech:final", {
          detail: {
            route: "rtc",
            type: "stt",
            text,
            value: text,
            conf: Number(msg?.confidence ?? msg?.conf ?? 0.99)
          }
        }));
      }
    } catch (err) { console.warn("[rtc] final forwarding failed", err); }
  }

  // Fallback: user text baked into created item
  if (msg?.type === "conversation.item.created" && msg?.item?.role === "user") {
    try {
      const parts = msg?.item?.content || [];
      const textPart = parts.find(p => p?.type === "input_text" || p?.type === "text");
      const text = (textPart?.text || textPart?.value || "").trim();
      if (text) {
        window.dispatchEvent(new CustomEvent("speech:final", {
          detail: { route: "rtc", type: "text", text, value: text, conf: 0.95 }
        }));
      }
    } catch (err) { console.warn("[rtc] user item forwarding failed", err); }
  }

  // ============= AUDIO LIFECYCLE MIRROR =============
  if (msg.type === "output_audio_buffer.started") {
    try {
      if (window.__rtcAudioEl) {
        window.__rtcAudioEl.muted = false;
        window.__rtcAudioEl.play().catch(()=>{});
      }
      window.dispatchEvent(new CustomEvent("tts:started", { detail: { route: "rtc" } }));
      window.dispatchEvent(new CustomEvent("rtc:audio-started"));
    } catch {}
  }

  if (msg.type === "output_audio_buffer.stopped") {
    try {
      window.dispatchEvent(new CustomEvent("tts:ended",   { detail: { route: "rtc" } }));
      window.dispatchEvent(new CustomEvent("rtc:audio-stopped"));
    } catch {}
  }
};

// Emit actual model into UI badge right after we know the chosen model
try { window.dispatchEvent(new CustomEvent("ui:model", { detail: (MODEL || "realtime") })); } catch {}
// --- END DROP-IN ---
// --- Also in rtcConnect, AFTER you setRemoteDescription(answer) succeeds:
try { window.dispatchEvent(new CustomEvent('ui:model', { detail: MODEL || 'realtime' })); } catch {}
  // 4) SDP offer → OpenAI → answer
  const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: false });
  await pc.setLocalDescription(offer);

  const resp = await fetch(`https://api.openai.com/v1/realtime?model=${encodeURIComponent(MODEL)}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${EPHEMERAL}`,
      "Content-Type": "application/sdp",
      "Accept": "application/sdp",
      "OpenAI-Beta": "realtime=v1",
    },
    body: offer.sdp,
  });

  if (!resp.ok) {
    const errTxt = await resp.text().catch(()=>String(resp.status));
    console.error("[rtc] SDP exchange failed:", resp.status, errTxt || "(no body)");
    throw new Error("sdp_failed");
  }

  const answerSdp = await resp.text();
  await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });
  // Inform UI of the active realtime model (badge)
try {
  window.RT_MODEL = MODEL;
  window.dispatchEvent(new CustomEvent('ui:model', { detail: MODEL }));
  if (window.UI?.setModelTag) UI.setModelTag(MODEL);
} catch {}
  window.__rtc = { pc, dc, remoteStream, audioEl, micStream, connectedAt: Date.now() };
  console.log("[rtc] connected");
  return window.__rtc;
}

export function rtcIsConnected(){ return !!__rtc.connected; }

// (optional) expose for quick manual testing
try { window.__SunnyRTCConnect = rtcConnect; } catch {}

// Minimal stub preserves the public API used by gating logic but never records.
let __recActive = false;
let __recStartAt = 0;

function createRecorderStub() {
  return {
    get state() { return __recActive ? "recording" : "inactive"; },
    start() {
      __recActive = true;
      __recStartAt = performance.now();
      console.debug("[sr] recorder.start() — RTC-only stub (no local capture)");
    },
    stop() {
      const sinceStart = __recStartAt ? Math.round(performance.now() - __recStartAt) : 0;
      __recActive = false;
      console.debug("[sr] recorder.stop() — RTC-only stub (no local capture)");
      // Call the existing unwind so gates never stall.
      try {
        onRecordingStop({
          takeId: "rtc_stub",
          chunkCount: 0,
          totalBytes: 0,
          lastTakeSpeechy: false,
          sinceStart
        });
      } catch (e) {
        console.warn("[sr] stub onRecordingStop failed", e);
      }
    }
  };
}

// --- DIAGNOSTICS ---
let rafStarting = false;
// Safe access to current expectation type
function getExpectTypeSafe() {
  try {
    const st = (typeof getState === 'function') ? (getState() || {}) : {};
    return st._expectType || st?.pendingQ?.expectType || 'word';
  } catch {
    return 'word';
  }
}

let lastTurnBeginAt = 0;
let _sttDownUntil = 0;
// RAF timing for per-take metrics
let _lastFrameTs = 0;
/* ---------- Smart / adaptive SR routing & clarity gates (no infinite loops) ---------- */
// --- final de-dup memory ---
// Recorder phase guard (prevents re-entrancy): 'idle' | 'recording' | 'stopping'
// at module scope near other sr.js state:
let stopSafeTimer = null;
let recPhase = 'idle';
// Small cooldown after we close, to avoid immediate reopen while the blob flushes
let gateJustClosedUntil = 0;
let hotFrames = 0;
// Per-take isolation + stop guard
let currentTake = null;        // { rec, chunks, mime, startedAt }
let recorderStopping = false;  // prevents re-open until onstop finishes
let __lastFinalTxt = '';
let __lastFinalAt  = 0;
let micGain = null;   // NEW: make-up gain before analyser/dest
const FINAL_DEDUP_MS = 800;   // suppress duplicate finals that arrive too close together
let hp = null, comp = null, tilt = null, dest = null;
let recordStream = null;    // MediaStream from processed chain (preferred for MediaRecorder)
// Backchannels that are NOT answers unless we expect yes/no
const BACKCHANNEL_RX = /^(yes|yeah|yep|yup|sure|ok|okay|no|nope|nah|thank you|thanks|hello|hi|hey|i love you|love you)$/i;

// Non-speech tags often produced by STT (YouTube, TV, etc.)
const TAG_RX = /^\s*\[[^\]]{1,30}\]\s*$/;   // e.g., [Music], [Applause], [Laughter]

// Treat very short overlap with coach reply as echo (single word or tiny phrase)
function looksEchoSnippet(clean, lastCoach){
  if (!clean || !lastCoach) return false;
  const c = clean.toLowerCase().trim();
  const lc = String(lastCoach).toLowerCase();
  if (c.length <= 16 && lc.includes(c)) return true;
  // multi-word snippet: if 75%+ of words are contained in lastCoach, treat as echo
  const words = c.split(/\s+/).filter(w => w.length > 2);
  if (words.length >= 2) {
    const shared = words.filter(w => lc.includes(w)).length;
    if (shared / words.length >= 0.75) return true;
  }
  return false;
}

// --- downsampled VAD logging ---
let _vadFrames = 0;
function logVAD(obj) {
  const N = Number(CFG?.VAD_LOG_EVERY_N_FRAMES || 0);
  if (!DEBUG || N <= 0) return;
  _vadFrames = (_vadFrames + 1) % N;
  if (_vadFrames !== 0) return;
  console.debug('[sr] vad', obj);
}

const SHORT_TYPES = new Set(['number','letter','yesno','yn','phoneme','choice']);
let _ttsOpenTimer = null;
// Baseline thresholds (adapt at runtime for free-form speech)
let STT_TRIGGER_MS_BASE = 1150;         // ≥ → likely a sentence → STT-first
const DECODER_CONFIDENCE_MIN = 0.74;    // decoder “high confidence” floor

// Rolling adaptation for free-form durations
const __durBuf = []; const __durBufMax = 12;
function pushDur(ms, expectType) {
  if (SHORT_TYPES.has(expectType)) return;
  __durBuf.push(ms); if (__durBuf.length > __durBufMax) __durBuf.shift();
}
function pctl(arr, q) {
  if (!arr.length) return STT_TRIGGER_MS_BASE;
  const a = [...arr].sort((x,y)=>x-y);
  const i = Math.max(0, Math.min(a.length-1, Math.floor(q*(a.length-1))));
  return a[i];
}
function currentSttTriggerMs() {
  const dyn = pctl(__durBuf, 0.40);                      // 40th percentile
  return Math.max(800, Math.min(1700, dyn));            // clamp
}

// Per-question ambiguity + confirm-guess state
let __ambigCount = 0;           // 0 → repeat → confirm → type
let __confirmGuess = null;      // holds a proposed value awaiting yes/no
let __pendingKey = '';
let __lastPromptAt = 0;

function looksLikeLLMArtifact(t) {
  const s = String(t || '').trim().toLowerCase();
  if (!s) return false;
  return (
    s.startsWith('transcribe the following') ||
    s.startsWith('repeat after me:') ||
    s === 'i am' || s === 'i am.' || s === 'my name is' ||
    s === 'and his wife' || s === 'and his wife.'
  );
}

// Consider an utterance “free-talk eligible” when we weren’t expecting an answer
function eligibleFreeTalk(clean) {
  const s = String(clean || '').trim();
  if (!s) return false;
  // At least 2 words or 8+ chars to avoid tiny blips
  const words = s.split(/\s+/).filter(Boolean);
  if (words.length < 2 && s.length < 8) return false;
  if (looksLikeNoiseText(s)) return false;
  if (looksLikeLLMArtifact(s)) return false;
  return true;
}

function currentPendingKey(st, pq) {
  // Stable fingerprint: last coach text + expected type/letter
  const last = String(st?.lastCoach || '');
  const mini = JSON.stringify({ t: pq?.expectType || 'word', l: pq?.letter || null });
  return `${last}|${mini}`;
}

function resetAmbiguity() { __ambigCount = 0; __confirmGuess = null; try { set({_confirmGuess:null}); } catch {} }

function wordCount(s) { return String(s||'').trim().split(/\s+/).filter(Boolean).length; }
function normalizeYesNo(s='') {
  const t = s.trim().toLowerCase();
  if (!t) return '';
  if (/(^|[^a-z])(yes|yeah|yep|correct|right|exactly|uh-huh)([^a-z]|$)/i.test(' '+t+' ')) return 'yes';
  if (/(^|[^a-z])(no|nope|nah|incorrect|wrong|uh-uh)([^a-z]|$)/i.test(' '+t+' ')) return 'no';
  return '';
}

// Some baselines have isQuickAnswer; provide a safe fallback
const __hasQuick = (typeof isQuickAnswer === 'function');
function quickAnswer(s, langTag) { return __hasQuick ? isQuickAnswer(s, langTag) : (String(s||'').trim().length <= 3); }

// Clarity gates
function sttIsClear(text, { expectType, utterMs, langTag }) {
  const s = String(text||'').trim();
  if (!s) return false;
  if (SHORT_TYPES.has(expectType)) return quickAnswer(s, langTag);
  if (s.length >= 6) return true;
  if (wordCount(s) >= 2) return true;
  if (utterMs >= 1400 && s.length >= 3) return true;
  return false;
}
function isAmbiguousSTT(text, ctx) {
  const s = String(text||'').trim();
  if (!s) return true;
  if (SHORT_TYPES.has(ctx.expectType)) return !quickAnswer(s, ctx.langTag);
  return (s.length < 3) && (ctx.utterMs < 1000);
}
function decoderIsConfident(meta) {
  const r = meta || {};
  const score = (typeof r.confidence === 'number') ? r.confidence
              : (typeof r.score === 'number') ? r.score
              : (r.flags && r.flags.highConfidence ? 0.9 : 0);
  return score >= DECODER_CONFIDENCE_MIN;
}

// Best-guess synthesizer (decoder n-best → fallback to STT text)
function bestGuess(decMeta, sttText, expectType) {
  const m = decMeta || {};
  const nbest = m.n_best || m.nbest || m.alternatives || [];
  const cand = Array.isArray(nbest) ? (nbest.find(x => x && x.text)?.text || '') : '';
  let guess = (cand || m.text || '').trim();
  if (!guess) guess = String(sttText || '').trim();

  if (expectType === 'letter') {
    guess = (guess.match(/[a-z]/i)?.[0] || guess).toLowerCase();
    if (guess.length > 1) guess = guess[0];
  }
  if (expectType === 'number') {
    const num = (guess.match(/-?\d+/)?.[0]);
    if (num) guess = num;
  }
  if (expectType === 'yesno' || expectType === 'yn') {
    const yn = normalizeYesNo(guess); if (yn) guess = yn;
  }
  return guess;
}

// Gentle rate-limited TTS prompts
async function speakOncePer2s(msg) {
  const now = Date.now();
  if (now - __lastPromptAt < 2000) return;
  __lastPromptAt = now;
  try { await TTS.speak(msg); } catch {}
}
async function askRepeat(expectType='word') {
  let prompt = 'Sorry, I didn’t catch that. Could you say it again?';
  if (expectType === 'number')  prompt = 'One more time — just say the number.';
  if (expectType === 'letter')  prompt = 'Say the single letter one more time.';
  if (expectType === 'yesno')   prompt = 'Please say “yes” or “no”.';
  await speakOncePer2s(prompt);
}
async function askConfirm(g) {
  if (!g) return;
  await speakOncePer2s(`I heard “${g}”. Is that right? Please say yes or no.`);
}
async function askToType() {
  await speakOncePer2s('I’m still not sure. Please type your answer in the box.');
  try { emit('sr:wantTyping', {expectType: (getState?.().pendingQ?.expectType || 'word')}); } catch {}
  try {
    window.dispatchEvent(new CustomEvent('sr:wantTyping', {
      detail: { expectType: (getState?.().pendingQ?.expectType || 'word') }
    }));
  } catch {}
}



// Yes/No interceptor for confirm stage
function tryConfirmIntercept(text) {
  if (!__confirmGuess) return false;
  const yn = normalizeYesNo(text);
  if (!yn) return false;
  if (yn === 'yes') {
    const val = __confirmGuess;
    resetAmbiguity();
    emitFinalSafely(val);   // send the guessed value (not the word "yes")
    return true;
  } else {
    __confirmGuess = null;
    try { set({_confirmGuess:null}); } catch {}
    __ambigCount = Math.max(__ambigCount, 2);  // next → type fallback
    return false;
  }
}

// Ambiguity escalator: repeat → confirm → type (then stop)
async function handleStillUnclear({ decMeta, sttText, expectType }) {
  __ambigCount++;
  if (__ambigCount === 1) { await askRepeat(expectType); return; }
  if (__ambigCount === 2) {
    const g = bestGuess(decMeta, sttText, expectType);
    if (g) {
      __confirmGuess = g;
      // store both text and numeric if possible
      const num = (/^-?\d+$/).test(String(g)) ? Number(g) : null;
      try { set({_confirmGuess: { text: String(g), value: (num ?? undefined) }}); } catch {}
      await askConfirm(g);
      return;
    }
  }
  __confirmGuess = null;
  try { set({_confirmGuess:null}); } catch {}
  await askToType(); // stage 3+: request typing; no more loops
}

// Map profile_language → STT / Web Speech language tags
const LANG_MAP = {
  'en': 'en-US', 'en-US': 'en-US',
  'vi': 'vi-VN', 'vi-VN': 'vi-VN',
  'es': 'es-ES', 'es-ES': 'es-ES',
  'ja': 'ja-JP', 'ja-JP': 'ja-JP',
  'ko': 'ko-KR', 'ko-KR': 'ko-KR',
  'zh': 'zh-CN', 'zh': 'zh-CN', 'zh-CN': 'zh-CN', 'zh-TW': 'zh-TW'
};

const audioConstraints = {
  audio: {
    channelCount: 1,                 // prefer concrete value over {ideal:1}
    sampleRate: 48000,               // strong hint
    sampleSize: 16,                  // optional, helpful
    echoCancellation: { ideal: true },
    noiseSuppression:  { ideal: true },
    autoGainControl:   { ideal: false },   // IMPORTANT: turn AGC off
    latency:           { ideal: 0.01 },    // low-latency hint
    googHighpassFilter: true               // Chrome legacy; harmless elsewhere
  },
  video: false
};

const SHORT_FROM_TAG = (tag)=> String(tag||'en-US').split('-')[0].toLowerCase();
const TAG_FROM_SHORT = (s)=> ({en:'en-US', vi:'vi-VN', es:'es-ES', ja:'ja-JP', ko:'ko-KR', zh:'zh-CN'})[String(s||'en').toLowerCase()] || 'en-US';
let listenLangOverride = null; // next-turn override from server detection
// ---- lightweight "voice profile" via spectral centroid ----
let freqBuf = null;
let userCentroid = parseFloat(localStorage.getItem('sunny:userCentroid') || '0') || 0;
let userCentroidN = parseInt(localStorage.getItem('sunny:userCentroidN') || '0', 10) || 0;
let srExpecting = false;
window.addEventListener('expecting:start', () => { srExpecting = true; });
window.addEventListener('expecting:stop',  () => { srExpecting = false; });
// --- Expect Boost Listener ---
// When we start an expect window, temporarily lower the VAD threshold
// and reset streak counters so quiet responses are heard.
window.addEventListener('sr:expectBoost', () => {
  const now = Date.now();
  vadFreezeUntil = now + 400;             // freeze for smoother adaptation
  baseline = Math.min(baseline, 0.0035);  // drop baseline sensitivity for this window
  hotFrames = 0;                          // reset streaks so gate opens faster
});


function spectralCentroid() {
  if (!analyser) return 0;
  if (!freqBuf || freqBuf.length !== analyser.frequencyBinCount)
    freqBuf = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteFrequencyData(freqBuf);
  let num = 0, den = 0;
  const nyquist = (ctx?.sampleRate || 48000) / 2;
  for (let i = 0; i < freqBuf.length; i++) {
    const mag = freqBuf[i]; if (!mag) continue;
    const f = (i / freqBuf.length) * nyquist;
    num += f * mag; den += mag;
  }
  return den ? (num / den) : 0;
}

function updateVoiceProfile(c) {
  if (!c || !isFinite(c)) return;
  userCentroid = userCentroid ? (userCentroid * 0.85 + c * 0.15) : c;
  userCentroidN++;
  try {
    localStorage.setItem('sunny:userCentroid', String(userCentroid.toFixed(2)));
    localStorage.setItem('sunny:userCentroidN', String(userCentroidN));
  } catch {}
}
function pickUserLang() {
  // prefer profile_language; fall back to study_lang; default en-US
  const s = (getState?.() || {}).profile_language
        || (getState?.() || {}).study_lang
        || 'en-US';
  return LANG_MAP[s] || s; // if already a valid BCP-47 tag, use as-is
}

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
let vadFreezeUntil = 0;
const AUTO_MIC = true; // turn off mic between turns to clear the browser indicator
let recordStartedAt=0;
const MIN_UTTER_MS=360;
const HARD_LOCK_LANG = true; // set false to auto-adapt to the user's speech
function stopMicTracks(){
  try { stream?.getTracks().forEach(t => t.stop()); } catch {}
  stream = null;
  try { source?.disconnect(); } catch {}
  try { analyser?.disconnect(); } catch {}
  source = analyser = null;
  try { ctx?.close(); } catch {}
  ctx = null;
}
/* utils (unchanged except for quick-answer / noise tweaks) */
// Normalize current app state → BCP-47 tag (e.g., en-US, vi-VN)
// Normalize current app state → BCP-47 tag (e.g., en-US, vi-VN)
function activeLangTag() {
  const st  = (getState?.() || {});
  const raw = listenLangOverride
           || st.currentLang
           || st.profileLang
           || st.profile_language
           || st.study_lang
           || 'en-US';
  return LANG_MAP[raw] || raw;
}
// sr.js — add this helper near the top (after imports)

// Canonical final dispatcher: always emits a structured object
function emitFinalSafely(payload, why = 'stt') {
  // per-take snapshot first, then global fallback
  const takeType = (currentTake && currentTake.expectType) || expectType || 'open';

  // route comes from payload.route if present; else from 'why'
  const route = (payload && typeof payload === 'object' && payload.route)
    || (why === 'decode' ? 'decode' : 'stt');

  // normalize fields
  let text  = '';
  let value = null;
  let conf  = 1;

  if (typeof payload === 'string') {
    text = payload;
  } else if (payload && typeof payload === 'object') {
    text  = payload.text  ?? payload.label  ?? payload.letter ?? '';
    value = payload.value ?? payload.letter ?? null;
    if (payload.conf != null) conf = payload.conf;
  }

  const cand = { route, type: takeType, text, value, conf };

  try {
    window.dispatchEvent(new CustomEvent('speech:final', { detail: cand }));
    if (window.DEBUG_SR) console.debug('[sr] dispatch-speech-final', cand);
  } catch {}
}

// Hybrid routing: decode-first for short/structured replies; STT fallback otherwise
function routeUtterance(expectType, takeMeta){
  const exp = String(expectType || '').toLowerCase();
  const SHORT_EXPECTS = new Set(['phoneme','letter','sound','yn','yesno','number','choice']);
  if (SHORT_EXPECTS.has(exp)) {
    return 'decode';              // 🔒 never free-form STT→LLM for short answers
  }
  return 'stt';
}

function acceptNow(clean, why){
  const sRaw = (clean ?? '').toString().trim();
  const st   = (typeof getState === 'function') ? getState() : {};
  const exp  = String(st?._expectType || 'word').toLowerCase();

  // 0) Drop tags/backchannels unless explicitly expecting yes/no
  if (TAG_RX.test(sRaw)) {
    setMicStatus('🛡️ Ignored (tag)');
    transcribing = false; ensureLoop(); return;
  }
  if (BACKCHANNEL_RX.test(sRaw) && !['yn','yesno'].includes(exp)) {
    setMicStatus('🛡️ Ignored (backchannel)');
    transcribing = false; ensureLoop(); return;
  }

  // 1) Short/structured answer gates
  const SHORT_EXPECTS = new Set(['phoneme','letter','sound','yn','yesno','number','choice']);

  // Small helpers (inline to avoid new globals)
  const yesRX = /^(y|ya|yeah|yep|yes|sure|okay|ok)$/i;
  const noRX  = /^(n|no|nope|nah|not\s+really)$/i;

  const letterNameMap = {
    // common letter names to single letters
    'aye':'a','a':'a',
    'bee':'b','be':'b','b':'b','buh':'b',
    'cee':'c','see':'c','c':'c','sih':'c',
    'dee':'d','d':'d','duh':'d',
    'ee':'e','e':'e',
    'eff':'f','f':'f','fuh':'f',
    'gee':'g','g':'g','guh':'g',
    'aitch':'h','h':'h','huh':'h',
    'eye':'i','i':'i',
    'jay':'j','j':'j',
    'kay':'k','k':'k','kuh':'k',
    'ell':'l','l':'l','luh':'l',
    'em':'m','m':'m','muh':'m',
    'en':'n','n':'n','nuh':'n',
    'oh':'o','o':'o',
    'pee':'p','p':'p','puh':'p',
    'cue':'q','queue':'q','q':'q',
    'are':'r','r':'r','ruh':'r',
    'ess':'s','s':'s','suh':'s',
    'tee':'t','t':'t','tuh':'t',
    'you':'u','u':'u',
    'vee':'v','v':'v','vuh':'v',
    'doubleu':'w','dubyu':'w','w':'w',
    'ex':'x','x':'x',
    'why':'y','y':'y',
    'zee':'z','zed':'z','z':'z','zuh':'z'
  };

  const numWord0to10 = { 'zero':0,'one':1,'two':2,'three':3,'four':4,'five':5,'six':6,'seven':7,'eight':8,'nine':9,'ten':10 };

  // Normalize based on expect type
  let out = sRaw; // final text to emit

  if (SHORT_EXPECTS.has(exp)) {
    const words = sRaw.split(/\s+/).filter(Boolean);
    if (!sRaw) { setMicStatus('🤔 Didn’t catch that — listening again'); transcribing = false; ensureLoop(); return; }

    // 1) Try robust extraction FIRST (handles “it’s B”, “the letter B”, “I think four”, etc.)
    if (exp === 'yn' || exp === 'yesno') {
      const yn = normalizeYesNo?.(sRaw) || (yesRX.test(sRaw) ? 'yes' : (noRX.test(sRaw) ? 'no' : ''));
      if (yn) { out = yn; } else {
        setMicStatus('🛡️ Expecting yes or no'); transcribing = false; ensureLoop(); return;
      }
    } else if (exp === 'number') {
      const digitish = sRaw.replace(/[^\d-]/g, '');
      if (digitish && !isNaN(Number(digitish))) {
        out = String(Number(digitish));
      } else {
        const low = sRaw.toLowerCase();
        const hit = Object.keys(numWord0to10).find(k => new RegExp(`\\b${k}\\b`).test(low));
        if (hit != null) out = String(numWord0to10[hit]);
      }
      if (!out) { setMicStatus('🛡️ Say a single number'); transcribing = false; ensureLoop(); return; }
    } else if (exp === 'letter') {
      // normalizeLetterWord handles “the letter C”, “see”, “cee”, “C sound”
      const norm = (typeof normalizeLetterWord === 'function') ? normalizeLetterWord(sRaw) : null;
      out = norm || (letterNameMap[sRaw.toLowerCase().trim()] || (sRaw.match(/[a-z]/i)?.[0] || '')).toLowerCase();
      if (out) out = out[0];
      if (!out) { setMicStatus('🛡️ Say a single letter'); transcribing = false; ensureLoop(); return; }
    }

    // 2) After successful extraction, optionally apply a soft length cap to filter clear mismatches
    // (But do NOT drop if we already extracted a valid short value.)
  }

  if (window.DEBUG_SR) console.debug('[sr] accept →', {why, text: out});

  // 2) Emit the (possibly normalized) value safely and cooldown VAD a bit
  try { emitFinalSafely(out); } catch (e) { console.warn('[sr] acceptNow emit failed', e); }
  setMicStatus('Heard you.');
  hardMuteUntil  = Math.max(hardMuteUntil, Date.now() + CFG.COOLDOWN_AFTER_ACCEPT_MS);
  vadFreezeUntil = Date.now() + 350;
  transcribing   = false;
}

// Optional pretty label if you ever want it elsewhere
async function hasMic() {
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    return devs.some(d => d.kind === 'audioinput');
  } catch { return false; }
}
function activeLangLabel() {
  const tag = activeLangTag();              // e.g., "vi-VN"
  const short = tag.split('-')[0];          // "vi"
  const pretty = { en:'English', vi:'Tiếng Việt', es:'Español', ja:'日本語', ko:'한국어', zh:'中文' }[short] || tag;
  return `${pretty} · ${tag}`;
}
function secureContextOK(){ try{ if (window.isSecureContext) return true; const h=location.hostname; return location.protocol==='https:'||h==='localhost'||h==='127.0.0.1'||h==='::1'||h==='[::1]'; }catch{ return false; } }
async function getMicStream(){ return await navigator.mediaDevices.getUserMedia(audioConstraints); }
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

 // --- Script detection (Unicode-aware) ---
const RX = {
  han:  /\p{Script=Han}/u,        // Chinese/Japanese Kanji
  hira: /\p{Script=Hiragana}/u,
  kana: /\p{Script=Katakana}/u,
  hang: /\p{Script=Hangul}/u,
  latin:/\p{Script=Latin}/u,
};

function shortFromTag(tag){ return String(tag||activeLangTag()||'en-US').split('-')[0].toLowerCase(); }

/** Ensure transcript matches the expected language's script. */
function langScriptOK(text, tag){
  const s = String(text||'').trim();
  if (!s) return false;
  const L = shortFromTag(tag);

  // Always allow pure digits like "7"
  if (/^\d{1,6}$/.test(s)) return true;

  // Latin-family: forbid CJK/Hangul; require at least one Latin letter (or digit)
  if (L === 'en' || L === 'es' || L === 'vi') {
    if (RX.han.test(s) || RX.hira.test(s) || RX.kana.test(s) || RX.hang.test(s)) return false;
    return RX.latin.test(s) || /\d/.test(s);
  }
  if (L === 'ja') return RX.hira.test(s) || RX.kana.test(s) || RX.han.test(s);
  if (L === 'ko') return RX.hang.test(s);
  if (L === 'zh') return RX.han.test(s);

  return true; // fallback
}

// TIGHTER quick answers: digits, single Latin letter (for Latin langs), yes/no, small number words

const SMALL_NUM_WORD = /^(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)$/i;

function stripEdgePunct(s){ return String(s||'').replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu,''); }

function isQuickAnswer(t, langTag) {
  const s = stripEdgePunct(t).trim().toLowerCase();
  if (!s) return false;

  const L = shortFromTag(langTag);
  const st = (typeof getState === 'function') ? (getState() || {}) : {};
  const exp = (st._expectType || st?.pendingQ?.expectType || 'word').toLowerCase();

  // --- YES/NO: only when we expect YN
  if (exp === 'yn') {
    return /^(yes|no|yep|nope|yeah|ok|okay)$/i.test(s) && ['en','es','vi'].includes(L);
  }

  // --- NUMBER: only when we expect number
  if (exp === 'number') {
    if (/^\d{1,3}$/.test(s)) return true;                 // 0–999 digits
    if (SMALL_NUM_WORD.test(s)) return L === 'en';        // “one…ten” (English words)
    return false;
  }

  // --- LETTER/PHONEME: only when we expect a letter
  if (exp === 'letter') {
    // /b/ or bare letter
    if (/^\/?[a-z]\/?$/i.test(s)) return ['en','es','vi'].includes(L);
    // single Unicode letter, but keep to Latin languages
    if (/^\p{L}$/u.test(s)) return ['en','es','vi'].includes(L) && RX.latin.test(s);
    // conservative kid phonics (optional)
    if (/^(buh|mmm+|shh+|uhh+|bah|mah)$/i.test(s)) return ['en','es','vi'].includes(L);
    return false;
  }

  // --- WORD (default): quick answers should not be tiny/noisy tokens
  // Reject single letters & tiny fragments to avoid noise passing as a "word"
  const core = s.replace(/[^a-z0-9]/gi, '');
  if (core.length < 3) return false;

  // Don’t let YES/NO/LETTER patterns sneak in when exp === 'word'
  if (/^(yes|no|yep|nope|yeah|ok|okay)$/i.test(s)) return false;
  if (/^\/?[a-z]\/?$/i.test(s)) return false;
  if (/^\p{L}$/u.test(s)) return false;

  // Not strictly “quick”, but allow short valid words here if you want:
  // return true;  // or keep false to reserve "quick answer" for structured cases
  return false;
}

// --- expectation-aware tiny normalizer (numbers & letters) ---
function normalizeByExpectation(text) {
  const exp = (getState()?._expectType || '').toLowerCase();
  let s = String(text || '').trim().toLowerCase()
    .replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu,''); // edge punct

  if (exp === 'number') {
    const numMap = {
      'oh':'0','o':'0','zero':'0',
      'one':'1','won':'1','juan':'1',
      'two':'2','to':'2','too':'2','tu':'2',
      'three':'3','tree':'3',
      'four':'4','for':'4','fore':'4',
      'five':'5','fiv':'5','fie':'5',
      'six':'6','sicks':'6',
      'seven':'7',
      'eight':'8','ate':'8',
      'nine':'9'
    };
    if (numMap[s]) return numMap[s];
  }

  if (exp === 'letter') {
    const letterMap = {
      'a':'a','ay':'a',
      'bee':'b','be':'b','buh':'b',
      'see':'c','sea':'c','cee':'c','si':'c',
      'dee':'d',
      'ee':'e','e':'e',
      'eff':'f',
      'gee':'g',
      'aitch':'h','h':'h',
      'eye':'i','i':'i',
      'jay':'j',
      'kay':'k',
      'ell':'l',
      'em':'m',
      'en':'n',
      'oh':'o','owe':'o','o':'o',
      'pee':'p',
      'queue':'q','cue':'q',
      'are':'r','ar':'r',
      'ess':'s',
      'tee':'t',
      'you':'u','u':'u',
      'vee':'v',
      'double u':'w','double-you':'w','w':'w',
      'ex':'x',
      'why':'y',
      'zee':'z','zed':'z'
    };
    if (letterMap[s]) return letterMap[s];
    // If they literally said a single letter plus a trailing vowel ("ba", "be", …) use the first char.
    if (/^[a-z][aeiou]$/.test(s)) return s[0];
  }

  return text;
}

// --- run /decode and /transcribe in parallel and pick the winner ---


function passesLangGuard(text){
  const s = String(text||'').trim();
  if (/^\d{1,6}$/.test(s)) return true; // digits ok
  return /\p{L}/u.test(s);
}
function hashText(s){
  let h = 2166136261 >>> 0;
  for (let i=0;i<s.length;i++){ h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16);
}

/* expecting window and tts coordination */
function looksLikeQuestion(txt){ const s=String(txt||'').toLowerCase(); return s.includes('?') || /^(what|which|when|where|why|how|can you|could you|spell|say|count|find|choose|tell me|what is)\b/.test(s); }
// --- Soft-accept / buffer for near-window utterances ---
let __pendingUtter = null, __pendingUntil = 0;
window.addEventListener('expecting:start', () => {
  if (__pendingUtter && Date.now() <= __pendingUntil) {
    if (window.DEBUG_SR) console.debug('[sr] replay buffered', __pendingUtter);
    emitFinalSafely(__pendingUtter);         // existing helper you already use
    __pendingUtter = null; __pendingUntil = 0;
  }
});

function deriveExpTypeFromPrompt() {
  const t = String((lastCoachText || (getState?.().lastCoach) || '')).toLowerCase();
  if (/what\s+sound(?:\s+does)?\s+(?:the\s+)?letter\s+[a-z]/.test(t)) return 'letter';
  if (/\b(how\s+many|count\s+the)\b/.test(t)) return 'number';
  if (/what\s+(?:number\s+)?comes\s+after\s+\d+/.test(t)) return 'number';
  return 'word';
}

function speechiness(analyser, buf) {
  // assumes buf is Float32Array of time-domain data already filled
  // quick-and-dirty band energy split using zero-crossing + RMS heuristic
  let sum = 0, zc = 0;
  for (let i = 1; i < buf.length; i++) {
    sum += buf[i]*buf[i];
    if ((buf[i-1] <= 0 && buf[i] > 0) || (buf[i-1] >= 0 && buf[i] < 0)) zc++;
  }
  const rms = Math.sqrt(sum / buf.length);             // 0..~1
  const zcr = zc / buf.length;                         // ~0.02..0.2 for speech
  // combine: punish ultra-low ZCR (hum) and ultra-high ZCR (white noise)
  const zOK = (zcr > 0.015 && zcr < 0.20) ? 1 : 0.5;
  // speech score
  return rms * zOK;
}

function maybeAcceptOrBuffer(text, why){
  const now = Date.now();
  const inWin = expectUntil && (now < expectUntil);
  if (inWin) {            // only accept if we’re actually expecting
    acceptNow(text, why || 'expecting');
    return;
  }
  // otherwise, buffer briefly and do NOT emit speech:final
  __pendingUtter = String(text || '');
  __pendingUntil = now + 1000;          // small grace in case a window opens
  setMicStatus('🎤 Listening');
  transcribing = false;
  ensureLoop();
}

// ---- Quick-answer decoder (yn / number / letter) ----
const YES_SET = new Set(['yes','y','yeah','yep','sure','ok','okay','true']);
const NO_SET  = new Set(['no','n','nope','false']);

const NUM_WORDS = {
  zero:0, one:1, two:2, three:3, four:4, five:5, six:6, seven:7, eight:8, nine:9, ten:10,
  eleven:11, twelve:12, thirteen:13, fourteen:14, fifteen:15, sixteen:16,
  seventeen:17, eighteen:18, nineteen:19, twenty:20
};

const LETTER_SYNONYMS = {
  a:["a","ay","eh","ei","alpha"], b:["b","bee","be","buh","bravo"],
  c:["c","see","cee","charlie"],  d:["d","dee","di","delta"],
  e:["e","ee","echo"],            f:["f","ef","eff","foxtrot"],
  g:["g","gee","ji","golf"],      h:["h","aitch","hotel"],
  i:["i","eye","india"],          j:["j","jay","juliet","juliett"],
  k:["k","kay","kilo"],           l:["l","el","lima"],
  m:["m","em","mike"],            n:["n","en","november"],
  o:["o","oh","oscar"],           p:["p","pee","papa"],
  q:["q","cue","queue","quebec"], r:["r","ar","romeo"],
  s:["s","ess","sierra"],         t:["t","tee","tango"],
  u:["u","you","uniform"],        v:["v","vee","victor"],
  w:["w","double u","whiskey","whisky"],
  x:["x","ex","x-ray","xray"],    y:["y","why","yankee"],
  z:["z","zee","zed","zulu"]
};

function normalizeLetterWord(text){
  const s = (text||'').toLowerCase().trim();
  const m1 = s.match(/(?:^|\b)(?:the\s+)?letter\s+([a-z])\b/);
  if (m1) return m1[1];
  const m2 = s.match(/^([a-z])\s*(?:sound)?$/);
  if (m2) return m2[1];
  for (const [k,arr] of Object.entries(LETTER_SYNONYMS)){
    if (arr.includes(s)) return k;
  }
  return null;
}

// Drop STT/decoder text if it matches our own TTS within a short window
function shouldDropAsEcho(text) {
  try {
    const winMs = (CFG?.ECHO_TEXT_WINDOW_MS ?? 3500);   // tune: 3000–4500
    if (!text || !lastTtsEndedAt || (Date.now() - lastTtsEndedAt) > winMs) return false;

    const st = (typeof getState === 'function' ? (getState() || {}) : {});
    const coach = (st.lastCoach || '').toString();
    if (!coach) return false;

    const sig = (s) => s.toLowerCase().replace(/[^\p{L}\d]/gu,'').slice(0, 48);
    const a = sig(text), b = sig(coach);
    if (!a || !b) return false;

    // close match either way (handles short answers embedded in the prompt)
    return a === b || b.includes(a) || a.includes(b);
  } catch { return false; }
}

window.addEventListener('coach:utterance', (e) => {
  lastCoachText = (e?.detail || '').toString();
  lastCoachAt   = Date.now();
  // Always extend the expect window on a fresh question (don’t rely on it being zero)
  if (looksLikeQuestion(lastCoachText)) {
    const now = Date.now();
    const target = now + 6000; // 6s expect window
    expectUntil = Math.max(expectUntil || 0, target);
    // 🔺 If AUTO_MIC killed the mic during TTS, bring it back now
   if (AUTO_MIC && !stream && !raf) {
     start().catch(()=>{});
   }
  }
});

// ✅ keep this exact version in sr.js
// Don’t stop the loop — just pause acceptance and hard-mute mic

// put this near the bottom of sr.js (once), after start()/stop() are defined
if (!window.__sunnyMicHotplug) {
  window.__sunnyMicHotplug = true;
  navigator.mediaDevices?.addEventListener?.('devicechange', async () => {
    if (await hasMic()) {
      setMicStatus('🎙️ Microphone detected — reconnecting…');
      // only rebuild if graph isn’t live
      if (!stream || !analyser) { try { await start(); } catch {} }
    } else {
      setMicStatus('⚠️ Microphone disconnected');
      stop(); // releases tracks & turns off the mic indicator
    }
  });
}
// When Sunny speaks, kill the mic so TTS can't echo into it AND the indicator turns off
window.addEventListener('tts:started', () => {
  pausedByTTS = true;
  hardMuteUntil = Number.MAX_SAFE_INTEGER;
  if (raf) { cancelAnimationFrame(raf); raf = 0; }
  if (AUTO_MIC) stopMicTracks();
  baseline = 0.006;
  lastVoiceTs = Date.now();
  const L = activeLangTag?.() || 'en-US';
  setMicStatus(`🔈 Sunny is speaking… [${L}]`);
});

// Stronger post-TTS echo guard + safe reopen
window.addEventListener('tts:ended', async () => {
  const now = Date.now();

  // Collapse duplicate 'ended' events
  if (CFG?.DEBOUNCE_TTS_ENDED_MS && (now - lastTtsEndedAt) < CFG.DEBOUNCE_TTS_ENDED_MS) return;

  // Briefly freeze VAD right after TTS to avoid pre-roll pickup
  vadFreezeUntil = now + (CFG?.VAD_FREEZE_AFTER_TTS_MS ?? 300);

  // Mark TTS end (used by shouldDropAsEcho and other guards)
  lastTtsEndedAt = now;

  // Compute a robust hard-mute window (min 2200ms, tunable via CFG)
  const baseMute     = (CFG?.TTS_POST_HARD_MUTE_MS ?? TTS_ECHO_GUARD_MS ?? 1200);
  const minEchoMute  = (CFG?.ECHO_MUTE_MS ?? 2200); // <- raise this for echoey rooms (e.g., 2400–2800)
  let   muteMs       = Math.max(baseMute, minEchoMute);

  // If no direct question was asked (story/monologue), extend a bit more
  let asked = false;
  try {
    const st = (getState?.() || {});
    asked = (typeof looksLikeQuestion === 'function' ? !!looksLikeQuestion(st.lastCoach) : false) || !!st.pendingQ;
  } catch {}
  if (!asked) muteMs = Math.max(muteMs, (CFG?.MONOLOGUE_ECHO_MUTE_MS ?? 2600));

  // Apply mute window
  hardMuteUntil = now + muteMs;

  // Keep/extend expect window only when a real question was asked
  try {
    const st = (getState?.() || {});
    if (asked) {
      const keepMs = (CFG?.EXPECT_AFTER_TTS_MS ?? 6000);
      expectUntil  = Math.max(expectUntil || 0, now + keepMs);
    }
  } catch {}

  // UI + state
  pausedByTTS = false;
  setMicStatus('🎤 Listening');

  // Defer reopening mic until hard mute expires
  if (_ttsOpenTimer) { try { clearTimeout(_ttsOpenTimer); } catch {} _ttsOpenTimer = null; }
  const delay = Math.max(0, hardMuteUntil - Date.now());
  _ttsOpenTimer = setTimeout(() => {
    _ttsOpenTimer = null;
    if (expectUntil && Date.now() < expectUntil) openGate();
  }, delay);

  ensureLoop();

  // Auto start stream if needed
  if (AUTO_MIC && !stream) { try { await start(); } catch {} }

  if (window.DEBUG_SR) {
    console.debug('[sr] tts:ended', {
      now,
      expectUntil,
      hardMuteUntil,
      muteMs
    });
  }
});

window.addEventListener('expecting:start', async (e) => {
  const ms = Number(e?.detail?.ms || 0);
  // If caller provides a duration, honor it; otherwise fall back to policy
  const extra = (CFG.EXPECT_AFTER_COACH_MS || CFG.QUICK_AFTER_TTS_MS || 4000);
  expectUntil = Date.now() + (ms || extra);
  // If we killed the loop during TTS, ensure it's back up
  if (AUTO_MIC && !stream && !raf) await start();
  ensureLoop(); // <— guarantee the RAF is running
});

window.addEventListener('expecting:stop', () => {
  expectUntil = 0;
  if (AUTO_MIC) setTimeout(() => { if (!recording) stop(); }, 1200);
});
let __lastQuickSig = '', __lastQuickAt = 0;

window.addEventListener('ctrl:turn:begin', (e) => {
  __lastQuickSig = '';
  __lastQuickAt  = 0;
  // so onRecordingStop can drop utterances that started before the *current* turn
  lastTurnBeginAt = Number(e?.detail?.ts || Date.now());
});

window.addEventListener('sr:hold', (e) => {
// storytelling / monologue: suppress reopen longer
const now = Date.now();
hardMuteUntil = Math.max(hardMuteUntil, now + 2400);
// If we were mid-recording, stop and drop that snippet.
 if (recording) { try { mediaRec?.stop(); } catch {} }
});

/* public API */

export async function start(){
  // Allow init even while TTS is active; acceptance is still gated by hardMuteUntil
  if (raf && analyser && stream) return;

  if (!(await hasMic())) {
    toast('⚠️ No microphone detected. Plug in or enable a mic.');
    setMicStatus('⚠️ No microphone detected');
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) { toast('This browser does not support microphone capture.'); return; }
  if (!secureContextOK()) console.warn('[sr] Not a secure context; some browsers block mic outside HTTPS/localhost.');

  try {
    // 1) Stream + AudioContext
    if (!stream) stream = await getMicStream();
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') { try { await ctx.resume(); } catch {} }
    if (stream.getAudioTracks().some(t => t.readyState !== 'live')) stream = await getMicStream();

    // 2) (Re)build nodes safely — avoid double connections
    if (!source) {
      source = ctx.createMediaStreamSource(stream);
    } else {
      try { source.disconnect(); } catch {}
    }

    // If we already had filters/dest from a prior start, disconnect them
    try { hp?.disconnect(); } catch {}
    try { comp?.disconnect(); } catch {}
    try { tilt?.disconnect(); } catch {}
    try { analyser?.disconnect(); } catch {}
    try { dest?.disconnect?.(); } catch {} // (MediaStreamDestination has no disconnect; safe to call guarded)

    // Create (or reuse) analysis node
    if (!analyser) {
      analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.8;
    }

    // Front-end cleaning chain (recreate fresh each start to ensure clean graph)
    hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 100;         // cut rumble/hum

    comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -58;
    comp.knee.value = 20;
    comp.ratio.value = 2.5;
    comp.attack.value = 0.003;
    comp.release.value = 0.08;

    tilt = ctx.createBiquadFilter();
    tilt.type = 'highshelf';
    tilt.frequency.value = 2500;
    tilt.gain.value = 0;            // mild HF lift helps STT on many mics

    micGain = ctx.createGain();
    micGain.gain.value = 4.0;  // ~+18 dB to start; we’ll auto-trim below

    comp.connect(micGain);
    micGain.connect(tilt);

    // Processed stream for MediaRecorder
    dest = ctx.createMediaStreamDestination();
    recordStream = dest.stream;           // <- prefer this when recording
    try { window.__sunnySrDest = dest; } catch {}

    // 3) Wire: source → hp → comp → tilt → [analyser + dest]
    source.connect(hp);
    hp.connect(comp);
    comp.connect(tilt);
    tilt.connect(analyser);
    tilt.connect(dest);

    console.debug('[sr] chain wired → hp→comp→tilt→(analyser+dest)', {
    hpFreq: hp.frequency.value, comp: {
    threshold: comp.threshold.value,
    knee: comp.knee.value,
    ratio: comp.ratio.value
    },
    tilt: { freq: tilt.frequency.value, gain: tilt.gain.value },
    destOK: !!dest, analyserOK: !!analyser
    });
    // 4) Kick VAD loop (hardMuteUntil gates openGate)
    loop();
  } catch (err) {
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

export function stop(){
  // Stop the RAF/VAD loop
  try { if (raf) { cancelAnimationFrame(raf); raf = 0; } } catch {}

  // Stop any active recording cleanly
  try {
    if (recording) { mediaRec?.stop(); }
  } catch {}
  recording = false;
  try { mediaRec && (mediaRec.ondataavailable = null, mediaRec.onstop = null); } catch {}
  mediaRec = null;
  chunks = [];
  if (recordMaxTimer) { try { clearTimeout(recordMaxTimer); } catch {} recordMaxTimer = null; }

  // Reset per-utterance state
  lastVoiceTs = 0;

  // Disconnect custom processing nodes (safe even if null)
  try { source?.disconnect(); } catch {}
  try { hp?.disconnect(); } catch {}
  try { comp?.disconnect(); } catch {}
  try { tilt?.disconnect(); } catch {}
  try { analyser?.disconnect(); } catch {}

  // Release mic tracks and close AudioContext (also nulls some refs)
  stopMicTracks(); // your helper stops tracks, disconnects nodes, and ctx.close()

  // Clear our references so start() can rebuild a fresh graph
  source = analyser = null;
  try { dest = null; } catch {}
  try { hp = comp = tilt = null; } catch {}
  try { if (ctx && ctx.state !== 'closed') { ctx.close(); } } catch {}
  ctx = null;
  stream = null;

  setMicStatus('🎙️ Mic idle');
}

/* VAD loop */
function loop(){
  if (!_rafRunning) _rafRunning = true;
  let buf = null;
  let hotFrames = 0, speechFrames = 0;
  const tick = () => {
    if (!_rafRunning) return;
    raf = requestAnimationFrame(tick);

    // If audio graph is torn down (e.g., during TTS), idle gracefully
    if (!analyser) {
      setMicStatus('🎙️ Mic idle'); // harmless, throttled
      return;
    }

    // (Re)allocate buffer if analyser exists or fftSize changed
    if (!buf || buf.length !== analyser.fftSize) {
      buf = new Float32Array(analyser.fftSize);
    }

    // --- analyser frame ---
    analyser.getFloatTimeDomainData(buf);

    // 1) RMS first
    let sum = 0;
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    const rms = Math.sqrt(sum / buf.length);

    // --- AUTO-TRIM BLOCK HERE ---
    if (micGain) {
      const TARGET = 0.012;                         // comfy analyser RMS for speech
      const TOO_LOW  = TARGET * 0.5;                // 0.006
      const TOO_HIGH = TARGET * 2.0;                // 0.03
      const g = micGain.gain.value;

    if (rms && !recording) {                      // adjust only when not recording
      if (rms < TOO_LOW && g < 24) {
        micGain.gain.value = Math.min(24, g * 1.10); // +10% step up
      } else if (rms > TOO_HIGH && g > 0.5) {
        micGain.gain.value = Math.max(0.5, g * 0.90); // -10% step down
      }
      }
    }
  // --- END AUTO-TRIM ---

    // 2) Speechiness second
    const spRaw = speechiness(analyser, buf);
    const sp    = Math.max(0, Math.min(1, spRaw)); // clamp 0..1

    const now = Date.now();

    // 3) Baseline: self-calibrate, but never drop to zero; freeze while speaking/tts
    if (!recording && !pausedByTTS && now > vadFreezeUntil) {
      baseline = (baseline * 0.97) + (rms * 0.03);
      if (baseline < 0.0006) baseline = 0.0006;
if (baseline > 0.012)  baseline = 0.012;  // lower cap so thr can be beaten
    }
    // bootstrap baseline if unset/invalid so early syllables aren’t clipped
    if (!Number.isFinite(baseline) || baseline <= 0) {
      baseline = Math.max(0.0012, rms);
    }

    // 4) Expect-aware threshold (easier right after a question)
    const inExpect = !!(expectUntil && now < expectUntil);
    const sinceAsk = now - (lastCoachAt || 0);
    const quickAfterAsk = (sinceAsk > 200 && sinceAsk < 12000);

   // Thresholds
const thrBase = Math.max(CFG.VAD_MIN_RMS, baseline * CFG.VAD_MARGIN);
const thr     = (inExpect || quickAfterAsk) ? (thrBase * 0.9) : thrBase; // soften a bit when expecting

// combine energy + speechiness (your speechiness scale is very small, ~0–0.03)
const ratio    = thr > 0 ? (rms / thr) : 0;
const rmsAbove = rms > thr;

// Soft speechiness: treat tiny >0.8% as “some voicing”
const spSoftMin = (inExpect || quickAfterAsk) ? CFG.SPEECHINESS_SOFT_MIN_EXPECT : CFG.SPEECHINESS_SOFT_MIN;
const spAbove   = CFG.USE_SPEECHINESS ? (sp > spSoftMin) : true;

// A blended score: good energy alone OR modest energy + some voicing
//  - ratio contributes linearly
//  - speechiness gets amplified because its native range is tiny
const gateScore = ratio * (1.0 + CFG.SPEECHINESS_WEIGHT * sp);

// Final “hot” decision
const above =
  rmsAbove                                      // clear energy win
  || (gateScore > CFG.GATE_SCORE)               // blended win
  || (spAbove && (rms > thr * 0.85));           // voiced & close to threshold

    // Status (throttled inside setMicStatus)
    if (!pausedByTTS) {
      const L = activeLangTag();
      const badge = `[${L}]`;
      setMicStatus(
        recording ? `🎤 Hearing ${vuBar(ratio)} ${badge}`
                  : `🎤 Listening ${vuBar(ratio)} ${badge}`
      );
    }

    // --- not recording: look for start
    if (!recording) {
      // Hard mute (during/just after TTS)
      if (now < hardMuteUntil || now < vadFreezeUntil) {
        setMicStatus('⏳ Cooldown…');
        return;
      }

      // Count consecutive hot frames; open sooner when in/near expect
     hotFrames = above ? (hotFrames + 1) : 0;

const expectingWin = (expectUntil && now < expectUntil) &&
                     (looksLikeQuestion(lastCoachText) || !!(getState?.().pendingQ));

const needFrames = expectingWin ? Math.max(2, CFG.OPEN_HOT_FRAMES - 1)  // open quicker when expecting
                                : CFG.OPEN_HOT_FRAMES;

// ... after computing expectingWin/canFreeTalk/needFrames
if (hotFrames >= needFrames) {
  const canFreeTalk = !expectingWin && (now - lastTtsEndedAt) > CFG.TS_FREE_TALK_DELAY_MS;
  if (expectingWin || canFreeTalk) {
    // NEW: don’t reopen while stopping, or inside cooldown
    if (recPhase === 'idle' && now > gateJustClosedUntil) {
      speechFrames = 0;
      openGate();
    }
  }
  hotFrames = 0;
}
      return;
    }

    // --- recording == true: track speech / decide end
if (above) {
  speechFrames++;
  lastVoiceTs = 0;
} else {
  if (!lastVoiceTs) lastVoiceTs = now;

  // expect-aware min frames (lower during expect)
  const _asked = (looksLikeQuestion(lastCoachText) || !!(getState?.().pendingQ));
  const inHotExpect =
    (now < expectUntil) ||
    (_asked && ((now - lastTtsEndedAt) <= CFG.QUICK_AFTER_TTS_MS));

  const minFrames = inHotExpect ? 1 : CFG.MIN_SPEECH_FRAMES;

  // end of utterance
  if (now - lastVoiceTs > CFG.VAD_RECENT_MS) {
    closeGate(speechFrames >= minFrames);
  }

  // hard cap
  if (recordStartedAt && (now - recordStartedAt) > CFG.MAX_UTTER_MS) {
    closeGate(true);
  }
}

  // Downsampled VAD logging (respects CFG.VAD_LOG_EVERY_N_FRAMES)


  // --- accumulate per-take metrics (safe + robust) ---
  if (currentTake && recPhase === 'recording') {
    const nowTs  = performance.now();
    const prevTs = _lastFrameTs || nowTs;
    let dt = nowTs - prevTs;

     // If a big gap sneaks in (tab suspended etc), ignore it
    if (!Number.isFinite(dt) || dt < 0 || dt > 200) dt = 16;
    
    // Normal clamp for jitter
    dt = Math.max(10, Math.min(40, dt)); 
    _lastFrameTs = nowTs;

    currentTake.totalMs     += dt;
    currentTake.totalFrames += 1;
    currentTake.maxRms       = Math.max(currentTake.maxRms, rms);
    currentTake.sumRms      += rms;
    currentTake.lastThr      = thr;

    // ---------- VAD voiced accumulation ----------
    {
      // Count as "voiced" if clearly above threshold OR has a clear spectral peak
// --- accumulate per-take metrics (inside: if currentTake && recPhase === 'recording') ---
const VOICE_MULT = 1.08;
const SP_MIN     = 0.008;

const aboveByMult = rms > Math.max(thr * VOICE_MULT, thr + 0.0008);
const hasPeak     = sp >= SP_MIN;

if (aboveByMult || hasPeak) {
  currentTake.voicedMs     += dt;
  currentTake.voicedFrames += 1;
}

      // Be robust to missing values
      const _thr = typeof thr === 'number' ? thr : 0.01;
      const _rms = typeof rms === 'number' ? rms : 0;
      const _sp  = typeof sp  === 'number' ? sp  : 0;


      if (recording && (aboveByMult || hasPeak)) {
        currentTake.voicedMs     += dt;
        currentTake.voicedFrames += 1;
      }
    }
  } // ← close: if (currentTake && recPhase === 'recording')

  // ---------- DIAG: rate-limited VAD stats (every ~500ms) ----------
  {
    const tNow = performance.now();
    if (!diag._lastVAD || (tNow - diag._lastVAD) > 500) {
      diag._lastVAD = tNow;

      const vf = currentTake?.voicedFrames ?? 0;
      const tf = currentTake?.totalFrames  ?? 0;
      const vm = Math.round(currentTake?.voicedMs ?? 0);
      const tm = Math.round(currentTake?.totalMs  ?? 0);
      const mR = Number(currentTake?.maxRms ?? 0);

      logVAD({
        recPhase,
        rms: +(rms ?? 0).toFixed?.(5) ?? 0,
        thr: +(thr ?? 0).toFixed?.(5) ?? 0,
        voicedFrames: vf,
        totalFrames: tf,
        voicedMs: vm,
        totalMs: tm,
        maxRms: +mR.toFixed(4),
        hotFrames: (typeof hotFrames === 'number' ? hotFrames : 0),
        speechFrames: (typeof speechFrames === 'number' ? speechFrames : 0)
      });
    }
  }

  // ---------- Idle loop guard (do NOT stop if we’re expecting to listen soon) ----------
  {
    const nowMs = Date.now();
    const expectingSoon =
      (expectUntil && nowMs < expectUntil) ||
      ((nowMs - (lastTtsEndedAt || 0)) <= (CFG?.QUICK_AFTER_TTS_MS || 1800));

    const gateHoldActive = (typeof gateJustClosedUntil === 'number') && (nowMs < gateJustClosedUntil);

    const __s = (getState?.() || {});
if (!recording && !transcribing && recPhase === 'idle' && !__s.talking && !__s.cooldown && !expectingSoon && !gateHoldActive) {
  stopLoop();
}
  }
}; // ← close tick()

// IMPORTANT: kick off the self-scheduling tick exactly once
tick();
} // ← close function loop()  

/* Recorder */
// --- Single-shot final emitter to the app ---
function _emitFinalOnce(source /* 'decode' | 'stt' */, payload = {}) {
  if (__emitted) return false;
  __emitted = true;

  const takeType = (currentTake && currentTake.expectType) || expectType; // per-take snapshot
  const cand = {
    route: source,                 // 'decode' or 'stt'
    type:  takeType || 'open',     // 'letter' | 'word' | etc.
    text:  payload.text || '',     // human-readable form
    value: payload.value ?? null,  // structured value (e.g., 'b')
    conf:  payload.conf ?? 1
  };

  try {
    window.dispatchEvent(new CustomEvent('speech:final', { detail: cand }));
    if (window.DEBUG_SR) console.debug('[sr] dispatch-speech-final', cand);
  } catch (_) {}

  return true;
}
// Unique-ish id for takes
function ensureLoop() {
  if (_rafRunning) return;
  _rafRunning = true;

  function step() {
    if (!_rafRunning) return;         // stopped elsewhere
    try {
      if (typeof loop === 'function') loop();
    } catch (err) {
      console.warn('[sr] loop() error (continuing)', err);
    } finally {
      if (_rafRunning) raf = requestAnimationFrame(step);
    }
  }

  raf = requestAnimationFrame(step);
}

function stopLoop() {
  if (!_rafRunning) return;
  _rafRunning = false;
  if (raf) cancelAnimationFrame(raf);
  raf = 0;
}

function openGate() {
  // prevent re-entrancy while stopping or already recording
  if (recPhase !== 'idle' || recording || !stream) return;

  const now = Date.now();
  if (lastTtsEndedAt && (now - lastTtsEndedAt) < TTS_ECHO_GUARD_MS) return; // don't open yet
  if (now < hardMuteUntil || now < vadFreezeUntil || now < gateJustClosedUntil) return;

  try {
    // RTC-only: mark the gate as open for echo-guard/expect logic,
    // but DO NOT create/start MediaRecorder.
    recPhase = 'recording';
    __emitted = false;

    // Update current expectation from state so controller UI stays in sync
    try {
      const { exp, meta } = _expFromState();
      setExpect(exp, meta);
      const expectType = getExpectTypeSafe?.() || exp || 'word';
      try {
        window.dispatchEvent(new CustomEvent('sr:listening', {
          detail: { ts: Date.now(), expectType }
        }));
      } catch {}
    } catch {}

    // UI hint: we're listening via RTC
    setMicStatus('🎙️ Listening (RTC)');
    recordStartedAt = Date.now();

    // Keep RAF/VAD loop alive for levels/echo guard (safe no-op if already running)
    ensureLoop();

    // NOTE: No MediaRecorder, no /decode or /transcribe. RTC server_VAD handles input.
  } catch (err) {
    console.warn('[sr] openGate (RTC-only) error', err);
    recPhase = 'idle';
    setMicStatus('🎙️ Recorder error');
  }
}


// Make ensureLoop idempotent (avoid double "start RAF" logs)

let _rafId = 0;
let _rafRunning = false;

// RTC-only close: no MediaRecorder, no /decode or /transcribe.
// Always unwind and keep the app responsive.
function closeGate(looksSpeech = true) {
  try { lastTakeSpeechy = !!looksSpeech; } catch {}
  const getSafe = (fn, fb=null) => { try { return fn(); } catch { return fb; } };

  const expectType   = getSafe(() => getExpectTypeSafe());
  const now          = Date.now();
  const startedAt    = (typeof recordStartedAt === 'number') ? recordStartedAt : 0;
  const sinceStart   = startedAt ? (now - startedAt) : 9e9;
  const ttsEndedAt   = (typeof lastTtsEndedAt === 'number') ? lastTtsEndedAt : 0;
  const quickAfterMs = (typeof CFG?.QUICK_AFTER_TTS_MS === 'number') ? CFG.QUICK_AFTER_TTS_MS : 1800;
  const stillExpect  = (typeof expectUntil === 'number' && now < expectUntil) || ((now - ttsEndedAt) <= quickAfterMs);
  const MIN_LISTEN_MS = 900;

  // Diagnostics (kept compact; no chunk/currTake references)
  try {
    diag('closeGate', {
      looksSpeech, recPhase, recording,
      sinceStart, expectType
    });
  } catch {}

  // Grace window: ignore very early silence while we're still expecting
  if (!looksSpeech && stillExpect && sinceStart < MIN_LISTEN_MS) {
    if (window.DEBUG_SR) console.debug('[sr] closeGate: ignore early silence', { sinceStart, MIN_LISTEN_MS, recPhase, recording });
    return; // keep "listening" via RTC
  }

  // Transition to idle (RTC handles VAD; we do not flush/stop any MediaRecorder)
  try { clearTimeout(recordMaxTimer); } catch {}
  try { recording = false; } catch {}
  try { recPhase = 'idle'; } catch {}
  try { setMicStatus('✅ Ready'); } catch {}

  // Non-blocking unwind: ALWAYS reopen soon so RTC can catch the next utterance
  try {
    if (typeof reopenSoon === 'function') {
      reopenSoon();
    } else {
      if (typeof openGate === 'function') openGate();
      if (typeof ensureLoop === 'function') ensureLoop();
    }
  } catch (e) {
    console.warn('[sr] closeGate (RTC-only) reopen error', e);
    // Best-effort: try to keep loop alive even if reopenSoon is missing
    try { if (typeof ensureLoop === 'function') ensureLoop(); } catch {}
  }

  if (window.DEBUG_SR) console.debug('[sr] closeGate ⏹ (RTC-only) looksSpeech=', looksSpeech, 'expectType=', expectType);
}



/* Recorder → /transcribe */
let expectType = 'word';
let expectPayload = {};
let __emitted = false;
export function setExpect(type = 'word', payload = {}) {
  expectType = type;
  expectPayload = payload || {};
  // 🔎 instrumentation: confirm who sets what, when
  try { if (window.DEBUG_SR) console.debug('[sr] expect:set', { type, payload }); } catch {}
  try { window.dispatchEvent(new CustomEvent('sr:expect:set', { detail: { type, payload } })); } catch {}
}

// Derive expected answer shape from shared state
function _expFromState() {
  const st = (typeof getState === 'function') ? (getState() || {}) : {};
  let exp = st._expectType || st?.pendingQ?.expectType || 'word';
  let meta = {};

  if (exp === 'letter') {
    const letter = (st.pendingQ?.letter || st.pendingQ?.target || st._targetLetter || '').toString().toLowerCase();
    if (letter) meta.letter = letter;
    meta.mode = 'sound';
  } else if (exp === 'choice') {
    meta.options = Array.isArray(st.pendingQ?.options) ? st.pendingQ.options : [];
  }
  return { exp, meta };
}

// Bridge: controller can set SR expectation via window event
if (!window.__srExpectBridge) {
  window.addEventListener('sr:setExpect', (ev) => {
    const d = ev?.detail || {};
    setExpect(d.type || 'word', d.meta || {});
    try { if (window.DEBUG_SR) console.debug('[sr] expect:set (event)', d); } catch {}
  });
  window.__srExpectBridge = true;
}

// Single-emit gate for a take
function resetEmitGate() { __emitted = false; }

// Drop obvious TTS echoes before we emit a "final"
function emitOnce(t, why = 'normal') {
  if (__emitted) return;

  try {
    const st = (typeof getState === 'function' ? getState() : {}) || {};
    const coach = (st.lastCoach || '').toLowerCase();
    const cand  = String(t || '').toLowerCase().trim();

    // quick returns: nothing or single punctuation
    if (!cand || !/[a-z0-9]/i.test(cand)) return;

    // very short common echo-y fillers the ASR produces from TTS tail
    const shortEchoes = new Set(['i','i am',"i'm",'hello','okay','ok','yes','yeah','you','the','and']);
    if (cand.length <= 4 && shortEchoes.has(cand)) {
      if (window.DEBUG_SR) console.debug('[sr] echo-drop: short filler', { cand });
      return; // don't set __emitted; allow a real user take to pass later
    }

    // word-level overlap with last coach text
    if (coach) {
      const split = s => new Set(s.split(/[^a-z0-9]+/i).filter(Boolean));
      const cw = split(coach);
      const tw = split(cand);

      const inter = [...tw].filter(w => cw.has(w)).length;
      const ratio = inter / Math.max(1, tw.size); // “how much of cand is in coach”
      if (ratio >= 0.6) {
        if (window.DEBUG_SR) console.debug('[sr] echo-drop: overlap', { cand, ratio });
        return;
      }
    }
  } catch (e) {
    // non-fatal; continue
  }

  __emitted = true;
  if (window.DEBUG_SR) console.debug('[sr] accept:', why);
  emitFinalSafely(t, { route: why }); // preserve route tag if provided
}
// Helpers to call endpoints
async function callTranscribeFirst(blob, sendShort, sendTag) {
  const fd = new FormData();
  fd.append('file', blob, 'speech.webm');
  fd.append('lang', sendShort);
  if (window.DEBUG_SR) console.debug('[sr] → /transcribe', { size: blob.size, sendTag });
  // If the STT endpoint was recently down, short-circuit quickly.
if (Date.now() < _sttDownUntil) {
  return { text: '', meta: { error: 'stt_down' }, usedShort: sendShort, from: 'stt' };
}

let res;
try {
  res = await fetch(`/transcribe?lang=${encodeURIComponent(sendShort)}`, {
    method: 'POST',
    headers: { 'Accept-Language': sendTag },
    body: fd
  });
} catch (e) {
  // Back off for a few seconds to avoid noisy loops
  _sttDownUntil = Date.now() + 4000;
  return { text: '', meta: { error: 'stt_fetch_failed' }, usedShort: sendShort, from: 'stt' };
}

const rj = await res.json().catch(()=>({}));
  return {
    text: (rj?.text || '').trim(),
    meta: rj,
    usedShort: sendShort,    // ← force to UI-selected lang (e.g. 'en')
    from: 'stt'
  };
}

async function callDecodeFirst(blob, expType, st, pq, sendShort, sendTag) {
  const fd = new FormData();
  fd.append('audio', blob, 'speech.webm');
  fd.append('expectType', expType);
  if (expType === 'letter' && pq.letter) {
    fd.append('expectedLetter', String(pq.letter).toLowerCase());
  }
  const lastCoach = (st.lastCoach || '').toString();
  const lastCoachHash = (typeof hashText === 'function' && lastCoach) ? hashText(lastCoach) : '';
  if (lastCoachHash) fd.append('lastCoachHash', lastCoachHash);
  fd.append('profileLang', (st.profileLang || sendTag));
  fd.append('lang', sendShort);
  if (window.DEBUG_SR) console.debug('[sr] → /decode', { size: blob.size, sendTag });
  const res = await fetch(`/decode`, { method: 'POST', body: fd });
  if (!res.ok) throw new Error('decode failed');
  const rj = await res.json().catch(()=>({}));
  const short = (rj?.lang || '').toLowerCase().split('-')[0] || sendShort;
  return {
    text: (rj?.text || '').trim(),
    meta: rj,
    usedShort: short,
    from: 'decode'
  };
}

// Choose the best candidate given STT + Decode + expectation
function chooseBestResult(stt, dec, expectType) {
  const clean = s => (s || '').toString().trim();
  const sttText = clean(stt?.text);
  const decText = clean(dec?.text);

  const st = (typeof getState === 'function' ? (getState() || {}) : {});
  const lastCoach = (st.lastCoach || '').toString();
  const lastCoachL = lastCoach.toLowerCase();

  // Drop coach echoes (e.g., kid repeats the prompt)
const looksEcho = (txt) => {
  const t = (txt || '').toString().trim().toLowerCase();
  if (!t) return false;
  // Always allow very short answers (letters/1–2 short words)
  if (t.length <= 4) return false;
  if (t.split(/\s+/).length <= 2) return false;

  if (!lastCoachL) return false;

  // Token-overlap (Jaccard) — only treat as echo if reply is largely the same as coach
  const tw = new Set(t.split(/\s+/));
  const cw = new Set(lastCoachL.split(/\s+/));
  const inter = [...tw].filter(w => cw.has(w)).length;
  const jacc = inter / Math.max(1, new Set([...tw, ...cw]).size);

  // Also treat long substring copies as echo
  const longSub = (t.length >= 12) && lastCoachL.includes(t);
  return longSub || jacc > 0.6;
};

  // Quick classifier on each candidate
  const qStt = sttText ? detectQuickAnswer(sttText, expectType, lastCoach) : { ok: false };
  const qDec = decText ? detectQuickAnswer(decText, expectType, lastCoach) : { ok: false };

  const sttConf = Number(stt?.meta?.conf ?? stt?.meta?.confidence ?? 0);
  const decConf = Number(dec?.meta?.conf ?? dec?.meta?.confidence ?? 0);

  // 1) Decoder wins when it produces a structured match
  if (qDec.ok) {
    if (!looksEcho(qDec.coerced || decText)) {
      return { text: qDec.coerced || decText, from: 'decode', confidence: Math.max(0.7, decConf || 0.7) };
    }
  }
  // 2) Decoder explicit value
  if (dec && dec.value != null && dec.value !== '') {
    const val = String(dec.value);
    if (!looksEcho(val)) {
      return { text: val, from: 'decode', confidence: Math.max(0.65, decConf || 0.65) };
    }
  }
  // 3) STT structured match
  if (qStt.ok) {
    if (!looksEcho(qStt.coerced || sttText)) {
      return { text: qStt.coerced || sttText, from: 'stt', confidence: Math.max(0.65, sttConf || 0.65) };
    }
  }

  // 4) Plain word fallback (strict)
  const wordish = s => s && s.replace(/[^a-z0-9]/gi, '');
  const sttCore = wordish(sttText);
  const decCore = wordish(decText);

  // reject very short “word” answers
  if (expectType === 'word') {
    if (sttCore && sttCore.length >= 3 && !looksEcho(sttText)) {
      return { text: sttText, from: 'stt', confidence: Math.max(0.55, sttConf || 0.55) };
    }
    if (decCore && decCore.length >= 3 && !looksEcho(decText)) {
      return { text: decText, from: 'decode', confidence: Math.max(0.55, decConf || 0.55) };
    }
    return { text: '', from: 'none', confidence: 0 };
  }

  // generic fallback (non-word)
  if (sttText && !looksEcho(sttText)) {
    return { text: sttText, from: 'stt', confidence: sttConf || 0.55 };
  }
  if (decText && !looksEcho(decText)) {
    return { text: decText, from: 'decode', confidence: decConf || 0.55 };
  }
  return { text: '', from: 'none', confidence: 0 };
}
async function handleTakePipeline(file) {
  const st = getState?.() || {};
  const sendShort = (st.currentLang || 'en-US').split('-')[0];
  const sendTag   = (st.currentLang || 'en-US');

  resetEmitGate();
// ---- Pin expectation for THIS take (don’t trust the mutable global) ----
const take = currentTake;
const takeExp  = (take && take.expectType) || expectType;
const takeMeta = (take && take.expectMeta)  || expectPayload;
if (window.DEBUG_SR) console.debug('[sr] route: decision', { takeExp, globalExp: expectType });

// Hybrid route:
// - short/structured: decoder-first (yn, letter, number, choice, phonics)
// - otherwise: STT-first
let stt = null;
let dec = null;

// AFTER:
const __structured = (
  takeExp === 'yn'      ||
  takeExp === 'letter'  ||
  takeExp === 'number'  ||
  takeExp === 'choice'  ||
  takeExp === 'phonics'
);

if (__structured) {
  if (window.DEBUG_SR) console.debug('[sr] route: decode→stt', { expectType: takeExp, meta: takeMeta });
  try { dec = await callDecodeFirst(file, takeExp, st, (takeMeta || {}), sendShort, sendTag); } catch {}
  try { stt = await callTranscribeFirst(file, sendShort, sendTag); } catch {}
} else {
  if (window.DEBUG_SR) console.debug('[sr] route: stt-only', { expectType: takeExp });
  try { stt = await callTranscribeFirst(file, sendShort, sendTag); } catch {}
}

    // ---- If both streams produced nothing usable, DROP the take (no emit) ----
  const sttTxt = (stt?.text || '').trim();
  const decTxt = (dec?.text || '').trim();
  const decVal = (dec?.value ?? '');

  if (!sttTxt && !decTxt && !decVal) {
    diag('pipeline-empty-drop', { reason: 'stt+decode empty' });
    return; // do not emit, do not advance turn
  }

  // 3) Choose
  let picked = chooseBestResult(stt, dec, expectType);

  // 4) Expectation-aware validation (drop noise unless it matches)
  const lastCoach = (st.lastCoach || '');
if (takeExp === 'yn' || takeExp === 'letter' || takeExp === 'number') {
  const q = detectQuickAnswer(picked.text, takeExp, lastCoach);
    if (!q.ok) {
      emitOnce('', 'mismatch');   // controller clarifies, no stall
      return;
    }
    picked.text = q.coerced || picked.text;
    picked.confidence = Math.max(picked.confidence || 0, 0.7);
  }

  // 5) Generic “unclear” guard
  if (!picked.text || (picked.confidence ?? 0) < 0.5) {
    diag('pipeline-unclear-drop', { picked });
    return; // <-- do NOT emit empty finals
  }

  // adding guard
  const exp = (getState?.()?._expectType || 'word').toLowerCase();
if (exp === 'word') {
  const clean = (picked.text || '').trim();
  const core  = clean.replace(/[^a-z0-9]/gi,'');
  if (core.length < 3 || !langScriptOK(clean, activeLangTag())) {
    emitOnce('', 'unclear'); 
    return;
  }
}
  // 6) Emit once
  emitOnce(picked.text, picked.from);
}
// Classify quick answers but only accept when they match expectation
function detectQuickAnswer(raw, expectType = null, lastCoach = '') {
  const t = String(raw||'').trim().toLowerCase();
  if (!t) return { ok:false };

  // normalize context
  const st = (typeof getState === 'function') ? (getState() || {}) : {};
  const et = (expectType || st._expectType || st?.pendingQ?.expectType || 'word').toLowerCase();

  // Is the last question a yes/no?
  const lastQYN = /\b(would|do|does|did|are|is|can|should|shall|have|has)\b/i.test(String(lastCoach||'')) &&
                  !/^(which|what|why|how)\b/i.test(String(lastCoach||''));

  // YES/NO only when context expects YN
  if (et === 'yn' || lastQYN) {
    if (/^(yes|yeah|yep|yup|sure|ok|okay)$/i.test(t))  return { ok:true, kind:'yn', value:'yes', coerced:'yes' };
    if (/^(no|nope|nah)$/i.test(t))                    return { ok:true, kind:'yn', value:'no',  coerced:'no'  };
  }

  // Single letter only when we expect a letter (phonics/alphabet)
  if (et === 'letter') {
    if (/^\/?[a-z]\/?$/i.test(t))                      return { ok:true, kind:'letter', value:t.replace(/[\/\s]/g,'').toLowerCase(), coerced:t.replace(/[\/\s]/g,'').toLowerCase() };
    // allow simple CV like "ba" to stand for "b" (common kid response)
    if (/^[a-z][aeiou]$/i.test(t))                     return { ok:true, kind:'letter', value:t[0].toLowerCase(), coerced:t[0].toLowerCase() };
  }

  // Pure number only when we expect a number
  if (et === 'number') {
    if (/^\d+$/.test(t))                               return { ok:true, kind:'number', value:String(parseInt(t,10)), coerced:String(parseInt(t,10)) };
    const NUM = {zero:0, one:1,two:2,three:3,four:4,five:5,six:6,seven:7,eight:8,nine:9,ten:10};
    if (t in NUM)                                      return { ok:true, kind:'number', value:String(NUM[t]), coerced:String(NUM[t]) };
  }

  // Otherwise, reject very short tokens so noise like "la/as" won’t pass
  // (When et === 'word', we require >=3 chars of alnum)
  const core = t.replace(/[^a-z0-9]/gi,'');
  if (et === 'word' && core.length < 3) return { ok:false };

  return { ok:false };
}

// ===== SR module-scope helpers =====

const SR_STRUCTURED_TYPES = /^(letter|number|yesno|choice|phonics)$/i;

function srLetterNameToLetter(s = '') {
  const txt = String(s).trim().toLowerCase();
  if (!txt) return null;
  const norm = txt
    .replace(/\s+/g, ' ')
    .replace(/^(the|a|an)\s+/g, '')
    .trim();
  const map = {
    'a':'a','ay':'a',
    'b':'b','bee':'b','be':'b',
    'c':'c','cee':'c','see':'c',
    'd':'d','dee':'d',
    'e':'e','ee':'e',
    'f':'f','ef':'f','eff':'f',
    'g':'g','gee':'g','jee':'g',
    'h':'h','aitch':'h','h':'h',
    'i':'i','eye':'i',
    'j':'j','jay':'j',
    'k':'k','kay':'k',
    'l':'l','el':'l',
    'm':'m','em':'m',
    'n':'n','en':'n',
    'o':'o','oh':'o',
    'p':'p','pee':'p','pea':'p',
    'q':'q','cue':'q','queue':'q',
    'r':'r','ar':'r','arr':'r',
    's':'s','ess':'s',
    't':'t','tee':'t',
    'u':'u','you':'u','yew':'u',
    'v':'v','vee':'v',
    'w':'w','double u':'w','double-you':'w','doubleu':'w',
    'x':'x','ex':'x',
    'y':'y','why':'y',
    'z':'z','zee':'z','zed':'z'
  };
  if (map[norm]) return map[norm].toUpperCase();
  const core = norm.replace(/[^\p{L}\s-]/gu,'').trim();
  if (map[core]) return map[core].toUpperCase();
  return null;
}

function srReopenSoon() {
  const delay = (CFG?.REOPEN_COOLDOWN_MS ?? 350);
  setTimeout(() => {
    const s = (typeof getState === 'function' ? (getState() || {}) : {});
    if (!s.talking && !s.cooldown && !recording && recPhase === 'idle') {
      openGate();
      ensureLoop();
    }
  }, delay);
}

function srLooksLikeNoiseText(s, lang = 'en') {
  const txt = String(s || '').trim();
  if (!txt) return true;
  if (/^\d{1,6}$/.test(txt)) return false;
  if (!/\p{L}/u.test(txt)) return true;
  const isAscii = /^[\p{ASCII}]*$/u.test(txt);
  const isLat = /[A-Za-z]/.test(txt);
  if (isAscii && isLat && String(lang).toLowerCase().startsWith('en')) {
    if (txt.length >= 5 && !/[aeiouyAEIOUY]/.test(txt)) return true;
  }
  if (/^[^\p{L}\d]{4,}$/u.test(txt)) return true;
  return false;
}

function srEmitFinal(detail) {
  try {
    window.dispatchEvent(new CustomEvent('speech:final', { detail }));
  } catch {}
  if (typeof diag === 'function') diag('dispatch-speech-final', { detail });
}

// sr.js — DROP-IN replacement for srSttCall
// sr.js — DROP-IN replacement
async function srSttCall(file, lang, sendMime, expType = 'word', expMeta = {}) {
  const shortLang = String(lang || 'en').split('-')[0].toLowerCase();
  const type = String(expType || 'word').toLowerCase();

  const qs = new URLSearchParams();
  qs.set('lang', shortLang);
  if (type) qs.set('expType', type);
  if (type === 'letter' && expMeta && expMeta.letter) {
    const L = String(expMeta.letter).trim().slice(0, 1);
    if (/[A-Za-z]/.test(L)) qs.set('expectedLetter', L.toUpperCase());
  }

// 🔊 STT task hints (server already forwards `prompt` to OpenAI)
if (type === 'letter') {
  qs.set('prompt',
    'The user will say a single English letter name or its simple sound. ' +
    'Return ONLY the single letter A–Z (e.g., B).');
} else if (type === 'phonics') {
  qs.set('prompt',
    'The user will say a short letter sound like "buh" or "sss". ' +
    'Transcribe the short sound literally; avoid full sentences.');
} else if (type === 'number') {
  qs.set('prompt', 'The user will say a short number. Return digits only.');
} else if (type === 'yesno') {
  qs.set('prompt', 'The user will say yes or no. Return only "yes" or "no".');
} else if (type === 'choice') {
  qs.set('prompt', 'The user will say a single short word (a choice).');
}

  if (window.DEBUG_SR) {
    console.debug('[sr] → /transcribe', {
      size: file.size,
      query: qs.toString(),
      expType: type,
      expMeta
    });
  }

  const fd = new FormData();
  fd.append('file', file, file.name);

  const res = await fetch(`/transcribe?${qs.toString()}`, {
    method: 'POST',
    headers: { 'Accept-Language': TAG_FROM_SHORT(shortLang) },
    body: fd
  });

  const status = res.status;

  let data = {};
  try { data = await res.json(); } catch {}

  // after parsing JSON from /transcribe
  const raw    = (data?.text || '').toString().trim();
  const shaped = (data?.shaped || '').toString().trim();
  const isLetter = String(expType || '').toLowerCase() === 'letter';

  // use shaped for letter tasks if present; otherwise fall back to raw
  const chosen = isLetter && shaped ? shaped : raw;
  const clean  = stripEdgePunct(chosen);

  if (window.DEBUG_SR) {
    console.debug('[sr] ← /transcribe', {
      ok: res.ok,
      status,
      raw,
      shaped,
      clean,
      used_lang: data?.used_lang,
      model_used: data?.model_used
    });
  }
  return { clean, raw, shaped, ok: res.ok, status };
}

async function srDecodeCall(file, lang, expType, expMeta) {
  const fd = new FormData();
  fd.append('file', file, file.name);
  fd.append('lang', String(lang || 'en-US').split('-')[0]);
  if (expType === 'letter') {
    fd.append('expectType', 'letter');
    if (expMeta?.letter) fd.append('expectedLetter', String(expMeta.letter).toLowerCase());
  } else if (expType === 'number' || expType === 'yesno' || expType === 'choice' || expType === 'phonics') {
    fd.append('expectType', expType);
  } else {
    fd.append('expectType', 'open');
  }
  if (window.DEBUG_SR) console.debug('[sr] → /decode', { size: file.size, expectType: expType, meta: expMeta });
  const res = await fetch(`/decode`, { method: 'POST', body: fd });
  const j   = await res.json().catch(() => ({}));
  return {
    text : (j?.text ?? '').toString().trim(),
    value: (j?.value ?? null),
    conf : Number(j?.conf ?? 0),
    type : j?.type || expType || 'open'
  };
}

function srAcceptStt(finalText, expectType, pendingQ) {
  const looksLikePhonics = (raw, letter) => {
    const t = String(raw||'').trim().toLowerCase();
    const L = String(letter||'').toLowerCase();
    if (!t) return false;
    const bare = t.replace(/[\/\s]/g,'');
    if (bare === L && /^[a-z]$/.test(bare)) return true;
    if (new RegExp(`^${L}[aeiou]$`, 'i').test(t)) return true;
    if (new RegExp(`^${L}(?:uh|ah|eh|ih|oh)$`, 'i').test(t)) return true;
    if (/^(?:[a-z])\1{1,}$/i.test(t)) return t[0] === L;
    return false;
  };

  if (expectType === 'letter') {
    const t = String(finalText || '').trim();
    if (/^[A-Za-z]$/.test(t)) {
      srEmitFinal({ route:'stt', type:'letter', text:t, value:t.toUpperCase(), conf:1 });
      return;
    }
    const ln = srLetterNameToLetter(t);
    if (ln) {
      srEmitFinal({ route:'stt', type:'letter', text:t, value:ln, conf:0.95 });
      return;
    }
    if (pendingQ?.letter && looksLikePhonics(t, pendingQ.letter)) {
      srEmitFinal({ route:'stt', type:'letter', text:t, value:pendingQ.letter.toUpperCase(), conf:0.9 });
      return;
    }
  }
  srEmitFinal({ route: 'stt', type: 'word', text: finalText, value: null, conf: 1 });
}

function srAmbiguity(bestGuess, expType) {
  const AM = (window.__srAmbig ||= { stage: 0, lastAt: 0, type: null, guess: null, token: null });
  const now = Date.now();
  if (AM.type !== expType || (now - AM.lastAt) > 15000) {
    AM.stage = 0; AM.token = null; AM.guess = null;
  }
  AM.lastAt = now; AM.type = expType;

  if (AM.stage === 0) {
    try {
      window.dispatchEvent(new CustomEvent('sr:prompt', { detail: { kind: 'repeat', text: 'Please say that again.' }}));
    } catch {}
    AM.stage = 1;
    return 'repeat';
  }

  if (AM.stage === 1) {
    const guess = String(bestGuess || '').trim();
    if (guess) {
      const token = `c_${now}_${Math.random().toString(36).slice(2,6)}`;
      try {
        window.dispatchEvent(new CustomEvent('sr:confirm-guess', { detail: { token, guess, type: expType }}));
        window.dispatchEvent(new CustomEvent('sr:setExpect', { detail: { type: 'yesno' } }));
      } catch {}
      AM.stage = 2; AM.token = token; AM.guess = guess;
      return 'confirm';
    }
    AM.stage = 2;
  }

  try {
    window.dispatchEvent(new CustomEvent('sr:prompt', { detail: { kind: 'type', text: 'Please type your answer.' }}));
    window.dispatchEvent(new CustomEvent('sr:setExpect', { detail: { type: 'word' } }));
  } catch {}
  AM.stage = 3;
  return 'type';
}

// Schedules a safe, delayed reopen of the mic gate (RTC-only path).
// Idempotent: at most one pending timer. Keeps RAF loop alive.
// Use a short delay to let UI settle and avoid clipping tails.
let _reopenTimer = null;
function reopenSoon(delayMs = 120) {
  try { if (_reopenTimer) { clearTimeout(_reopenTimer); _reopenTimer = null; } } catch {}
  _reopenTimer = setTimeout(() => {
    try { if (typeof openGate === 'function') openGate(); } catch (e) { console.warn('[sr] reopenSoon openGate error', e); }
    try { if (typeof ensureLoop === 'function') ensureLoop(); } catch (e) { console.warn('[sr] reopenSoon ensureLoop error', e); }
  }, Math.max(0, Number(delayMs) || 0));
  try { console.debug('[sr] reopenSoon scheduled', { delayMs }); } catch {}
}

// RTC-only: legacy local STT retired.
// This keeps the pipeline non-blocking and skips any /decode or /transcribe calls.
function onRecordingStop(ctx) {
  console.log("[sr] onRecordingStop (legacy STT retired) — skipping /decode + /transcribe", {
    bytes: ctx?.totalBytes,
    lastTakeSpeechy: ctx?.lastTakeSpeechy,
    sinceStart: ctx?.sinceStart
  });

  // No local STT routing. RTC server_vad + transcription is authoritative now.

  try {
    // Always unwind; never stall the app.
    if (typeof reopenSoon === "function") {
      reopenSoon();
    } else {
      if (typeof openGate === "function") openGate();
      if (typeof ensureLoop === "function") ensureLoop();
    }
  } catch (err) {
    console.warn("[sr] onRecordingStop unwind error", err);
  }
}


/* Debug helper */
export function __forceStartForDebug(){ start().catch(()=>{}); }
