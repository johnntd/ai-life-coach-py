// static/modules/board.js  (v14)
import { els, ensureBoardOpen } from 'ui';

let lastBoard = null;

export function clear(){
  const b = els.boardContent; if (!b) return;
  b.innerHTML = '';
  lastBoard = null;
}

export function render(board){
  if (!board) { clear(); return; }
  ensureBoardOpen();
  const b = els.boardContent; if (!b) return;
  b.innerHTML = '';
  lastBoard = board;

  if (board.title){
    const h = document.createElement('div');
    h.className = 'board-title';
    h.textContent = board.title;
    b.appendChild(h);
  }

  for (const blk of (board.blocks || [])){
    const div = document.createElement('div'); div.className = 'board-block';
    switch (blk.type){
      case 'text':
        div.innerHTML = toMD(blk.md || '');
        break;

      case 'steps':
        div.innerHTML = `<ol>${(blk.items||[]).map(it => `<li>${escapeHtml(it)}</li>`).join('')}</ol>`;
        break;

      case 'quiz':
        div.appendChild(renderQuiz(blk));
        break;

      case 'input':
        div.appendChild(renderInput(blk));
        break;

      case 'image':
        div.innerHTML = `<img alt="" loading="lazy" src="${escapeAttr(blk.src||'')}" style="max-width:100%"/>`;
        break;

      case 'youtube': {
        const id = String(blk.id||'').replace(/[^-\w]/g,'');
        div.innerHTML = `<iframe title="Video" loading="lazy" width="560" height="315"
            src="https://www.youtube.com/embed/${id}"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
            referrerpolicy="no-referrer" allowfullscreen></iframe>`;
        break;
      }

      case 'table':
        div.appendChild(renderTable(blk));
        break;

      case 'code':
        div.innerHTML = `<pre><code class="${escapeAttr(blk.lang||'')}">${escapeHtml(blk.text||'')}</code></pre>`;
        break;

      default:
        div.textContent = '[Unsupported block]';
    }
    b.appendChild(div);
  }

  // Scroll & focus after layout paints
  requestAnimationFrame(() => {
    document.getElementById('studyBoard')?.scrollIntoView({ behavior:'smooth', block:'start' });
    const focusable = b.querySelector('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
    if (focusable) try { focusable.focus({ preventScroll:true }); } catch {}
  });
}

/* ----------------- helpers ----------------- */

function renderQuiz(blk){
  // blk: { id, question, options[], answer? }
  const wrap = document.createElement('div');
  const q = document.createElement('div');
  q.className = 'quiz-q';
  q.textContent = blk.question || 'Choose one:';
  wrap.appendChild(q);

  const row = document.createElement('div');
  row.className = 'quiz-options';
  (blk.options||[]).forEach((opt, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'action-pill';
    btn.textContent = String(opt);
    btn.addEventListener('click', () => {
      disableSiblings(row);
      dispatchBoardEvent({
        id: blk.id || `quiz_${hash(blk.question||'')}`,
        kind: 'quiz',
        choiceIndex: i,
        choiceText: String(opt)
      });
    });
    row.appendChild(btn);
  });
  wrap.appendChild(row);
  return wrap;
}

function renderInput(blk){
  // blk: { id, prompt, placeholder }
  const wrap = document.createElement('div');
  const p = document.createElement('label');
  p.className = 'input-prompt';
  p.textContent = blk.prompt || 'Type your answer:';
  const inp = document.createElement('input');
  inp.type = 'text';
  inp.placeholder = blk.placeholder || '';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn primary';
  btn.textContent = 'Submit';

  function send(){
    const val = inp.value.trim();
    if (!val) return;
    dispatchBoardEvent({
      id: blk.id || `input_${hash(blk.prompt||'')}`,
      kind: 'input',
      value: val
    });
    inp.disabled = true; btn.disabled = true;
  }
  btn.addEventListener('click', send);
  inp.addEventListener('keydown', (e)=> { if(e.key==='Enter') send(); });

  wrap.appendChild(p); wrap.appendChild(inp); wrap.appendChild(btn);
  wrap.classList.add('board-input');
  return wrap;
}

function renderTable(blk){
  const table = document.createElement('table');
  if (blk.header){
    const tr = document.createElement('tr');
    for (const h of blk.header) {
      const th = document.createElement('th'); th.textContent = h; tr.appendChild(th);
    }
    table.appendChild(tr);
  }
  for (const row of (blk.rows||[])) {
    const tr = document.createElement('tr');
    for (const cell of row) {
      const td = document.createElement('td'); td.textContent = cell; tr.appendChild(td);
    }
    table.appendChild(tr);
  }
  return table;
}

function dispatchBoardEvent(detail){
  // Echo the user's choice into the chat immediately (visual sync)
  if (detail.kind === 'quiz' && detail.choiceText) {
    window.dispatchEvent(new CustomEvent('board:user-echo', { detail: detail.choiceText }));
  }
  if (detail.kind === 'input' && detail.value) {
    window.dispatchEvent(new CustomEvent('board:user-echo', { detail: detail.value }));
  }
  // Tell the controller to send it to /chat
  window.dispatchEvent(new CustomEvent('board:event', { detail }));
}

function disableSiblings(container){
  container.querySelectorAll('button').forEach(b => b.disabled = true);
}

function toMD(md){  // ultra-light markdown (bold/italic/links)
  return String(md||'')
    .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
    .replace(/_(.*?)_/g, '<em>$1</em>')
    .replace(/\[(.+?)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
}
function escapeHtml(s){ return String(s||'').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
function escapeAttr(s){ return String(s||'').replace(/"/g, '&quot;'); }
function hash(s){ let h=0; for(let i=0;i<s.length;i++){ h=((h<<5)-h)+s.charCodeAt(i); h|=0; } return Math.abs(h); }
