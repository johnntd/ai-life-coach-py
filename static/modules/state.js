// /static/modules/state.js  (v7) — single source of truth + persistence

export const CONFIG = {
  SILENCE_HOLD : 350,
  MAX_UTT      : 5000,
  MIN_TALK     : 300,
  TIMESLICE    : 200,
  COOLDOWN_TTS : 650,
  ECHO_WINDOW  : 2500
};

const _state = {
  talking: false,
  cooldown: false,

  // Language & age/mode
  voiceEnabled: false,         // set by mode on login
  currentLang: 'en-US',
  profileLang: 'en-US',        // <-- NEW: persisted “user’s chosen language”
  age: 18,
  mode: 'adult',               // 'child'|'teen'|'adult'|'tutor'|'interpreter'

  // Identity
  uid: null,
  user: null,                  // sanitized firebase user { uid, displayName, email }
  profile: null,               // { name, sex, age, lang }

  // Conversation
  lastCoach: '',
  _lastCoachAt: 0,
  history: [],                 // [{role, content, t}]

  // Memory
  lastLoginAt: 0,
  plan_json: null,             // “memory” payload we pass to /chat
  last_assessed_at: null,

  // UI prefs
  prefs: { langs: ['en-US','vi-VN','es-ES','ja-JP','ko-KR','zh-CN'] }
};

const listeners = new Map();
const KEY_SESSION = (uid)=> `sunny:v7:session:${uid}`;
const KEY_PROFILE = (uid)=> `sunny:v7:profile:${uid}`;

function sanitizeUser(u){ return !u ? null : { uid: u.uid, displayName: u.displayName || '', email: u.email || '' }; }

export function getState(){ return { ..._state, user: sanitizeUser(_state.user) }; }

export function set(partial){
  Object.assign(_state, partial);
  emit('state:change', getState());
  if(_state.uid){
    saveSession(_state.uid);
    if(_state.profile) saveProfile(_state.uid, _state.profile);
  }
}

export function on(evt, cb){
  if(!listeners.has(evt)) listeners.set(evt, new Set());
  listeners.get(evt).add(cb);
  return ()=>listeners.get(evt)?.delete(cb);
}
export function emit(evt, payload){ (listeners.get(evt)||[]).forEach(cb=>{ try{ cb(payload); }catch(e){ console.error(e); } }); }

export function pushHistory(role, content){
  _state.history.push({ role, content, t: Date.now() });
  emit('history:add', { role, content });
  if(_state.uid) saveSession(_state.uid);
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

  // CRITICAL: lock both languages
  _state.profileLang = lang;
  _state.currentLang = lang;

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
    const raw = localStorage.getItem(KEY_PROFILE(uid));
    if(!raw) return { hasProfile:false };
    const profile = JSON.parse(raw);
    setProfile(profile); // updates age/mode/langs/voiceEnabled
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
      profileLang: _state.profileLang,           // <-- NEW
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
    const raw = localStorage.getItem(KEY_SESSION(uid));
    if(!raw) return { isReturning:false };
    const data = JSON.parse(raw);
    set({
      history: data.history || [],
      age: data.age ?? _state.age,
      mode: data.mode ?? _state.mode,
      currentLang: data.currentLang || _state.currentLang,
      profileLang: data.profileLang || data.currentLang || _state.profileLang, // <-- NEW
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

export function clearSession(uid){ try{ localStorage.removeItem(KEY_SESSION(uid)); }catch{} }

/* ---------- Tiny debug helper ---------- */
export function __dumpLang(){
  const st = getState();
  console.debug('[state] lang dump', { currentLang: st.currentLang, profileLang: st.profileLang, mode: st.mode, age: st.age });
  return { currentLang: st.currentLang, profileLang: st.profileLang, mode: st.mode, age: st.age };
}
