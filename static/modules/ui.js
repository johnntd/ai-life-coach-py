// static/modules/ui.js
// DOM helpers and chat/board UX that preserve your existing layout
const $  = (s)=> document.querySelector(s);
const $$ = (s)=> Array.from(document.querySelectorAll(s));

export const els = {
  log: $('#log'),
  model: $('#model'),
  text: $('#text'),
  send: $('#send'),
  // status element in the header
  authStatus: $('#authStatus') || $('#status'),
  status:     $('#authStatus') || $('#status'),

  // audio element
  ttsAudio: $('#ttsAudio'),

  // board
  studyBoard: $('#studyBoard'),
  boardContent: $('#boardContent'),
  boardPreviewWrap: $('#boardPreviewWrap'),
  boardPreview: $('#boardPreview'),

  // controls
  moreMenu: $('#moreMenu'),
  fileInput: $('#fileInput'),
  cameraBtn: $('#cameraBtn'),
  uploadBtn: $('#uploadBtn'),
  studyBtn: $('#studyBtn'),
  interpreterBtn: $('#interpreterBtn'),
  tutorBtn: $('#tutorBtn'),
  voiceBtn: $('#voiceBtn'),

  // camera modal
  cameraModal: $('#cameraModal'),
  cameraVideo: $('#cameraVideo'),
  cameraCanvas: $('#cameraCanvas'),
  sendSnapshotBtn: $('#sendSnapshotBtn'),

  // auth buttons (inside the page header/footer)
  loginBtn:  $('#loginBtn'),
  signupBtn: $('#signupBtn'),
  logoutBtn: $('#logoutBtn'),
};

export function appendBubble(role, text){
  const div = document.createElement('div');
  div.className = role === 'user' ? 'bubble user' : 'bubble coach';
  div.textContent = text;
  els.log?.appendChild(div);
  els.log?.scrollTo({ top: els.log.scrollHeight, behavior: 'smooth' });
}

export function setModelTag(s){ if(els.model) els.model.textContent = s; }

let lastStatus = '';
export function setStatus(s, opts = {}) {
  if (s == null) return;
  if (els.authStatus) {
    els.authStatus.textContent = String(s);
    pulse(els.authStatus);
  }
  if (opts.toast) toast(String(s), opts.kind);
  lastStatus = String(s);
}

// Minimal toast (no CSS file needed)
export function toast(msg, kind = 'info') {
  let wrap = document.getElementById('sunny-toast-wrap');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.id = 'sunny-toast-wrap';
    Object.assign(wrap.style, {
      position:'fixed', right:'12px', bottom:'12px', zIndex: 2147483647,
      display:'flex', flexDirection:'column', gap:'8px', pointerEvents:'none'
    });
    document.body.appendChild(wrap);
  }
  const node = document.createElement('div');
  node.textContent = msg;
  node.role = 'status';
  Object.assign(node.style, {
    pointerEvents:'auto',
    padding:'10px 12px', borderRadius:'10px',
    background: kind === 'error' ? 'rgba(244,67,54,.95)'
             : kind === 'success' ? 'rgba(76,175,80,.95)'
             : 'rgba(33,33,33,.95)',
    color:'#fff', boxShadow:'0 6px 20px rgba(0,0,0,.25)', maxWidth:'320px',
    transition:'opacity .3s', opacity:'1'
  });
  wrap.appendChild(node);
  setTimeout(()=>{ node.style.opacity='0'; setTimeout(()=> node.remove(), 320); }, 2400);
}

function pulse(el){
  try { el.animate([{opacity:.75},{opacity:1}], {duration:250, iterations:1}); } catch {}
}

export function setActionActive(el, on){ if(!el) return; el.classList.toggle('active', !!on); }
export function ensureBoardOpen(){ els.studyBoard?.classList.add('open'); }
export function ensureBoardClosed(){ els.studyBoard?.classList.remove('open'); }