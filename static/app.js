// /static/app.js  (v36) — boot after DOMContentLoaded to ensure elements exist
import { getState, set } from 'state';
import * as UI from 'ui';
import * as Auth from 'auth';
import * as SR from 'sr';
import * as TTS from 'tts';
import * as Board from 'board';
import * as Ctrl from 'controller';

function boot() {
  // Core init
  Auth.init();
  Board.clear();
  Ctrl.initController();
  UI.setStatus('Ready');

  // Make sure the audio element is usable
  try {
    if (UI.els.ttsAudio) {
      UI.els.ttsAudio.muted = false;
      UI.els.ttsAudio.volume = 0.85;
      UI.els.ttsAudio.preload = 'auto';
      UI.els.ttsAudio.setAttribute('playsinline','');
    }
  } catch {}

  // First user gesture → unlock audio autoplay
  let _didUnlock = false;
  const _unlockOnce = () => {
    if (_didUnlock) return;
    _didUnlock = true;
    import('tts').then(m => m.unlock?.()).catch(()=>{});
  };
  ['pointerdown','touchstart','keydown','click'].forEach(evt =>
    window.addEventListener(evt, _unlockOnce, { once:true, capture:true })
  );

  // Light defaults based on AGE (do NOT touch language here)
  (function ensureDefaults() {
    const st = getState();
    const age = (st.age ?? 18);
    const defaultMode = st.mode || (age < 13 ? 'child' : age < 18 ? 'teen' : 'adult');
    const tutorDefault = (age < 18);
    const voiceDefault = (age < 13) || (age >= 18); // kids+adults ON; teen OFF

    set({
      mode: defaultMode,
      prevMode: st.prevMode ?? null,
      studyEnabled: st.studyEnabled ?? true,
      tutorActive: (typeof st.tutorActive === 'boolean') ? st.tutorActive : tutorDefault,
      voiceEnabled: (typeof st.voiceEnabled === 'boolean') ? st.voiceEnabled : voiceDefault
      // ⬆️ leave profileLang/currentLang untouched until profile loads
    });

    syncPillsFromState();
    if (getState().voiceEnabled) { try { SR.start(); } catch {} }
  })();

  // When auth hydrates profile, finish language + defaults
  window.addEventListener('profile:loaded', () => {
    const st = getState();
    const age = (st.age ?? 18);
    const tutorDefault = (age < 18);
    const voiceDefault = (age < 13) || (age >= 18);

    set({
      // lock current language to profile language once we have it
      currentLang: st.profileLang || st.currentLang || 'en-US',
      tutorActive: tutorDefault,
      voiceEnabled: voiceDefault
    });

    syncPillsFromState();
    try { if (getState().voiceEnabled) SR.start(); else SR.stop(); } catch {}
  });

  // After auth/session ready, re-sync pills + SR
  window.addEventListener('login:ready', () => {
    syncPillsFromState();
    try { if (getState().voiceEnabled) SR.start(); else SR.stop(); } catch {}
  });

  // Send text
  UI.els.send?.addEventListener('click', () => {
    const t = UI.els.text?.value?.trim();
    if (!t) return;
    UI.els.text.value = '';
    Ctrl.handleUserTurn(t);
  });
  UI.els.text?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') UI.els.send?.click();
  });

  // Pills
  function syncPillsFromState() {
    const st = getState();
    UI.setActionActive(UI.els.studyBtn, !!st.studyEnabled);
    if (UI.els.studyBtn) UI.els.studyBtn.innerHTML = `🎓 Study: <b>${st.studyEnabled ? 'ON' : 'OFF'}</b>`;

    UI.setActionActive(UI.els.voiceBtn, !!st.voiceEnabled);
    if (UI.els.voiceBtn) UI.els.voiceBtn.innerHTML = `🔊 Voice: <b>${st.voiceEnabled ? 'ON' : 'OFF'}</b>`;

    const interpOn = (st.mode === 'interpreter');
    UI.setActionActive(UI.els.interpreterBtn, interpOn);
    if (UI.els.interpreterBtn) UI.els.interpreterBtn.innerHTML = `🌐 Interpreter: <b>${interpOn ? 'ON' : 'OFF'}</b>`;

    const tutorOn = !!st.tutorActive;
    UI.setActionActive(UI.els.tutorBtn, tutorOn);
    if (UI.els.tutorBtn) UI.els.tutorBtn.innerHTML = `🧭 Tutor: <b>${tutorOn ? 'ON' : 'OFF'}</b>`;
  }

  // Study toggle
  UI.els.studyBtn?.addEventListener('click', () => {
    const on = !getState().studyEnabled;
    set({ studyEnabled: on });
    if (!on) Board.clear();
    syncPillsFromState();
  });

  // Voice toggle
  UI.els.voiceBtn?.addEventListener('click', () => {
    const on = !getState().voiceEnabled;
    set({ voiceEnabled: on });
    syncPillsFromState();
    try { if (on) SR.start(); else SR.stop(); } catch {}
  });

  // Interpreter toggle (true mode)
  UI.els.interpreterBtn?.addEventListener('click', () => {
    const st = getState();
    if (st.mode === 'interpreter') {
      const fallback = st.prevMode || (st.age < 13 ? 'child' : st.age < 18 ? 'teen' : 'adult');
      set({ mode: fallback, prevMode: null, currentLang: st.profileLang || 'en-US' });
    } else {
      set({ prevMode: st.mode, mode: 'interpreter' });
    }
    syncPillsFromState();
  });

  // Tutor feature toggle
  UI.els.tutorBtn?.addEventListener('click', () => {
    const on = !getState().tutorActive;
    set({ tutorActive: on });
    syncPillsFromState();
  });

  // Uploads / camera
  UI.els.uploadBtn?.addEventListener('click', () => UI.els.fileInput?.click());
  UI.els.fileInput?.addEventListener('change', () => {
    const f = UI.els.fileInput.files?.[0];
    if (f) import('media').then(m => m.handleFile(f));
  });
  UI.els.cameraBtn?.addEventListener('click', () => import('media').then(m => m.openCamera()));
  UI.els.sendSnapshotBtn?.addEventListener('click', () => {
    import('media').then(m => { m.captureAndSend(); m.closeCamera(); });
  });

  // Duplex helpers (space to take the floor)
  window.addEventListener('keydown', (e) => {
    if (e.key === ' ' && !/iPad|iPhone|iPod/.test(navigator.userAgent)) {
      TTS.cancel();
      SR.start();
      UI.appendBubble('coach', '(dev) (Okay, your turn!)'); // mark as dev so it can be filtered
    }
  });

  // SR → controller
  window.addEventListener('speech:final', (e) =>
    import('controller').then(m => m.handleUserTurn(e.detail))
  );

  // Auto resume after TTS
  window.addEventListener('tts:started', () => { try { SR.stop(); } catch {} });
  window.addEventListener('tts:ended',   () => { if (getState().voiceEnabled) { try { SR.start(); } catch {} } });

  // Health ping
  fetch('/health?net=1')
    .then(r => r.json())
    .then(x => UI.setModelTag(x?.ok ? 'online' : 'offline'))
    .catch(() => UI.setModelTag('offline'));

  // Seed (mark as dev so controller/controller filter can strip it)
  UI.appendBubble('coach', "(dev) Hi, I'm Sunny. Please log in or sign up to begin.");
}

// Run after DOM exists
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}
