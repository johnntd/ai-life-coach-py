// /static/modules/state.js  (v9) — single source of truth + persistence
// Add once (e.g., state.js top‑level)
window.__SUNNY_DEBUG = true; // flip to false for prod
window.__SUNNY_SESSION = 's' + Math.random().toString(36).slice(2, 7);
const D = (...a) => window.__SUNNY_DEBUG && console.debug('[Sunny]', window.__SUNNY_SESSION, ...a);
export const CONFIG = {
  SILENCE_HOLD : 350,
  MAX_UTT      : 5000,
  MIN_TALK     : 300,
  TIMESLICE    : 200,
  COOLDOWN_TTS : 650,
  ECHO_WINDOW  : 2500
};

/* ---------- Voice defaults ---------- */
const DEFAULT_TTS_VOICE = 'alloy';
const DEFAULT_VOICE_BY_LANG = {
  'en-US': 'alloy',
  'vi-VN': 'alloy',
  'es-ES': 'alloy',
  'ja-JP': 'alloy',
  'ko-KR': 'alloy',
  'zh-CN': 'alloy'
};

/* ---------- In-memory state ---------- */
/* ---------- In-memory state ---------- */
const _state = {
  talking: false,
  cooldown: false,

  // Audio/voice
  voiceEnabled: false,              // set by mode on login
  ttsVoice: DEFAULT_TTS_VOICE,      // locked per profile language

  // Language & profile
  currentLang: 'en-US',
  profileLang: 'en-US',             // user's chosen language (persisted)
  age: 18,
  mode: 'adult',                    // 'child'|'teen'|'adult'|'tutor'|'interpreter'

  // Identity
  uid: null,
  user: null,                       // sanitized firebase user { uid, displayName, email }
  profile: null,                    // { name, sex, age, lang }

  // Conversation
  lastCoach: '',
  _lastCoachAt: 0,                  // (legacy) keep for compatibility
  lastCoachAt: 0,                   // NEW: canonical timestamp in ms
  history: [],                      // [{role, content, t}]

  // Expect/wait window (NEW)
  awaitingUser: false,
  expectUntil: 0,

  // Turn ordering (NEW)
  turnToken: 0,

  // Memory
  lastLoginAt: 0,
  plan_json: null,
  last_assessed_at: null,

  // UI prefs
  prefs: {
    langs: ['en-US','vi-VN','es-ES','ja-JP','ko-KR','zh-CN'],
    voiceByLang: { ...DEFAULT_VOICE_BY_LANG }
  }
};

/* ---------- Storage keys (with migration from v6 -> v7) ---------- */
const KEY_SESSION          = (uid)=> `sunny:v7:session:${uid}`;
const KEY_PROFILE          = (uid)=> `sunny:v7:profile:${uid}`;
const LEGACY_KEY_SESSION   = (uid)=> `sunny:v6:session:${uid}`;
const LEGACY_KEY_PROFILE   = (uid)=> `sunny:v6:profile:${uid}`;

/* ---------- Events/helpers ---------- */
const listeners = new Map();

function sanitizeUser(u){
  return !u ? null : { uid: u.uid, displayName: u.displayName || '', email: u.email || '' };
}

// Canonical runtime flags used across SR/TTS/Controller
const CANON = {
  talking: false,       // TTS is currently speaking
  cooldown: false,      // short post-TTS window where SR may be gated
  awaitingUser: false,  // UI/Board is waiting for user input
  expectUntil: 0,       // timestamp (ms) until which we accept user input
  lastCoach: '',        // last coach utterance text (clean)
  lastCoachAt: 0,       // when the coach last spoke (ms)
  turnToken: 0,         // monotonically increasing per-turn token
};

export function getState(){
  return { ..._state, user: sanitizeUser(_state.user) };
}

export function set(partial){
  Object.assign(_state, partial);
  emit('state:change', getState());
  if(_state.uid){
    saveSession(_state.uid);
    if(_state.profile) saveProfile(_state.uid, _state.profile);
  }
}

// Time helper
export function now() { return Date.now(); }

// Mark the last coach utterance (for SR echo guard)
export function markCoach(text) {
  const clean = String(text || '').trim();
  const ts = Date.now();

  // 1) Use set() for the canonical fields (so persistence hooks still run)
  set({ lastCoach: clean, lastCoachAt: ts });

  // 2) Also update the legacy underscore key directly (bypass any filters)
  _state._lastCoachAt = ts;

  // 3) Optionally emit a slim change for listeners that track the legacy key specifically
  try { emit('state:change', { _lastCoachAt: ts }); } catch {}
}

// TTS talking flag + short cooldown window after speech
export function setTalking(v) { set({ talking: !!v }); }
export function startCooldown(ms = 650) {
  set({ cooldown: true });
  setTimeout(() => set({ cooldown: false }), ms);
}

// Expect-window helpers: controller uses these when a quiz/input appears
export function startExpecting(ms = 10000) {
  const until = now() + ms;
  set({ awaitingUser: true, expectUntil: until });

  // Tell SR to temporarily boost sensitivity for this expect window
  window.dispatchEvent(new CustomEvent('sr:expectBoost'));
}
export function stopExpecting() { set({ awaitingUser: false, expectUntil: 0 }); }
export function isExpecting() {
  const s = getState();
  return !!(s.awaitingUser && now() < s.expectUntil);
}

// Per-turn token: controller increments once per user turn and drops stale replies
export function nextTurnToken() {
  const n = (getState().turnToken || 0) + 1;
  set({ turnToken: n });
  return n;
}

