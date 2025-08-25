// /static/modules/controller.js  (v27)
import { getState, set, pushHistory, getFirstName } from 'state';
import * as API from 'api';
import * as TTS from 'tts';
import * as Board from 'board';
import { appendBubble, setModelTag, setStatus } from 'ui';

let turnToken = 0;
let busy = false;

// --- de-dupe helpers (5s window) ---
let lastUserSig = '',  lastUserAt  = 0;
let lastCoachSig = '', lastCoachAt = 0;
const DEDUPE_MS = 5000;

const norm = s => String(s || '')
  .toLowerCase()
  .replace(/\s+/g, ' ')
  .replace(/[^\p{L}\p{N}\s]/gu, '')
  .trim();

const sig = s => norm(s).slice(0, 200);

function appendUserOnce(text) {
  const now = Date.now(), h = sig(text);
  if (!h) return;
  if (h === lastUserSig && (now - lastUserAt) < DEDUPE_MS) return;
  appendBubble('user', text);
  pushHistory('user', text);
  lastUserSig = h; lastUserAt = now;
}

function appendCoachOnce(text) {
  const now = Date.now(), h = sig(text);
  if (!h) return;
  if (h === lastCoachSig && (now - lastCoachAt) < DEDUPE_MS) return;
  appendBubble('coach', text);
  pushHistory('assistant', text);
  lastCoachSig = h; lastCoachAt = now;
}

// --- Kid assessment scheduling ---
const DAY_MS = 24 * 60 * 60 * 1000;
const REASSESS_DAYS = 30;

function needsKidAssessment(st) {
  const age = Number(st.age ?? 18);
  if (age >= 13) return false;
  const last = Number(st.last_assessed_at || 0);
  if (!last) return true;
  return (Date.now() - last) >= (REASSESS_DAYS * DAY_MS);
}

function markAssessedNow() {
  set({ last_assessed_at: Date.now() });
}

// --- Extract a plan JSON the model returns ---
// We ask the model to label it with [PLAN_JSON] and put the JSON in a ```json``` block.
// This parser is defensive and will also try a raw { ... } if present.
function extractPlanJSON(text) {
  if (!text) return null;
  let m = text.match(/\[PLAN_JSON\][\s\S]*?```json\s*([\s\S]*?)```/i);
  if (m && m[1]) {
    try { return JSON.parse(m[1]); } catch {}
  }
  m = text.match(/\{[\s\S]*\}/);
  if (m) {
    try { return JSON.parse(m[0]); } catch {}
  }
  return null;
}

function stripPlanSection(text) {
  if (!text) return text;
  // Remove [PLAN_JSON] … code fence block if present
  return text
    .replace(/\[PLAN_JSON\][\s\S]*?```json[\s\S]*?```/ig, '')
    .trim();
}

function boardSnippet(board) {
  if (!board || !Array.isArray(board.blocks)) return '';
  const quiz = board.blocks.find(b => b.type === 'quiz' && b.question);
  if (quiz?.question) return quiz.question;
  if (board.title) return board.title;
  const text = board.blocks.find(b => b.type === 'text' && b.md);
  return text ? String(text.md).replace(/\*\*(.*?)\*\*/g,'$1').replace(/_(.*?)_/g,'$1').slice(0,160) : '';
}

export function initController(){
  window.addEventListener('board:user-echo', (e) => {
    const txt = (e.detail ?? '').toString().trim();
    if (txt) appendUserOnce(txt);
  });
  window.addEventListener('board:event', (e) => handleUserTurn('', e.detail));
}

