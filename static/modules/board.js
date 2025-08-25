// /static/modules/board.js  (v24)
import { els, ensureBoardOpen } from 'ui';

export function clear(){
  const b = els.boardContent; if(!b) return;
  b.innerHTML = '';
}

export function render(board){
  if(!board){ clear(); return; }
  ensureBoardOpen();
  const b = els.boardContent; if(!b) return;
  b.innerHTML = '';

  if(board.title){
    const h = document.createElement('div');
    h.className = 'board-title';
    h.textContent = board.title;
    b.appendChild(h);
  }

  for(const blk of (board.blocks||[])){
    const div = document.createElement('div'); div.className='board-block';
    switch(blk.type){
      case 'text': {
        div.innerHTML = toMD(blk.md||'');
        break;
      }
      case 'steps': {
        div.innerHTML = `<ol>${(blk.items||[]).map(it=>`<li>${escapeHtml(it)}</li>`).join('')}</ol>`;
        break;
      }
      case 'quiz': {
        div.appendChild(renderQuiz(blk));
        break;
      }
      case 'input': {
        div.appendChild(renderInput(blk));
        break;
      }
      case 'image': {
        div.innerHTML = `<img alt="" src="${blk.src}" style="max-width:100%"/>`;
        break;
      }
      case 'youtube': {
        div.innerHTML = `<iframe width="560" height="315" src="https://www.youtube.com/embed/${blk.id}" allowfullscreen></iframe>`;
        break;
      }
      case 'table': {
        div.appendChild(renderTable(blk));
        break;
      }
      case 'code': {
        div.innerHTML = `<pre><code class="${blk.lang||''}">${escapeHtml(blk.text||'')}</code></pre>`;
        break;
      }
      default:
        div.textContent = '[Unsupported block]';
    }
    b.appendChild(div);
  }
  try { document.getElementById('studyBoard')?.scrollIntoView({ behavior:'smooth', block:'start' }); } catch {}
}

function renderQuiz(q){
  const wrap = document.createElement('div');
  wrap.className = 'quiz';
  if (q.question){
    const p = document.createElement('div'); p.className='q'; p.textContent = q.question; wrap.appendChild(p);
  }
  const row = document.createElement('div'); row.className='quiz-row';
  (q.options||[]).forEach((opt, idx) => {
    const btn = document.createElement('button');
    btn.className = 'pill';
    btn.textContent = String(opt);
    btn.addEventListener('click', () => {
      if (btn.dataset.clicked) return;          // fire once
      btn.dataset.clicked = '1';
      // Fast user echo (once)
      window.dispatchEvent(new CustomEvent('board:user-echo', { detail: String(opt) }));
      // Full event back to controller
      const detail = { id: q.id || 'quiz', kind: 'choice', question: q.question, choice: opt, index: idx };
      window.dispatchEvent(new CustomEvent('board:event', { detail }));
      // Visually mark selection
      row.querySelectorAll('button').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
    }, { once: false });
    row.appendChild(btn);
  });
  wrap.appendChild(row);
  if (q.tip){
    const tip = document.createElement('div'); tip.className='tip'; tip.textContent = q.tip; wrap.appendChild(tip);
  }
  return wrap;
}

// --- minimal helpers below (same as your previous utils) ---
function toMD(md){
  return String(md||'')
    .replace(/\*\*(.*?)\*\*/g,'<strong>$1</strong>')
    .replace(/_(.*?)_/g,'<em>$1</em>')
    .replace(/`([^`]+)`/g,'<code>$1</code>')
    .replace(/\n/g,'<br/>');
}
function escapeHtml(s){ return String(s||'').replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m])); }
function renderInput(i){
  const wrap = document.createElement('div');
  const lbl  = document.createElement('div'); lbl.textContent = i.prompt || '';
  const inp  = document.createElement('input'); inp.type='text'; inp.placeholder = 'Type here…';
  const btn  = document.createElement('button'); btn.className='pill'; btn.textContent='Submit';
  btn.addEventListener('click', ()=>{
    const val = inp.value.trim();
    if (!val) return;
    // Echo once
    window.dispatchEvent(new CustomEvent('board:user-echo', { detail: val }));
    const detail = { id: i.id || 'input', kind: 'input', value: val };
    window.dispatchEvent(new CustomEvent('board:event', { detail }));
    btn.disabled = true;
  }, { once: true });
  wrap.append(lbl, inp, btn);
  return wrap;
}
function renderTable(t){
  const table = document.createElement('table');
  (t.rows||[]).forEach(r=>{
    const tr = document.createElement('tr');
    (r||[]).forEach(c=>{
      const td = document.createElement('td'); td.textContent = String(c); tr.appendChild(td);
    });
    table.appendChild(tr);
  });
  return table;
}
