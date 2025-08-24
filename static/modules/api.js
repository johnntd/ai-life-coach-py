// /static/modules/api.js  (v21)
import { getState } from 'state';
import { setStatus } from 'ui';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

/* ---------------- Chat ---------------- */
export async function chat(payload) {
  const res = await fetch('/chat', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload || {})
  });
  if (!res.ok) throw new Error(`chat failed (${res.status})`);
  return res.json();
}

/* ---------------- Analyze (images/PDF) ---------------- */
export async function analyze(file, prompt = '') {
  const st = getState();
  const fd = new FormData();
  fd.append('file', file);
  fd.append('uid', st.uid || '');
  fd.append('name', st.name || '');
  fd.append('age', String(st.age ?? ''));
  fd.append('mode', st.mode || 'adult');
  fd.append('lang', st.currentLang || 'en-US');
  fd.append('prompt', prompt);

  const res = await fetch('/analyze', { method: 'POST', body: fd });
  if (!res.ok) throw new Error(`analyze failed (${res.status})`);
  return res.json();
}

/* ---------------- Transcribe (audio → text) ---------------- */
export async function transcribe(blob) {
  const fd = new FormData();
  fd.append('file', blob, 'audio.webm');
  const res = await fetch('/transcribe', { method: 'POST', body: fd });
  if (!res.ok) throw new Error(`transcribe failed (${res.status})`);
  return res.json();
}

/* ---------------- TTS (text → audio) ---------------- */
export async function tts(text, voice) {
  const res = await fetch('/tts', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ text, voice })
  });
  if (!res.ok) {
    let body = '';
    try { body = await res.text(); } catch {}
    throw new Error(`tts failed (${res.status}) ${body.slice(0,180)}`);
  }

  const contentType = (res.headers.get('Content-Type') || '').toLowerCase();
  if (!contentType.startsWith('audio/')) {
    // Not audio—read the text to help debug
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
  async create({ title, when, notes = '', lang = 'en-US' }) {
    const res = await fetch('/tasks', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ title, when, notes, lang })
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
