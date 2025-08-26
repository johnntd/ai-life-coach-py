// /static/modules/api.js  (v22 – language-pinned + diagnostics)
import { getState } from 'state';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

/* ---------------- Chat ---------------- */
export async function chat(payload = {}) {
  const st = getState();

  // Enforce the critical fields the server expects (and log them)
  const enforced = {
    // identity/context fallbacks (harmless if caller already set them)
    uid:           payload.uid           ?? st.uid ?? '',
    name:          payload.name          ?? (st.name || ''),
    age:           payload.age           ?? (st.age ?? 18),
    mode:          payload.mode          ?? (st.mode || 'adult'),
    prefs:         payload.prefs         ?? (st.prefs || {}),
    history:       payload.history       ?? (st.history || []).slice(-12),

    // Language control (pin to profile/current)
    lang:          payload.lang          ?? (st.profileLang || st.currentLang || 'en-US'),
    profile_lang:  payload.profile_lang  ?? (st.profileLang || st.currentLang || 'en-US'),

    // Interpreter flags (server uses these to decide policy)
    interpreter:   payload.interpreter   ?? (st.mode === 'interpreter'),
    no_lang_guess: payload.no_lang_guess ?? !(st.mode === 'interpreter'),

    // Study flag
    study:         payload.study         ?? !!st.studyEnabled,

    // Memory blob (assessment timestamp, plan, etc.)
    memory:        payload.memory        ?? { plan_json: st.plan_json, last_assessed_at: st.last_assessed_at },

    // Whatever the caller sent
    ...payload,
  };

  // Helpful console traces while we debug the VN issue
  // (Safe in production too; remove if you prefer quiet logs)
  console.debug('[api] /chat →', {
    lang: enforced.lang,
    profile_lang: enforced.profile_lang,
    interpreter: enforced.interpreter,
    no_lang_guess: enforced.no_lang_guess,
    study: enforced.study,
    mode: enforced.mode,
    age: enforced.age,
  });

  const res = await fetch('/chat', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(enforced),
  });

  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('[api] /chat error', res.status, json);
    throw new Error(`chat failed (${res.status})`);
  }
  console.debug('[api] /chat ←', json);
  return json;
}

/* ---------------- Analyze (images/PDF) ---------------- */
export async function analyze(file, prompt = '') {
  const st = getState();
  const fd = new FormData();
  fd.append('file', file);
  fd.append('uid',   st.uid || '');
  fd.append('name',  st.name || '');
  fd.append('age',   String(st.age ?? ''));
  fd.append('mode',  st.mode || 'adult');
  // Pin language here too
  fd.append('lang',  st.profileLang || st.currentLang || 'en-US');
  fd.append('prompt', prompt);

  const res = await fetch('/analyze', { method: 'POST', body: fd });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`analyze failed (${res.status})`);
  return json;
}

/* ---------------- Transcribe (audio → text) ---------------- */
/*
export async function transcribe(blob, preferLang) {
  const st = getState();
  const lang = (preferLang || st.currentLang || st.profileLang || 'en-US');
  const fd = new FormData();
  fd.append('file', blob, 'audio.webm');

  // CRITICAL: pin the language so STT doesn’t “guess English”
  const res = await fetch(`/transcribe?lang=${encodeURIComponent(lang)}`, {
    method: 'POST',
    body: fd,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`transcribe failed (${res.status})`);
  console.debug('[api] /transcribe lang=', lang, '←', json);
  return json;
}
*/

export async function transcribe(blob) {
  const st = (typeof getState === 'function') ? getState() : {};
  const lang = encodeURIComponent(st?.profileLang || st?.currentLang || 'en-US');

  const fd = new FormData();
  fd.append('file', blob, 'audio.webm');

  // Send the language so the server doesn't assume English
  const res = await fetch(`/transcribe?lang=${lang}`, { method: 'POST', body: fd });
  if (!res.ok) throw new Error(`transcribe failed (${res.status})`);
  return res.json();
}

/* ---------------- TTS (text → audio) ---------------- */
export async function tts(text, voice) {
  const res = await fetch('/tts', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ text, voice }),
  });
  if (!res.ok) {
    let body = '';
    try { body = await res.text(); } catch {}
    throw new Error(`tts failed (${res.status}) ${body.slice(0,180)}`);
  }

  const contentType = (res.headers.get('Content-Type') || '').toLowerCase();
  if (!contentType.startsWith('audio/')) {
    let body = '';
    try { body = await res.text(); } catch {}
    throw new Error(`TTS returned non-audio Content-Type: ${contentType} ${body.slice(0,180)}`);
  }

  const ab = await res.arrayBuffer();
  const blob = new Blob([ab], { type: contentType || 'audio/mpeg' });
  const url  = URL.createObjectURL(blob);

  const model = res.headers.get('X-Model-Used') || '';
  const usedVoice = res.headers.get('X-Voice-Used') || (voice || '');

  return { url, blob, contentType, model, voice: usedVoice };
}

/* ---------------- Tasks ---------------- */
export const tasks = {
  async create({ title, when, notes = '', lang }) {
    const st = getState();
    const useLang = lang || st.profileLang || st.currentLang || 'en-US';
    const res = await fetch('/tasks', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ title, when, notes, lang: useLang }),
    });
    if (!res.ok) throw new Error(`task create failed (${res.status})`);
    return res.json();
  },
  async list() {
    const res = await fetch('/tasks');
    if (!res.ok) throw new Error(`task list failed (${res.status})`);
    return res.json();
  },
  async remove(id) {
    const res = await fetch(`/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) throw new Error(`task delete failed (${res.status})`);
    return res.json();
  }
};

/* ---------------- Health ---------------- */
export async function health() {
  try {
    const res = await fetch('/health?net=1');
    if (!res.ok) return { ok: false };
    return res.json();
  } catch {
    return { ok: false };
  }
}
