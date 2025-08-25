// /static/modules/tts.js  (v22)
import { tts as ttsRequest } from 'api';
import { els, toast } from 'ui';
import { set } from 'state';

export async function speak(text, voice) {
  if (!text) return;
  const a = els.ttsAudio;
  if (!a) return;

  set({ talking: true });

  try {
    const { url } = await ttsRequest(text, voice);

    try {
      a.pause();
      a.removeAttribute('src');
      a.load();
    } catch {}

    a.src = url;

    // Tell the app TTS is starting (SR should pause)
    window.dispatchEvent(new Event('tts:started'));

    await a.play();
  } catch (err) {
    console.warn('TTS error', err);
    toast('TTS error. See console.');
  } finally {
    set({ talking: false });
  }

  a.onended = () => {
    try { URL.revokeObjectURL(a.src); } catch {}
    window.dispatchEvent(new Event('tts:ended'));
  };
}

export function cancel() {
  try { els.ttsAudio?.pause(); } catch {}
}