export async function handleUserTurn(text = '', boardEvent = null, opts = {}) {
  const st = getState();
  if (!st.uid) { setStatus('Please sign in to use Sunny.'); return; }

  let token;
  try {
    if (busy) { console.debug('[controller] drop turn while busy'); return; }
    busy = true;

    // don't show internal/control messages if opts.silent === true
    if (text && !opts.silent) appendUserOnce(text);

    setStatus('Thinking…');
    token = ++turnToken;

    const interpreterOn = (st.mode === 'interpreter');
    const targetLang = interpreterOn
      ? (st.currentLang || st.profileLang || 'en-US')
      : (st.profileLang || st.currentLang || 'en-US');

    const age = st.age ?? 18;
    const tutorOn = !!(st.tutorActive || age < 18 || st.mode === 'tutor');

    const payload = {
      user_text: text,
      include_seed: false,
      uid: st.uid,
      name: getFirstName(),
      age: st.age,
      mode: st.mode,
      lang: targetLang,
      profile_lang: st.profileLang,
      no_lang_guess: !interpreterOn,
      interpreter: interpreterOn,
      tutor: tutorOn,
      study: !!st.studyEnabled,
      history: st.history.slice(-12),
      prefs: st.prefs,
      memory: { plan_json: st.plan_json, last_assessed_at: st.last_assessed_at },
      board_event: boardEvent
    };

    let out;
    try {
      out = await API.chat(payload);
    } catch (err) {
      console.error('[controller] chat error', err);
      setStatus('Network error');
      return;
    }
    if (token !== turnToken) { return; }

    const reply = (out?.reply || '').trim().replace(/^$begin:math:text$dev$end:math:text$\s*/i,'');
    if (!reply && !out?.board) { setStatus('Ready'); return; }

    const snippet = boardSnippet(out?.board);
    const rSig = sig(reply), sSig = sig(snippet);

    let coachText = reply || snippet || '';
    if (reply && snippet && (rSig === sSig || rSig.includes(sSig) || sSig.includes(rSig))) {
      coachText = reply;
    }
    if (text && sig(coachText) === sig(text)) {
      coachText = '';
    }
    if (coachText) {
      appendCoachOnce(coachText);
      set({ lastCoach: coachText, _lastCoachAt: Date.now() });
      try { window.dispatchEvent(new CustomEvent('coach:utterance', { detail: coachText })); } catch {}
    }
    setModelTag(out?.model_used || 'model');

    // SAVE plan JSON at the end of an assessment (if provided)
    try {
      const plan = extractPlanJSON(coachText);
      if (plan) {
        set({ plan_json: plan, last_assessed_at: Date.now() });
      }
    } catch {}

    try {
      if (coachText && getState().voiceEnabled) {
        await TTS.speak(coachText);
      }
    } catch {}

    const allowBoard = getState().studyEnabled || !!boardEvent;
    if (out?.board && allowBoard) {
      Board.render(out.board);
    } else if (!allowBoard) {
      Board.clear();
    }

    setStatus('Ready');
  } finally {
    busy = false;
  }
}

// -------- Login bootstrap: send *silent* directives so nothing shows in chat
export function afterLoginBootstrap({ isReturning = false } = {}) {
  const st = getState();
  const first = getFirstName() || 'friend';
  const langCode = (st.profileLang || st.currentLang || 'en-US');

  // Returning users → resume immediately (silent)
  if (isReturning) {
    const msg =
      `Greet me by my first name (${first}). Resume exactly where we left off with the next small step.`;
    return handleUserTurn(msg, null, { silent: true });
  }

  // Kids (<13) → baseline assessment across domains (silent)
  if ((st.age ?? 18) < 13) {
    const msg =
      `Greet me by my first name (${first}). Start a quick kid baseline assessment across reading/listening, ` +
      `phonics/letters, math (very easy first), science/general knowledge, and logic/executive function. ` +
      `Ask ONE very short question at a time. Keep it encouraging and age-appropriate. ` +
      `At the end, produce a concise JSON plan labeled [PLAN_JSON] in a \`\`\`json block.\`\`\` ` +
      `Speak ONLY in my profile language.`;
    return handleUserTurn(msg, null, { silent: true });
  }

  // Teens/adults → light opener (silent so we don't show a control message)
  const msg = `Greet me by my first name (${first}). Ask how you can help today.`;
  return handleUserTurn(msg, null, { silent: true });
}