// (Optional but handy) Simple event bus passthrough if you already have on/emit:
// export { on, emit } from './wherever-your-event-bus-lives.js';


export function on(evt, cb){
  if(!listeners.has(evt)) listeners.set(evt, new Set());
  listeners.get(evt).add(cb);
  return ()=>listeners.get(evt)?.delete(cb);
}

export function emit(evt, payload){
  (listeners.get(evt)||[]).forEach(cb=>{ try{ cb(payload); }catch(e){ console.error(e); } });
}

export function pushHistory(role, content){
  _state.history.push({ role, content, t: Date.now() });
  emit('history:add', { role, content });
  if(_state.uid) saveSession(_state.uid);
}

function pickVoiceFor(lang){
  const code = (lang || 'en-US');
  const map  = _state?.prefs?.voiceByLang || {};
  return map[code] || DEFAULT_TTS_VOICE;
}

/* ---------- Profile helpers ---------- */
export function setProfile(p){
  if(!p) return;

  // normalize + commit
  const name = (p.name||'').trim();
  const sex  = (p.sex||'').trim();
  const age  = Math.max(1, parseInt(p.age||_state.age,10)||18);
  const lang = (p.lang||_state.currentLang||'en-US').trim();
  const mode = age<13? 'child' : age<18? 'teen' : 'adult';

  _state.profile = { name, sex, age, lang };
  _state.age = age;
  _state.mode = mode;

  // Lock language & voice to profile language
  _state.profileLang = lang;
  _state.currentLang = lang;
  _state.ttsVoice    = pickVoiceFor(lang);

  // audio defaults: ON for child/adult, OFF for teen
  _state.voiceEnabled = (mode==='child' || mode==='adult');

  emit('state:change', getState());
  if(_state.uid) saveProfile(_state.uid, _state.profile);
}

export function getFirstName(){
  const n = _state?.profile?.name || _state?.user?.displayName || _state?.user?.email || 'friend';
  return n.split('@')[0].trim().split(/\s+/)[0] || 'friend';
}

/* ---------- Persistence ---------- */
function saveProfile(uid, profile){
  try{ localStorage.setItem(KEY_PROFILE(uid), JSON.stringify(profile)); }catch{}
}

export function loadProfile(uid){
  try{
    // Try v7
    let raw = localStorage.getItem(KEY_PROFILE(uid));
    // Migrate v6 -> v7 if needed
    if(!raw){
      const legacy = localStorage.getItem(LEGACY_KEY_PROFILE(uid));
      if (legacy) {
        localStorage.setItem(KEY_PROFILE(uid), legacy);
        localStorage.removeItem(LEGACY_KEY_PROFILE(uid));
        raw = legacy;
      }
    }
    if(!raw) return { hasProfile:false };
    const profile = JSON.parse(raw);
    setProfile(profile); // updates age/mode/lang/voiceEnabled/ttsVoice
    return { hasProfile:true, profile };
  }catch(e){
    console.warn('[state] loadProfile failed', e);
    return { hasProfile:false };
  }
}

function saveSession(uid){
  try{
    const data = {
      history: _state.history.slice(-50),
      age: _state.age,
      mode: _state.mode,
      currentLang: _state.currentLang,
      profileLang: _state.profileLang,
      ttsVoice: _state.ttsVoice,
      prefs: _state.prefs,
      last_assessed_at: _state.last_assessed_at,
      plan_json: _state.plan_json,
      lastLoginAt: Date.now()
    };
    localStorage.setItem(KEY_SESSION(uid), JSON.stringify(data));
  }catch{}
}

export function loadSession(uid){
  try{
    // Try v7
    let raw = localStorage.getItem(KEY_SESSION(uid));
    // Migrate v6 -> v7 if needed
    if(!raw){
      const legacy = localStorage.getItem(LEGACY_KEY_SESSION(uid));
      if (legacy) {
        localStorage.setItem(KEY_SESSION(uid), legacy);
        localStorage.removeItem(LEGACY_KEY_SESSION(uid));
        raw = legacy;
      }
    }
    if(!raw) return { isReturning:false };
    const data = JSON.parse(raw);
    set({
      history: data.history || [],
      age: data.age ?? _state.age,
      mode: data.mode ?? _state.mode,
      currentLang: data.currentLang || _state.currentLang,
      profileLang: data.profileLang || data.currentLang || _state.profileLang,
      ttsVoice: data.ttsVoice || _state.ttsVoice,
      prefs: data.prefs || _state.prefs,
      last_assessed_at: data.last_assessed_at || null,
      plan_json: data.plan_json || null,
      lastLoginAt: Date.now()
    });
    return { isReturning:true, saved: data };
  }catch(e){
    console.warn('[state] loadSession failed', e);
    return { isReturning:false };
  }
}

export function clearSession(uid){
  try{ localStorage.removeItem(KEY_SESSION(uid)); }catch{}
}

/* ---------- Voice control ---------- */
export function setTTSVoice(v){
  _state.ttsVoice = String(v || DEFAULT_TTS_VOICE);
  emit('state:change', getState());
  if(_state.uid) saveSession(_state.uid);
}

/* ---------- Tiny debug helper ---------- */
export function __dumpLang(){
  const st = getState();
  const dump = { currentLang: st.currentLang, profileLang: st.profileLang, mode: st.mode, age: st.age, ttsVoice: st.ttsVoice };
  console.debug('[state] lang dump', dump);
  return dump;
}
