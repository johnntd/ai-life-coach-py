// static/modules/auth.js
// Button-first auth UX + profile loading/saving + greeting/resume flow + toasts

import { getState, set, loadSession, loadProfile, setProfile, getFirstName } from 'state';
import { setStatus } from 'ui';
import * as Ctrl from 'controller';

function firebaseReady() {
  const f = window.firebase;
  if (!f) return { ok: false, reason: 'firebase-not-loaded' };
  try {
    if (!f.apps?.length) return { ok: false, reason: 'firebase-not-initialized' };
    if (typeof f.auth !== 'function') return { ok: false, reason: 'auth-not-available' };
    try { f.auth(); } catch { return { ok: false, reason: 'auth-init-error' }; }
    return { ok: true, app: f };
  } catch (e) { return { ok: false, reason: 'unknown', error: e }; }
}

const $id  = (id) => document.getElementById(id);
const show = (el, on = true) => { if (!el) return; el.classList.toggle('hidden', !on); };
const openDialog = (dlg) => { try { dlg?.showModal?.(); } catch {} if (!dlg?.open) dlg?.setAttribute?.('open',''); };
const closeDialog = (dlg) => { try { dlg?.close?.(); } catch {} dlg?.removeAttribute?.('open'); };

// Flags for “complete profile” flow (no Firebase call)
let PROFILE_ONLY = false;
let LAST_IS_RETURNING = false;
let INIT_WIRED = false;

/** Apply age-based defaults and notify the rest of the app */
function applyAgeDefaults() {
  const st = getState();
  const age = Number(st?.age ?? 18);

  const isKid   = age < 13;
  const isTeen  = age >= 13 && age <= 17;
  const isAdult = age >= 18;

  const profileLang = st.profileLang || st.lang || st.currentLang || 'en-US';

  set({
    // Role mode by age (NOT interpreter)
    mode: isKid ? 'child' : (isTeen ? 'teen' : 'adult'),

    // Feature flags
    tutorActive : (isKid || isTeen),          // Tutor ON for kids/teens
    voiceEnabled: (isKid || isAdult),         // Voice ON for kids/adults, OFF for teens

    // Language lock to profile
    profileLang,
    currentLang: profileLang,
  });

  // Let app.js update pills and start/stop SR
  window.dispatchEvent(new Event('profile:loaded'));
  window.dispatchEvent(new Event('login:ready'));
}

