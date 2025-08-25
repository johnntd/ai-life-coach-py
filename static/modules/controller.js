// /static/modules/controller.js  (v26)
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

export async function handleUserTurn(text = '', boardEvent = null){
  const st = getState();
  if (!st.uid) { setStatus('Please sign in to use Sunny.'); return; }
  if (busy) { console.debug('[controller] drop turn while busy'); return; }
  busy = true;

  if (text) appendUserOnce(text);
  setStatus('Thinking…');
  const token = ++turnToken;

  const interpreterOn = (st.mode === 'interpreter');
  let userTextForModel = text;
  if (!interpreterOn) {
    userTextForModel = `${text}\n\n[Note: Please reply only in ${st.profileLang || 'en-US'}.]`;
  }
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
    history: (st.history || []).slice(-12),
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
    busy = false;
    return;
  }
  if (token !== turnToken) { busy = false; return; }

  // Clean reply (strip "(dev) " prefix)
  const replyRaw   = String(out?.reply || '').trim();
  const reply      = replyRaw.replace(/^\(dev\)\s*/i, '');
  const snippet    = boardSnippet(out?.board);

  // Choose coach text to speak/show
  let coachText = reply || snippet || '';

  // Avoid echoing the user's own text
  if (text && sig(coachText) === sig(text)) coachText = '';

  // If both reply & snippet exist and are near-duplicates, prefer reply
  if (reply && snippet) {
    const rSig = sig(reply), sSig = sig(snippet);
    if (rSig === sSig || rSig.includes(sSig) || sSig.includes(rSig)) {
      coachText = reply;
    }
  }

  // If nothing to say and no new board, bail quietly
  if (!coachText && !out?.board) { setStatus('Ready'); busy = false; return; }

  const modelUsed = String(out?.model_used || '');
  const isDev     = modelUsed.toLowerCase() === 'dev';

  // Show bubble only if not dev (you asked to hide dev text in the chat)
  if (coachText && !isDev) {
    appendCoachOnce(coachText);
  }

  // Save last coach for echo-guard and SR
  if (coachText) {
    set({ lastCoach: coachText, _lastCoachAt: Date.now() });
    try { window.dispatchEvent(new CustomEvent('coach:utterance', { detail: coachText })); } catch {}
  }

  setModelTag(modelUsed || 'model');

  // Speak (even in dev so you hear the beep/TTS), only if Voice is ON
  try {
    if (coachText && getState().voiceEnabled) {
      await TTS.speak(coachText);
    }
  } catch {}

  // Board sync
  const allowBoard = getState().studyEnabled || !!boardEvent;
  if (out?.board && allowBoard) {
    Board.render(out.board);
  } else if (!allowBoard) {
    Board.clear();
  }

  setStatus('Ready');
  busy = false;
}

export function afterLoginBootstrap({ isReturning = false } = {}){
  const st = getState();
  const first = getFirstName() || 'friend';
  if (isReturning){
    return handleUserTurn(`Greet me by my first name (${first}). Resume exactly where we left off with the next small step.`);
  }
  if (st.age < 13){
    return handleUserTurn(`Greet me by my first name (${first}). Start a quick kid assessment with one short question at a time.`);
  }
  if (st.age < 18){
    return handleUserTurn(`Greet me by my first name (${first}). Ask if I need homework help. Offer to look at a photo of a problem.`);
  }
  return handleUserTurn(`Greet me by my first name (${first}). Ask how you can help today (languages, skills/career, day-to-day problems).`);
}