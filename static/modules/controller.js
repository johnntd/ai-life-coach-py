// static/modules/controller.js
import { getState, set, pushHistory, getFirstName } from 'state';
import * as API from 'api';
import * as TTS from 'tts';
import * as Board from 'board';
import { appendBubble, setModelTag, setStatus } from 'ui';

let turnToken = 0;

export function initController(){
  // Echo board clicks immediately as a user bubble
  window.addEventListener('board:user-echo', (e) => {
    const txt = (e.detail ?? '').toString().trim();
    if (txt) { appendBubble('user', txt); pushHistory('user', txt); }
  });

  // Board event → send to /chat
  window.addEventListener('board:event', (e) => {
    handleUserTurn('', e.detail);
  });
}

export async function handleUserTurn(text = '', boardEvent = null){
  const st = getState();
  if (!st.uid) { setStatus('Please sign in to use Sunny.'); return; }
  const token = ++turnToken;

  if (text) { appendBubble('user', text); pushHistory('user', text); }
  setStatus('Thinking…');

  // Language policy (lock unless interpreter)
  const useInterpreter = st.mode === 'interpreter';
  const targetLang = useInterpreter
    ? (st.currentLang || st.profileLang || 'en-US')
    : (st.profileLang || st.currentLang || 'en-US');

  const payload = {
    user_text: text,
    include_seed: false,
    uid: st.uid,
    name: getFirstName(),
    age: st.age,
    mode: st.mode,
    lang: targetLang,
    profile_lang: st.profileLang,
    no_lang_guess: !useInterpreter,
    interpreter: useInterpreter,
    tutor: st.mode === 'tutor',
    study: !!st.studyEnabled,
    history: st.history.slice(-12),
    prefs: st.prefs,
    memory: { plan_json: st.plan_json, last_assessed_at: st.last_assessed_at },
    board_event: boardEvent
  };

  let out;
  try { out = await API.chat(payload); }
  catch (err) { console.error('[controller] chat error', err); setStatus('Network error'); return; }
  if (token !== turnToken) return;

  const reply = (out?.reply || '').trim();
  if (reply){
    appendBubble('coach', reply);
    pushHistory('assistant', reply);
    set({ lastCoach: reply, _lastCoachAt: Date.now() });
  }
  setModelTag(out?.model_used || 'model');
  try { await TTS.speak(reply); } catch {}

  const allowBoard = getState().studyEnabled || !!boardEvent;
  if (out?.board && allowBoard){
    Board.render(out.board);
    mirrorBoardAsBubble(out.board, reply);
  } else if (!allowBoard){
    Board.clear();
  }
  setStatus('Ready');
}

function mirrorBoardAsBubble(board, alreadySaid = ''){
  if (!board || !Array.isArray(board.blocks)) return;
  const said = alreadySaid.toLowerCase();
  const quiz = board.blocks.find(b => b.type === 'quiz' && b.question);
  const text = board.blocks.find(b => b.type === 'text' && b.md);
  const title = board.title;

  let snippet = '';
  if (quiz) snippet = quiz.question;
  else if (title) snippet = title;
  else if (text) snippet = stripMd(text.md).slice(0,160);

  if (!snippet) return;
  const s = snippet.toLowerCase();
  if (!said.includes(s.slice(0, Math.min(20, s.length)))){
    appendBubble('coach', snippet);
    pushHistory('assistant', snippet);
  }
}
function stripMd(md){ return String(md||'').replace(/\*\*(.*?)\*\*/g,'$1').replace(/_(.*?)_/g,'$1'); }

export function afterLoginBootstrap({ isReturning = false } = {}){
  const st = getState();
  const first = getFirstName() || 'friend';
  if (isReturning){
    return handleUserTurn(`Greet me by my first name (${first}). Resume exactly where we left off with the next small step.`);
  }
  if (st.mode === 'child'){
    return handleUserTurn(`Greet me by my first name (${first}). Start a quick kid assessment with one short question at a time.`);
  }
  if (st.mode === 'teen' || st.mode === 'tutor'){
    return handleUserTurn(`Greet me by my first name (${first}). Ask if I need help with homework and offer to look at a photo of a problem.`);
  }
  return handleUserTurn(`Greet me by my first name (${first}). Ask how you can help today (languages, skills/career, day-to-day problems).`);
}
