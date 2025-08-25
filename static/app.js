// /static/app.js
import { getState, set } from 'state';
import * as UI from 'ui';
import * as Auth from 'auth';
import * as SR from 'sr';
import * as TTS from 'tts';
import * as Board from 'board';
import * as Ctrl from 'controller';
import * as Media from 'media';

/* ------------------ Boot ------------------ */
Auth.init();
Board.clear();
Ctrl.initController();
UI.setStatus('Ready');

// Defaults based on AGE:
// - Tutor: ON for kids/teens, OFF for adults
// - Voice: ON for kids/adults, OFF for teens
(function ensureDefaults() {
  const st = getState();
  const age = (st.age ?? 18);
  const defaultMode = st.mode || (age < 13 ? 'child' : age < 18 ? 'teen' : 'adult');
  const profileLang = st.profileLang || st.currentLang || 'en-US';
  const tutorDefault = (age < 18);
  const voiceDefault = (age < 13) || (age >= 18); // kids+adults ON; teen OFF

  set({
    mode: defaultMode,
    prevMode: st.prevMode ?? null,
    currentLang: st.currentLang || profileLang,
    profileLang,
    studyEnabled: st.studyEnabled ?? true,
    tutorActive: (typeof st.tutorActive === 'boolean') ? st.tutorActive : tutorDefault,
    voiceEnabled: (typeof st.voiceEnabled === 'boolean') ? st.voiceEnabled : voiceDefault
  });

  syncPillsFromState();
  if (getState().voiceEnabled) { try { SR.start(); } catch {} }
})();

// If auth later hydrates name/age, apply age-based defaults again
window.addEventListener('profile:loaded', () => {
  const st = getState();
  const age = (st.age ?? 18);
  const tutorDefault = (age < 18);
  const voiceDefault = (age < 13) || (age >= 18);
  set({
    tutorActive: tutorDefault,
    voiceEnabled: voiceDefault
  });
  syncPillsFromState();
  try { if (getState().voiceEnabled) SR.start(); else SR.stop(); } catch {}
});

/* ------------------ Send text ------------------ */
UI.els.send?.addEventListener('click', () => {
  const t = UI.els.text?.value?.trim();
  if (!t) return;
  UI.els.text.value = '';
  Ctrl.handleUserTurn(t);
});
UI.els.text?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') UI.els.send?.click();
});

/* ------------------ Option pills ------------------ */
function syncPillsFromState() {
  const st = getState();

  // Study
  UI.setActionActive(UI.els.studyBtn, !!st.studyEnabled);
  if (UI.els.studyBtn) UI.els.studyBtn.innerHTML = `🎓 Study: <b>${st.studyEnabled ? 'ON' : 'OFF'}</b>`;

  // Voice
  UI.setActionActive(UI.els.voiceBtn, !!st.voiceEnabled);
  if (UI.els.voiceBtn) UI.els.voiceBtn.innerHTML = `🔊 Voice: <b>${st.voiceEnabled ? 'ON' : 'OFF'}</b>`;

  // Interpreter (true mode toggle)
  const interpOn = (st.mode === 'interpreter');
  UI.setActionActive(UI.els.interpreterBtn, interpOn);
  if (UI.els.interpreterBtn) UI.els.interpreterBtn.innerHTML = `🌐 Interpreter: <b>${interpOn ? 'ON' : 'OFF'}</b>`;

  // Tutor (independent flag; ON by default for kids/teens)
  const tutorOn = !!st.tutorActive;
  UI.setActionActive(UI.els.tutorBtn, tutorOn);
  if (UI.els.tutorBtn) UI.els.tutorBtn.innerHTML = `🧭 Tutor: <b>${tutorOn ? 'ON' : 'OFF'}</b>`;
}

// Study gating (show/hide board)
UI.els.studyBtn?.addEventListener('click', () => {
  const on = !getState().studyEnabled;
  set({ studyEnabled: on });
  if (!on) Board.clear();
  syncPillsFromState();
});

// Voice toggle (starts/stops SR)
UI.els.voiceBtn?.addEventListener('click', () => {
  const on = !getState().voiceEnabled;
  set({ voiceEnabled: on });
  syncPillsFromState();
  try { if (on) SR.start(); else SR.stop(); } catch {}
});

// Interpreter TRUE mode (exclusive of nothing; it just controls language policy)
UI.els.interpreterBtn?.addEventListener('click', () => {
  const st = getState();
  if (st.mode === 'interpreter') {
    // OFF → restore previous or role mode; relock language to profile
    const fallback = st.prevMode || (st.age < 13 ? 'child' : st.age < 18 ? 'teen' : 'adult');
    set({ mode: fallback, prevMode: null, currentLang: st.profileLang || 'en-US' });
  } else {
    // ON → remember current
    set({ prevMode: st.mode, mode: 'interpreter' });
  }
  syncPillsFromState();
});

// Tutor is a FEATURE flag (independent), ON for kids/teens by default
UI.els.tutorBtn?.addEventListener('click', () => {
  const on = !getState().tutorActive;
  set({ tutorActive: on });
  syncPillsFromState();
});

/* ------------------ Uploads / Camera ------------------ */
UI.els.uploadBtn?.addEventListener('click', () => UI.els.fileInput?.click());
UI.els.fileInput?.addEventListener('change', () => {
  const f = UI.els.fileInput.files?.[0];
  if (f) Media.handleFile(f);
});
UI.els.cameraBtn?.addEventListener('click', Media.openCamera);
UI.els.sendSnapshotBtn?.addEventListener('click', () => { Media.captureAndSend(); Media.closeCamera(); });

/* ------------------ Duplex helpers ------------------ */
// Spacebar (desktop): cancel TTS and let user speak
window.addEventListener('keydown', (e) => {
  if (e.key === ' ' && !/iPad|iPhone|iPod/.test(navigator.userAgent)) {
    TTS.cancel();
    SR.start();
    UI.appendBubble('coach', '(Okay, your turn!)');
  }
});

// SR → controller
window.addEventListener('speech:final', (e) => Ctrl.handleUserTurn(e.detail));

/* ------------------ Auto SR resume after TTS ------------------ */
// Pause SR while TTS is speaking (prevents the echo loop)
window.addEventListener('tts:started', () => { try { SR.stop(); } catch {} });
window.addEventListener('tts:ended', () => {
  if (getState().voiceEnabled) { try { SR.start(); } catch {} }
});

/* ------------------ Health ping ------------------ */
fetch('/health?net=1')
  .then(r => r.json())
  .then(x => UI.setModelTag(x?.ok ? 'online' : 'offline'))
  .catch(() => UI.setModelTag('offline'));

/* ------------------ Seed message ------------------ */
UI.appendBubble('coach', "Hi, I'm Sunny. Please log in or sign up to begin.");
