// /static/modules/tts.js  (v21)
import { tts as ttsRequest } from 'api';
import { els, toast } from 'ui';
import { set } from 'state';

export async function speak(text, voice) {
  if (!text) return;
  const a = els.ttsAudio;
  if (!a) return;

  set({ talking: true });

  try {
    // Ask backend for audio
    const { url, contentType, model, voice: usedVoice } = await ttsRequest(text, voice);

    // Reset audio element before swapping source
    try {
      a.pause();
      a.removeAttribute('src');
      a.load();
    } catch {}

    a.src = url;

    // Try to play
    await a.play();

  } catch (err) {
    console.warn('TTS error', err);

    const name = err?.name || '';
    const msg  = String(err?.message || err || '');

    if (/NotAllowedError/i.test(name) || /play\(\) request was interrupted/i.test(msg)) {
      toast('Tap anywhere to enable sound');
      const unlock = () => { els.ttsAudio?.play().catch(()=>{}); window.removeEventListener('click', unlock, { once: true }); };
      window.addEventListener('click', unlock, { once: true });
    } else if (/non-audio|Content-Type|NotSupportedError|unsupported/i.test(msg)) {
      toast('Audio format unsupported or server returned non-audio. Check /tts in Network tab.');
    } else {
      toast('TTS error. See console for details.');
    }
  } finally {
    set({ talking: false });
  }

  // Clean up after playback ends
  a.onended = () => {
    try { URL.revokeObjectURL(a.src); } catch {}
    window.dispatchEvent(new Event('tts:ended'));
  };
}

export function cancel() {
  try { els.ttsAudio?.pause(); } catch {}
}