function wireOnceOrDefer() {
  if (INIT_WIRED) return true;
  // We need the buttons/forms to exist
  if (!$id('openLoginBtn') || !$id('openSignupBtn') || !$id('authDialog')) return false;

  INIT_WIRED = true;

  // Buttons in the main UI
  const openLoginBtn  = $id('openLoginBtn');
  const openSignupBtn = $id('openSignupBtn');
  const logoutBtn     = $id('logoutBtn');

  // Dialog + Forms
  const dlg   = $id('authDialog');
  const title = $id('authModeTitle');

  const loginForm     = $id('loginForm');
  const loginEmail    = $id('loginEmail');
  const loginPassword = $id('loginPassword');
  const loginBtn      = $id('loginBtn');
  const switchToSignupBtn = $id('switchToSignupBtn');
  const authCloseBtn1 = $id('authCloseBtn1');

  const signupForm     = $id('signupForm');
  const signupName     = $id('signupName');
  const signupSex      = $id('signupSex');
  const signupAge      = $id('signupAge');
  const signupLang     = $id('signupLang');
  const signupEmail    = $id('signupEmail');
  const signupPassword = $id('signupPassword');
  const signupBtn      = $id('signupBtn');
  const switchToLoginBtn = $id('switchToLoginBtn');
  const authCloseBtn2  = $id('authCloseBtn2');

  function openLogin(){
    if (title) title.textContent = 'Log in';
    show(loginForm, true); show(signupForm, false);
    openDialog(dlg);
    setTimeout(()=> loginEmail?.focus(), 0);
  }
  function openSignup(){
    if (title) title.textContent = 'Create your profile';
    show(loginForm, false); show(signupForm, true);
    openDialog(dlg);
    setTimeout(()=> signupName?.focus(), 0);
  }

  // Openers
  openLoginBtn?.addEventListener('click', openLogin);
  openSignupBtn?.addEventListener('click', openSignup);
  logoutBtn?.addEventListener('click', logout);

  // Submits
  loginBtn?.addEventListener('click', login);
  signupBtn?.addEventListener('click', signup);
  loginForm?.addEventListener('submit', (e)=>{ e.preventDefault(); login(); });
  signupForm?.addEventListener('submit', (e)=>{ e.preventDefault(); signup(); });
  switchToSignupBtn?.addEventListener('click', openSignup);
  switchToLoginBtn?.addEventListener('click', openLogin);
  authCloseBtn1?.addEventListener('click', ()=> closeDialog(dlg));
  authCloseBtn2?.addEventListener('click', ()=> closeDialog(dlg));

  // ---- Actions ----

  async function login(){
    const email = (loginEmail?.value||'').trim();
    const pass  = (loginPassword?.value||'').trim();
    if(!email || !pass){
      setStatus('Enter email & password', { toast: true, kind: 'error' });
      return;
    }

    const fb = firebaseReady();
    if(!fb.ok){
      // Dev quick path
      const devUid = ('dev-' + (email || 'local').toLowerCase().replace(/[^\w]/g,'_'));
      const safe   = { uid: devUid, displayName: email, email };
      set({ uid:safe.uid, user:safe });
      setStatus(`Signed in (dev) as ${email}`, { toast: true, kind: 'success' });

      const { isReturning } = loadSession(safe.uid); 
      LAST_IS_RETURNING = isReturning;
      const prof = loadProfile(safe.uid); // should return saved {name, age, lang} if present
      if(!prof.hasProfile){
        // first time in dev → create a default profile (user can edit in Signup)
        setProfile({ name: email.split('@')[0], sex:'', age:30, lang:'en-US' });
      } else {
        // IMPORTANT: hydrate state from existing profile so language isn’t lost
        set({
          name: (prof.name || '').trim(),
          age: Number(prof.age ?? 18),
          profileLang: prof.lang || 'en-US',
          currentLang: prof.lang || 'en-US',
        });
      }

      applyAgeDefaults();
      closeDialog(dlg);
      await Ctrl.afterLoginBootstrap({ isReturning });
      return;
    }

    setStatus('Signing in…', { toast: true });
    try {
      await fb.app.auth().signInWithEmailAndPassword(email, pass);
      // onAuthStateChanged will finish the flow
    } catch(e){
      setStatus(e?.message || 'Login failed', { toast: true, kind: 'error' });
    }
  }

  async function signup(){
    const name = (signupName?.value||'').trim();
    const sex  = (signupSex?.value||'').trim();
    const age  = parseInt((signupAge?.value||'18'),10)||18;
    const lang = (signupLang?.value||'en-US').trim();
    const email= (signupEmail?.value||'').trim();
    const pass = (signupPassword?.value||'').trim();

    // PROFILE-ONLY path (already signed in; just save local profile)
    if (PROFILE_ONLY) {
      try {
        setProfile({ name: name || getFirstName(), sex, age, lang });
        applyAgeDefaults();
        setStatus('Profile saved', { toast: true, kind: 'success' });
        closeDialog(dlg);
        await Ctrl.afterLoginBootstrap({ isReturning: false });
      } finally {
        PROFILE_ONLY = false;
        if (signupBtn){ signupBtn.textContent = 'Create account'; signupBtn.disabled = false; }
      }
      return;
    }

    if(!email || !pass){
      setStatus('Enter email & password to sign up', { toast: true, kind: 'error' });
      return;
    }

    const fb = firebaseReady();
    if(!fb.ok){
      // Dev fallback: create local account/session
      const safe = { uid:'dev-uid', displayName: name||email, email: email||'dev@local' };
      set({ uid:safe.uid, user:safe });
      setProfile({ name, sex, age, lang });
      applyAgeDefaults();
      setStatus(`Signed up (dev) as ${safe.email}`, { toast: true, kind: 'success' });
      closeDialog(dlg);
      const { isReturning } = loadSession(safe.uid);
      await Ctrl.afterLoginBootstrap({ isReturning });
      return;
    }

    // Real Firebase signup
    if (signupBtn){ signupBtn.disabled = true; signupBtn.textContent = 'Creating…'; }
    setStatus('Creating account…', { toast: true });

    try{
      await fb.app.auth().createUserWithEmailAndPassword(email, pass);
      if(name){ try { await fb.app.auth().currentUser.updateProfile({ displayName: name }); } catch {} }
      setProfile({ name, sex, age, lang });
      applyAgeDefaults();
      setStatus('Account created — signing you in…', { toast: true, kind: 'success' });
      // onAuthStateChanged will fire next and handle greeting/assessment
    } catch(e){
      if(e?.code === 'auth/email-already-in-use'){
        setStatus('Email in use — signing you in…', { toast: true });
        try{
          await fb.app.auth().signInWithEmailAndPassword(email, pass);
          setProfile({ name: name || (window.firebase.auth().currentUser?.displayName||''), sex, age, lang });
          applyAgeDefaults();
        }catch(err){
          setStatus(err?.message || 'Auto-login failed', { toast: true, kind: 'error' });
        }
      } else {
        setStatus(e?.message || 'Sign up failed', { toast: true, kind: 'error' });
      }
    } finally {
      if (signupBtn){ signupBtn.textContent = 'Create account'; signupBtn.disabled = false; }
    }
  }

  async function logout(){
    const fb = firebaseReady();
    if(!fb.ok){ set({ uid:null, user:null }); setStatus('Signed out (dev)', { toast: true }); return; }
    try{ await fb.app.auth().signOut(); setStatus('Goodbye!', { toast: true }); }
    catch(e){ setStatus(e?.message || 'Logout failed', { toast: true, kind: 'error' }); }
  }

  // Firebase state
  const fb = firebaseReady();
  if (fb.ok) {
    try {
      fb.app.auth().setPersistence(window.firebase.auth.Auth.Persistence.LOCAL).catch(()=>{});
      fb.app.auth().onAuthStateChanged(async user => {
        const signedIn = !!user;

        show($id('openLoginBtn'),  !signedIn);
        show($id('openSignupBtn'), !signedIn);
        show($id('logoutBtn'),      signedIn);

        if (!signedIn) {
          set({ uid: null, user: null });
          setStatus('Signed out', { toast: true });
          return;
        }

        const safe = { uid: user.uid, displayName: user.displayName || '', email: user.email || '' };
        set({ uid: user.uid, user: safe });

        setStatus(`Signed in as ${safe.email || getFirstName()}`, { toast: true, kind: 'success' });

        // Load session (history/memory) + profile
        const { isReturning } = loadSession(user.uid);
        LAST_IS_RETURNING = isReturning;

        const prof = loadProfile(user.uid);   // hydrates state with name/age/lang if stored
        if (!prof.hasProfile) {
          // Complete profile locally (no extra Firebase call)
          PROFILE_ONLY = true;
          const title = $id('authModeTitle');
          const signupBtn = $id('signupBtn');
          const signupEmail = $id('signupEmail');

          if (title) title.textContent = 'Complete your profile';
          if (signupBtn) signupBtn.textContent = 'Save profile';
          if (signupEmail) signupEmail.value = safe.email || '';

          show($id('loginForm'), false);
          show($id('signupForm'), true);
          openDialog($id('authDialog'));
          setStatus('Signed in — please complete your profile', { toast: true });
          return;
        }

        // With a profile present, apply age defaults and continue
        // We have a stored profile: hydrate state with its values first
        try {
          set({
            name: (prof.name || '').trim(),
            age: Number(prof.age ?? 18),
            // CRITICAL: lock both profileLang and currentLang to the saved language
            profileLang: (prof.lang || 'en-US'),
            currentLang: (prof.lang || 'en-US'),
          });
        } catch { /* no-op */ }
        applyAgeDefaults();

        //closeDialog($id('authDialog'));
        // Continue boot flow
        dlg?.close();
        await Ctrl.afterLoginBootstrap({ isReturning });
      });
    } catch {
      // Firebase available but something went wrong; fall back
      devSignedOut();
    }
  } else {
    devSignedOut();
  }

  function devSignedOut(){
    show($id('openLoginBtn'), true);
    show($id('openSignupBtn'), true);
    show($id('logoutBtn'), false);
    set({ uid:null, user:null });
    setStatus('Signed out (dev)', { toast: true });
  }

  return true;
}

export function init() {
  // If DOM not ready, wire after content is loaded
  if (!wireOnceOrDefer()) {
    if (document.readyState === 'loading') {
      window.addEventListener('DOMContentLoaded', () => wireOnceOrDefer(), { once: true });
    } else {
      // DOM is ready but elements not yet in DOM (rare), try shortly
      setTimeout(() => wireOnceOrDefer(), 0);
    }
  }
}