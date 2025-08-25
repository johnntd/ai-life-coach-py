// /static/modules/board.js  (v26)
import { els, ensureBoardOpen } from 'ui';

export function clear(){
  const b = els.boardContent; if(!b) return;
  b.innerHTML = '';
  // Let others know the board is empty now
  window.dispatchEvent(new CustomEvent('board:rendered', { detail: null }));
}

function mountSketchpad(container){
  // wrapper
  const wrap = document.createElement('div');
  wrap.className = 'sketchpad';
  wrap.style.marginTop = '8px';

  // canvas
  const cvs = document.createElement('canvas');
  cvs.width = container.clientWidth - 4;
  cvs.height = Math.max(180, Math.floor((container.clientWidth - 4) * 0.5));
  cvs.style.width = '100%';
  cvs.style.border = '1px solid var(--soft)';
  cvs.style.borderRadius = '8px';
  cvs.style.background = '#0b1b2a';
  const ctx = cvs.getContext('2d');
  ctx.lineWidth = 3;
  ctx.lineJoin = 'round';
  ctx.lineCap  = 'round';
  ctx.strokeStyle = '#7FD3FF';

  // drawing state
  let drawing = false;
  let lastX = 0, lastY = 0;
  const strokes = []; // for undo
  let currentStroke = null;

  const pos = (e) => {
    const r = cvs.getBoundingClientRect();
    const x = (e.touches ? e.touches[0].clientX : e.clientX) - r.left;
    const y = (e.touches ? e.touches[0].clientY : e.clientY) - r.top;
    return { x: Math.max(0, Math.min(cvs.width,  x * (cvs.width  / r.width))),
             y: Math.max(0, Math.min(cvs.height, y * (cvs.height / r.height))) };
  };

  const start = (e) => { e.preventDefault(); drawing = true; currentStroke = []; const p = pos(e); lastX=p.x; lastY=p.y; currentStroke.push([lastX,lastY]); };
  const move  = (e) => {
    if (!drawing) return;
    const p = pos(e);
    ctx.beginPath(); ctx.moveTo(lastX, lastY); ctx.lineTo(p.x, p.y); ctx.stroke();
    lastX = p.x; lastY = p.y;
    currentStroke.push([lastX,lastY]);
  };
  const end = () => { if (drawing) { drawing = false; if (currentStroke && currentStroke.length>1) strokes.push(currentStroke); currentStroke = null; } };

  cvs.addEventListener('pointerdown', start);
  cvs.addEventListener('pointermove',  move);
  cvs.addEventListener('pointerup',    end);
  cvs.addEventListener('pointerleave', end);
  cvs.addEventListener('touchstart', start, {passive:false});
  cvs.addEventListener('touchmove',  move,  {passive:false});
  cvs.addEventListener('touchend',   end);

  // controls
  const row = document.createElement('div');
  row.style.display = 'flex'; row.style.gap = '8px'; row.style.marginTop = '6px';

  const btnClear = document.createElement('button');
  btnClear.className = 'pill'; btnClear.textContent = '🧽 Clear';
  btnClear.onclick = () => { ctx.clearRect(0,0,cvs.width,cvs.height); strokes.length = 0; };

  const btnUndo = document.createElement('button');
  btnUndo.className = 'pill'; btnUndo.textContent = '↩ Undo';
  btnUndo.onclick = () => {
    if (!strokes.length) return;
    strokes.pop();
    ctx.clearRect(0,0,cvs.width,cvs.height);
    // redraw
    ctx.beginPath();
    strokes.forEach(st => {
      for (let i=1;i<st.length;i++){
        const [x0,y0] = st[i-1], [x1,y1]=st[i];
        ctx.moveTo(x0,y0); ctx.lineTo(x1,y1);
      }
    });
    ctx.stroke();
  };

  const btnSend = document.createElement('button');
  btnSend.className = 'pill'; btnSend.textContent = '📤 Send drawing';
  btnSend.onclick = () => {
    const dataURL = cvs.toDataURL('image/png');
    // Quick echo
    window.dispatchEvent(new CustomEvent('board:user-echo', { detail: '(sent a drawing)' }));
    // Full event
    const detail = { id: 'sketch:png', kind: 'image', dataURL };
    window.dispatchEvent(new CustomEvent('board:event', { detail }));
  };

  row.append(btnUndo, btnClear, btnSend);
  wrap.append(cvs, row);
  container.appendChild(wrap);
}

export function render(board){
  if(!board){ clear(); return; }
  ensureBoardOpen();
  const b = els.boardContent; if(!b) return;
  b.innerHTML = '';

  // annotate container for debugging/telemetry
  try {
    b.dataset.boardTitle = board.title || '';
    b.dataset.blockCount = String((board.blocks||[]).length);
  } catch {}

  if(board.title){
    const h = document.createElement('div');
    h.className = 'board-title';
    h.textContent = board.title;
    b.appendChild(h);
  }

  for (const blk of (board.blocks||[])){
    const div = document.createElement('div');
    div.className = 'board-block';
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
        // async decode & friendly sizing
        const img = document.createElement('img');
        img.alt = '';
        img.decoding = 'async';
        img.loading = 'lazy';
        img.style.maxWidth = '100%';
        img.src = blk.src;
        div.appendChild(img);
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

  // Smoothly bring the board into view
  try { document.getElementById('studyBoard')?.scrollIntoView({ behavior:'smooth', block:'start' }); } catch {}
  // NEW: always offer a small sketchpad so kids can draw answers/ideas
  mountSketchpad(b);
  // 🔔 Announce to the app for chat/TTS sync
  window.dispatchEvent(new CustomEvent('board:rendered', { detail: board }));
}

function renderQuiz(q){
  const wrap = document.createElement('div');
  wrap.className = 'quiz';
  if (q.question){
    const p = document.createElement('div');
    p.className='q';
    p.textContent = q.question;
    wrap.appendChild(p);
  }
  const row = document.createElement('div');
  row.className='quiz-row';

  let fired = false; // extra safety to avoid accidental double-send
  (q.options||[]).forEach((opt, idx) => {
    const btn = document.createElement('button');
    btn.className = 'pill';
    btn.textContent = String(opt);
    btn.addEventListener('click', () => {
      if (fired) return;
      fired = true;

      // Fast user echo (once)
      window.dispatchEvent(new CustomEvent('board:user-echo', { detail: String(opt) }));

      // Full event back to controller
      const detail = { id: String(q.id || 'quiz'), kind: 'choice', question: q.question, choice: opt, index: idx };
      window.dispatchEvent(new CustomEvent('board:event', { detail }));

      // Visually mark selection
      row.querySelectorAll('button').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');

      // Allow another selection in a different quiz block
      setTimeout(()=> { fired = false; }, 50);
    });
    row.appendChild(btn);
  });
  wrap.appendChild(row);

  if (q.tip){
    const tip = document.createElement('div');
    tip.className='tip';
    tip.textContent = q.tip;
    wrap.appendChild(tip);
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
function escapeHtml(s){
  return String(s||'').replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
}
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
    const detail = { id: String(i.id || 'input'), kind: 'input', value: val };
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