// ============================================================================
// studymode.js — Study Mode + Study Board utilities
// ============================================================================
// Replaceable sections are marked like: ===== [S-BLOCK N] TITLE =====
// Search for them to patch surgically later.
// ============================================================================

// ===== [S-BLOCK 0] INJECTIONS & MODULE STATE =================================
let studyMode = false;
let currentAge = 18;
let MOBILE_MQ = null;

// DOM refs (provided by initStudyMode)
let $studyBoard, $boardContent, $boardPreviewWrap, $boardPreview, $avatarCanvas, $studyBtn;

// Host utilities injected by app.js
let callChat, appendBubble, addToHistory, setStatus, ensureSRStart, onSpeak, setLastCoach, getState;

// Silence nudge state
let silenceTimer = null;
let nudgesSent = 0;
let gateAutoTries = 0;

// ===== [S-BLOCK 1] INIT & PUBLIC API =========================================
export function initStudyMode(opts = {}) {
  ({
    dom: {
      studyBoard: $studyBoard,
      boardContent: $boardContent,
      boardPreviewWrap: $boardPreviewWrap,
      boardPreview: $boardPreview,
      avatarCanvas: $avatarCanvas,
      studyBtn: $studyBtn,
      MOBILE_MQ: MOBILE_MQ
    } = {},
    utils: {
      callChat: callChat,
      appendBubble: appendBubble,
      addToHistory: addToHistory,
      setStatus: setStatus,
      ensureSRStart: ensureSRStart,
      onSpeak: onSpeak,
      setLastCoach: setLastCoach,
      getState: getState
    } = {}
  } = opts);

  // Wire the Study toggle if present
  $studyBtn?.addEventListener("click", () => setEnabled(!studyMode));
  MOBILE_MQ?.addEventListener?.("change", updateBoardVisibility);
}

export function setEnabled(flag) {
  studyMode = !!flag;
  if ($studyBtn) {
    $studyBtn.textContent = studyMode ? "Study: ON" : "Study";
    $studyBtn.setAttribute("aria-pressed", studyMode ? "true" : "false");
  }
  updateBoardVisibility();
}
export function toggle() { setEnabled(!studyMode); }
export function isEnabled() { return studyMode; }

export function setAge(age) { currentAge = Number(age || 18); }
export function isChild() { return (currentAge|0) < 13; }
export function isTeen() { return (currentAge|0) >= 13 && (currentAge|0) < 18; }
export function isAdult() { return (currentAge|0) >= 18; }

// ===== [S-BLOCK 2] BOARD VISIBILITY ==========================================
export function updateBoardVisibility() {
  if (!$studyBoard) return;
  const onMobile = !!MOBILE_MQ?.matches;
  if (onMobile) {
    showBoard(!!studyMode);
  } else {
    if (isChild()) showBoard(!!studyMode);
    else           showBoard(true);        // keep board visible for teens/adults on desktop
  }
}
export function showBoard(on) {
  if ($studyBoard) $studyBoard.hidden = !on;
}
export function showAvatar(on) {
  if ($avatarCanvas) $avatarCanvas.style.display = on ? "block" : "none";
}

// ===== [S-BLOCK 3] TEN-FRAME RENDERER ========================================
export function renderTenFrame(data = {}) {
  const { count = 0, second_count = 0, title } = data;
  const svgNS = "http://www.w3.org/2000/svg";
  const W = 420, H = 160, PAD = 24, cols = 5, rows = 2;
  const cw = (W - PAD*2) / cols, ch = (H - PAD*2) / rows;

  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.style.width = "100%";
  svg.style.height = "auto";
  svg.style.background = "#0f1d46";
  svg.style.border = "1px solid #283056";
  svg.style.borderRadius = "8px";

  // grid
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const rect = document.createElementNS(svgNS, "rect");
      rect.setAttribute("x", PAD + c*cw);
      rect.setAttribute("y", PAD + r*ch);
      rect.setAttribute("width", cw);
      rect.setAttribute("height", ch);
      rect.setAttribute("fill", "none");
      rect.setAttribute("stroke", "var(--border)");
      rect.setAttribute("stroke-width", "2");
      svg.appendChild(rect);
    }
  }

  // dots
  const putDot = (i, color) => {
    const r = Math.floor(i / cols), c = i % cols;
    const cx = PAD + c*cw + cw/2, cy = PAD + r*ch + ch/2;
    const circle = document.createElementNS(svgNS, "circle");
    circle.setAttribute("cx", cx); circle.setAttribute("cy", cy);
    circle.setAttribute("r", Math.min(cw, ch) * 0.22);
    circle.setAttribute("fill", color);
    svg.appendChild(circle);
  };

  const a = Math.max(0, Math.min(10, Number(count) || 0));
  const b = Math.max(0, Math.min(10 - a, Number(second_count) || 0));
  for (let i = 0; i < a; i++) putDot(i, "#90e0ef");
  for (let i = a; i < a + b; i++) putDot(i, "#f8c555");

  if (title) {
    const t = document.createElementNS(svgNS, "text");
    t.setAttribute("x", W/2); t.setAttribute("y", 18);
    t.setAttribute("text-anchor", "middle");
    t.setAttribute("fill", "var(--text)");
    t.setAttribute("font-size", "14");
    t.textContent = String(title);
    svg.appendChild(t);
  }

  return svg;
}

// ===== [S-BLOCK 4] GENERIC SHAPES SCENE ======================================
export function renderShapesScene(spec = {}) {
  const svgNS = "http://www.w3.org/2000/svg";
  const W = Number(spec.width ?? 420);
  const H = Number(spec.height ?? 240);
  const norm = (v, axis) => {
    const n = Number(v);
    return isFinite(n) ? (n <= 1 ? (axis === "x" ? W : H) * n : n) : 0;
  };

  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.style.width = "100%";
  svg.style.height = "auto";
  svg.style.background = spec.bg || "#0f1d46";
  svg.style.border = "1px solid #283056";
  svg.style.borderRadius = "8px";

  if (spec.grid) {
    const step = Number(spec.grid.step ?? 20);
    const color = spec.grid.color || "#18224f";
    for (let x = 0; x <= W; x += step) {
      const l = document.createElementNS(svgNS, "line");
      l.setAttribute("x1", x); l.setAttribute("x2", x);
      l.setAttribute("y1", 0); l.setAttribute("y2", H);
      l.setAttribute("stroke", color); l.setAttribute("stroke-width", "1");
      svg.appendChild(l);
    }
    for (let y = 0; y <= H; y += step) {
      const l = document.createElementNS(svgNS, "line");
      l.setAttribute("x1", 0); l.setAttribute("x2", W);
      l.setAttribute("y1", y); l.setAttribute("y2", y);
      l.setAttribute("stroke", color); l.setAttribute("stroke-width", "1");
      svg.appendChild(l);
    }
  }

  const shapes = Array.isArray(spec.shapes) ? spec.shapes : [];
  const strokeDefault = spec.stroke || "var(--border)";
  const fillDefault   = spec.fill   || "none";
  const styleEl = (el, s = {}) => {
    el.setAttribute("stroke", s.stroke || strokeDefault);
    el.setAttribute("stroke-width", s.strokeWidth ?? s["stroke-width"] ?? 3);
    el.setAttribute("fill", s.fill ?? fillDefault);
    if (s.dash) el.setAttribute("stroke-dasharray", s.dash);
    if (s.opacity != null) el.setAttribute("opacity", s.opacity);
    return el;
  };

  for (const s of shapes) {
    const t = String(s.type || "").toLowerCase();
    let el = null;

    if (t === "circle") {
      el = document.createElementNS(svgNS, "circle");
      el.setAttribute("cx", norm(s.cx ?? s.x ?? 0.5, "x"));
      el.setAttribute("cy", norm(s.cy ?? s.y ?? 0.5, "y"));
      el.setAttribute("r",  norm(s.r  ?? s.radius ?? 40, "x"));
      styleEl(el, s);

    } else if (t === "ellipse") {
      el = document.createElementNS(svgNS, "ellipse");
      el.setAttribute("cx", norm(s.cx ?? 0.5, "x"));
      el.setAttribute("cy", norm(s.cy ?? 0.5, "y"));
      el.setAttribute("rx", norm(s.rx ?? 40, "x"));
      el.setAttribute("ry", norm(s.ry ?? 24, "y"));
      styleEl(el, s);

    } else if (t === "rect" || t === "rectangle" || t === "square") {
      el = document.createElementNS(svgNS, "rect");
      const w = norm(s.w ?? s.width  ?? 80, "x");
      const h = norm(s.h ?? s.height ?? 60, "y");
      let x   = norm(s.x ?? 0.5, "x");
      let y   = norm(s.y ?? 0.5, "y");
      if (s.anchor === "center") { x -= w/2; y -= h/2; }
      el.setAttribute("x", x); el.setAttribute("y", y);
      el.setAttribute("width", w); el.setAttribute("height", h);
      if (s.rx) el.setAttribute("rx", s.rx);
      styleEl(el, s);

    } else if (t === "line") {
      el = document.createElementNS(svgNS, "line");
      el.setAttribute("x1", norm(s.x1, "x")); el.setAttribute("y1", norm(s.y1, "y"));
      el.setAttribute("x2", norm(s.x2, "x")); el.setAttribute("y2", norm(s.y2, "y"));
      styleEl(el, s);

    } else if (t === "arc") {
      const cx = norm(s.cx ?? 0.5, "x"), cy = norm(s.cy ?? 0.5, "y");
      const r  = norm(s.r  ?? 40, "x");
      const a0 = (Number(s.startAngle) || 0)   * Math.PI/180;
      const a1 = (Number(s.endAngle)   || 180) * Math.PI/180;
      const large = Math.abs(a1 - a0) > Math.PI ? 1 : 0;
      const sweep = a1 > a0 ? 1 : 0;
      const x0 = cx + r * Math.cos(a0), y0 = cy + r * Math.sin(a0);
      const x1 = cx + r * Math.cos(a1), y1 = cy + r * Math.sin(a1);
      el = document.createElementNS(svgNS, "path");
      el.setAttribute("d", `M ${x0} ${y0} A ${r} ${r} 0 ${large} ${sweep} ${x1} ${y1}`);
      styleEl(el, s);
      el.setAttribute("fill", "none");

    } else if (t === "path") {
      el = document.createElementNS(svgNS, "path");
      el.setAttribute("d", s.d || "");
      styleEl(el, s);

    } else if (t === "polygon" || t === "polyline") {
      el = document.createElementNS(svgNS, t);
      const pts = (s.points || []).map(p => `${norm(p[0], "x")},${norm(p[1], "y")}`).join(" ");
      el.setAttribute("points", pts);
      styleEl(el, s);
      if (t === "polyline" && !s.fill) el.setAttribute("fill", "none");

    } else if (t === "text" || t === "label") {
      el = document.createElementNS(svgNS, "text");
      el.setAttribute("x", norm(s.x ?? 0.5, "x"));
      el.setAttribute("y", norm(s.y ?? 0.5, "y"));
      el.setAttribute("text-anchor", s.anchorX || "middle");
      el.setAttribute("dominant-baseline", s.anchorY || "middle");
      el.setAttribute("fill", s.fill || "var(--text)");
      el.setAttribute("font-size", s.fontSize || 16);
      el.textContent = String(s.text ?? s.label ?? "");
    }

    if (el) svg.appendChild(el);
  }
  return svg;
}

// ===== [S-BLOCK 5] NUMBER LINE ===============================================
export function renderNumberLineSVG(spec){
  if (!spec) return null;
  const { min=0, max=10, tick=1, path=[] } = spec;
  const svgNS = "http://www.w3.org/2000/svg";
  const W = 420, H = 120, L = 30, R = W-20, Y = 70;
  const scale = (v) => L + ( (v - min) / (max - min) ) * (R - L);

  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.style.width = "100%";
  svg.style.height = "auto";
  svg.style.background = "#0f1d46";
  svg.style.border = "1px solid #283056";
  svg.style.borderRadius = "8px";

  // axis
  const axis = document.createElementNS(svgNS, "line");
  axis.setAttribute("x1", L); axis.setAttribute("x2", R);
  axis.setAttribute("y1", Y); axis.setAttribute("y2", Y);
  axis.setAttribute("stroke", "var(--border)"); axis.setAttribute("stroke-width", "2");
  svg.appendChild(axis);

  // ticks + labels
  for (let v = min; v <= max; v += tick){
    const x = scale(v);
    const t = document.createElementNS(svgNS, "line");
    t.setAttribute("x1", x); t.setAttribute("x2", x);
    t.setAttribute("y1", Y-8); t.setAttribute("y2", Y+8);
    t.setAttribute("stroke", "var(--border)");
    svg.appendChild(t);

    const lab = document.createElementNS(svgNS, "text");
    lab.setAttribute("x", x); lab.setAttribute("y", Y+24);
    lab.setAttribute("text-anchor", "middle");
    lab.setAttribute("fill", "var(--text)");
    lab.setAttribute("font-size", "12");
    lab.textContent = String(v);
    svg.appendChild(lab);
  }

  // hops
  (path || []).forEach((seg) => {
    const x1 = scale(seg.from), x2 = scale(seg.to);
    const line = document.createElementNS(svgNS, "line");
    line.setAttribute("x1", x1); line.setAttribute("x2", x2);
    line.setAttribute("y1", Y-26); line.setAttribute("y2", Y-26);
    line.setAttribute("stroke", "#90e0ef"); line.setAttribute("stroke-width", "3");
    svg.appendChild(line);

    const ah = document.createElementNS(svgNS, "polygon");
    const dir = x2 >= x1 ? 1 : -1;
    const ax = x2, ay = Y-26;
    ah.setAttribute("points", `${ax},${ay} ${ax-6*dir},${ay-4} ${ax-6*dir},${ay+4}`);
    ah.setAttribute("fill", "#90e0ef");
    svg.appendChild(ah);

    if (seg.label){
      const lab = document.createElementNS(svgNS, "text");
      lab.setAttribute("x", (x1+x2)/2); lab.setAttribute("y", Y-36);
      lab.setAttribute("text-anchor", "middle");
      lab.setAttribute("fill", "#90e0ef"); lab.setAttribute("font-size", "12");
      lab.textContent = seg.label;
      svg.appendChild(lab);
    }
  });

  return svg;
}

// ===== [S-BLOCK 6] SPELLING RENDER + PARSER ==================================
export function parseSpellingFromText(text){
  const s = (text || "").trim();

  // “spell: cat” / “let’s spell ‘cat’”
  let m = s.match(/spell(?:ing)?[^A-Za-z]*["'“”]?([A-Za-z]{2,})["'“”]?/i);
  let word = m ? m[1] : null;

  // letter sequences: "C - A - T" or "C A T"
  let letters = null;
  const lines = s.split(/\r?\n|(?<=[.?!])\s+/);
  for (const line of lines) {
    const parts = line.trim().split(/[-–—,\s]+/g).filter(Boolean);
    if (parts.length >= 3 && parts.every(p => /^[A-Za-z]$/.test(p))) {
      letters = parts.map(ch => ch.toUpperCase());
      break;
    }
  }

  if (!word && letters) word = letters.join("");
  if (word && !letters) letters = word.toUpperCase().split("");

  if (!word || !letters) return null;
  return { word: word.toUpperCase(), letters };
}

export function renderSpellingBoard(spell){
  const { word, letters } = spell;

  const wrap = document.createElement("div");
  wrap.className = "spell-board";

  const title = document.createElement("div");
  title.className = "spell-title";
  title.textContent = `Let’s spell: ${word}`;
  wrap.appendChild(title);

  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", "0 0 1000 260");
  svg.classList.add("spell-trace");

  // lines
  const linesY = [70, 120, 170];
  linesY.forEach((y, i) => {
    const ln = document.createElementNS(svgNS, "line");
    ln.setAttribute("x1", "40"); ln.setAttribute("x2", "960");
    ln.setAttribute("y1", y);    ln.setAttribute("y2", y);
    ln.setAttribute("stroke", i === 2 ? "#90e0ef" : "#283056");
    ln.setAttribute("stroke-width", i === 2 ? "3" : "2");
    if (i === 1) ln.setAttribute("stroke-dasharray", "6 6");
    svg.appendChild(ln);
  });

  // fill under
  const fill = document.createElementNS(svgNS, "text");
  fill.setAttribute("x","500"); fill.setAttribute("y","165");
  fill.setAttribute("text-anchor","middle");
  fill.setAttribute("dominant-baseline","middle");
  fill.setAttribute("font-size","180");
  fill.setAttribute("font-family","system-ui, -apple-system, Segoe UI, Roboto, sans-serif");
  fill.setAttribute("fill","#0b1231");
  fill.style.letterSpacing = "14px";
  fill.textContent = word;
  svg.appendChild(fill);

  // outline over
  const outline = document.createElementNS(svgNS, "text");
  outline.setAttribute("x","500"); outline.setAttribute("y","165");
  outline.setAttribute("text-anchor","middle");
  outline.setAttribute("dominant-baseline","middle");
  outline.setAttribute("font-size","180");
  outline.setAttribute("font-family","system-ui, -apple-system, Segoe UI, Roboto, sans-serif");
  outline.setAttribute("fill","none");
  outline.setAttribute("stroke","var(--border)");
  outline.setAttribute("stroke-width","6");
  outline.setAttribute("paint-order","stroke");
  outline.style.letterSpacing = "14px";
  outline.textContent = word;
  svg.appendChild(outline);

  wrap.appendChild(svg);

  // tiles
  const tiles = document.createElement("div");
  tiles.className = "spell-tiles";
  letters.forEach(L => {
    const t = document.createElement("div");
    t.className = "tile";
    t.innerHTML = `<div class="tile-letter">${L}</div>`;
    tiles.appendChild(t);
  });
  wrap.appendChild(tiles);

  return wrap;
}

// ===== [S-BLOCK 7] MATH (KaTeX) ==============================================
let __katexLoading = null;
async function ensureKatexLoaded(){
  if (window.katex && window.renderMathInElement) return true;
  if (__katexLoading) { await __katexLoading; return !!(window.katex && window.renderMathInElement); }
  __katexLoading = new Promise((resolve) => {
    const css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = "https://cdn.jsdelivr.net/npm/katex@0.16.10/dist/katex.min.css";
    document.head.appendChild(css);

    const js = document.createElement("script");
    js.src = "https://cdn.jsdelivr.net/npm/katex@0.16.10/dist/katex.min.js";
    js.defer = true;

    const auto = document.createElement("script");
    auto.src = "https://cdn.jsdelivr.net/npm/katex@0.16.10/dist/contrib/auto-render.min.js";
    auto.defer = true;

    auto.onload = () => resolve(true);
    auto.onerror = () => resolve(false);
    js.onload = () => document.head.appendChild(auto);
    js.onerror = () => resolve(false);

    document.head.appendChild(js);
  });
  await __katexLoading;
  return !!(window.katex && window.renderMathInElement);
}
export function containsMath(text){
  return /(\$\$[\s\S]+?\$\$)|(\$[^$]+?\$)|\\\[|\\\(|\\begin\{(align|equation|gather)\}/.test(text || "");
}
export function renderMathToBoard(text){
  if (!$boardContent) return;
  $boardContent.innerHTML = "";
  const block = document.createElement("div");
  block.className = "math-block";
  block.textContent = text;
  $boardContent.appendChild(block);
  ensureKatexLoaded().then((ok) => {
    if (ok && window.renderMathInElement) {
      try {
        window.renderMathInElement($boardContent, {
          delimiters: [
            { left: "$$", right: "$$", display: true },
            { left: "\\[", right: "\\]", display: true },
            { left: "\\(", right: "\\)", display: false },
            { left: "$",  right: "$",  display: false }
          ],
          throwOnError: false
        });
      } catch {}
    }
  });
}

// ===== [S-BLOCK 8] IMAGE/POEM & BASIC SHAPE (text-driven) ====================
export function parseImageFromText(text){
  if (!text) return null;
  const s = String(text);
  const md = s.match(/!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/);
  if (md) return md[1];
  const data = s.match(/data:image\/(?:png|jpe?g|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]+/i);
  if (data) return data[0];
  const url = s.match(/https?:\/\/[^\s)]+?\.(?:png|jpe?g|gif|webp|svg)(\?[^\s)]*)?/i);
  if (url) return url[0];
  return null;
}
export function setBoardPreviewFromFile(file){
  if (!$boardPreview || !$boardPreviewWrap) return;
  if (file && file.type?.startsWith("image/")){
    const url = URL.createObjectURL(file);
    $boardPreview.onload = () => { try{ URL.revokeObjectURL(url); } catch{} };
    $boardPreview.src = url;
    $boardPreviewWrap.style.display = "block";
  } else {
    $boardPreviewWrap.style.display = "none";
    $boardPreview.removeAttribute("src");
  }
}
export function setBoardImageFromURL(url){
  if (!$boardPreview || !$boardPreviewWrap) return;
  if (!url || !/^https?:\/\/|^data:image\//i.test(url)) {
    $boardPreviewWrap.style.display = "none";
    $boardPreview.removeAttribute("src");
    return;
  }
  $boardPreview.src = url;
  $boardPreviewWrap.style.display = "block";
}

function looksLikePoem(text){
  const t = (text || "");
  if (/haiku|poem|poetry|limerick|acrostic|couplet/i.test(t)) return true;
  const lines = t.split(/\n/).filter(x => x.trim());
  const shortLines = lines.filter(l => l.trim().length <= 60);
  return lines.length >= 3 && (shortLines.length / lines.length) >= 0.6;
}
export function renderPoem(text){
  const wrap = document.createElement("div");
  wrap.style.whiteSpace = "pre-wrap";
  wrap.style.fontStyle = "italic";
  wrap.style.lineHeight = "1.5";
  wrap.style.fontSize = "16px";
  wrap.textContent = (text || "").trim();
  return wrap;
}

// Basic shape from text (circle/square/rectangle/triangle)
export function parseShapeInstruction(text){
  const t = (text || "").toLowerCase();
  let type = null;
  if (/\bdraw\b/.test(t) || /\bshape\b/.test(t) || /\bdiagram\b/.test(t)) {
    if (/\bcircle\b/.test(t))     type = "circle";
    else if (/\bsquare\b/.test(t))    type = "square";
    else if (/\brectangle\b/.test(t)) type = "rectangle";
    else if (/\btriangle\b/.test(t))  type = "triangle";
  }
  if (!type) return null;

  const num = (m, d) => (m && parseFloat(m[1])) || d;
  const r    = num(t.match(/radius\s+(\d{1,3})/), 60);
  const side = num(t.match(/side\s+(\d{1,3})/), 120);
  const w    = num(t.match(/width\s+(\d{1,3})/), 160);
  const h    = num(t.match(/height\s+(\d{1,3})/), 100);
  return { type, r, side, w, h };
}
export function renderShapeSVG(spec){
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", "0 0 400 240");
  svg.style.width = "100%";
  svg.style.height = "auto";
  svg.style.background = "#0f1d46";
  svg.style.border = "1px solid #283056";
  svg.style.borderRadius = "8px";

  // grid
  const grid = document.createElementNS(svgNS, "g");
  for (let x = 0; x <= 400; x += 20) {
    const line = document.createElementNS(svgNS, "line");
    line.setAttribute("x1", x); line.setAttribute("y1", 0);
    line.setAttribute("x2", x); line.setAttribute("y2", 240);
    line.setAttribute("stroke", "#18224f"); line.setAttribute("stroke-width", "1");
    grid.appendChild(line);
  }
  for (let y = 0; y <= 240; y += 20) {
    const line = document.createElementNS(svgNS, "line");
    line.setAttribute("x1", 0); line.setAttribute("y1", y);
    line.setAttribute("x2", 400); line.setAttribute("y2", y);
    line.setAttribute("stroke", "#18224f"); line.setAttribute("stroke-width", "1");
    grid.appendChild(line);
  }
  svg.appendChild(grid);

  const draw = document.createElementNS(svgNS, "g");
  draw.setAttribute("stroke", "var(--border)");
  draw.setAttribute("fill", "none");
  draw.setAttribute("stroke-width", "3");
  const cx = 200, cy = 120;
  const { type, r, side, w, h } = spec;
  let shape;
  if (type === "circle") {
    shape = document.createElementNS(svgNS, "circle");
    shape.setAttribute("cx", cx); shape.setAttribute("cy", cy); shape.setAttribute("r", r);
  } else if (type === "square") {
    shape = document.createElementNS(svgNS, "rect");
    shape.setAttribute("x", cx - side/2); shape.setAttribute("y", cy - side/2);
    shape.setAttribute("width", side); shape.setAttribute("height", side);
  } else if (type === "rectangle") {
    shape = document.createElementNS(svgNS, "rect");
    shape.setAttribute("x", cx - w/2); shape.setAttribute("y", cy - h/2);
    shape.setAttribute("width", w); shape.setAttribute("height", h);
  } else if (type === "triangle") {
    const s = side, hh = s * Math.sqrt(3) / 2;
    const p1 = `${cx},${cy - hh/2}`, p2 = `${cx - s/2},${cy + hh/2}`, p3 = `${cx + s/2},${cy + hh/2}`;
    shape = document.createElementNS(svgNS, "polygon");
    shape.setAttribute("points", `${p1} ${p2} ${p3}`);
  }
  if (shape) draw.appendChild(shape);
  svg.appendChild(draw);

  const label = document.createElementNS(svgNS, "text");
  label.setAttribute("x", 12); label.setAttribute("y", 24);
  label.setAttribute("fill", "var(--text)"); label.setAttribute("font-size", "14");
  label.textContent = spec.type.toUpperCase();
  svg.appendChild(label);

  return svg;
}

// ===== [S-BLOCK 9] BOARD ROUTERS (TEXT/JSON) =================================
export function renderBoardFromText(text){
  if (!$boardContent) return;
  const s = (text || "").trim();
  if (!s) return;

  // Pictures
  const img = parseImageFromText(s);
  setBoardImageFromURL(img);

  // Math / LaTeX
  if (containsMath(s)) { renderMathToBoard(s); return; }

  // Shapes / simple drawings
  const shape = parseShapeInstruction(s);
  if (shape) { $boardContent.innerHTML = ""; $boardContent.appendChild(renderShapeSVG(shape)); return; }

  // Spelling (big board)
  const spell = parseSpellingFromText(s);
  if (spell) { $boardContent.innerHTML = ""; $boardContent.appendChild(renderSpellingBoard(spell)); return; }

  // Poem / verse
  if (looksLikePoem(s)) { $boardContent.innerHTML = ""; $boardContent.appendChild(renderPoem(s)); return; }

  // Fallbacks
  if (/\n/.test(s)) {
    const pre = document.createElement("pre");
    pre.style.margin = "0"; pre.style.whiteSpace = "pre-wrap"; pre.textContent = s;
    $boardContent.innerHTML = ""; $boardContent.appendChild(pre); return;
  }
  const bits = s.split(/(?<=[.!?])\s+/).filter(Boolean).slice(0, 12);
  const ol = document.createElement("ol"); ol.style.margin = "0"; ol.style.paddingLeft = "18px";
  bits.forEach(b => { const li = document.createElement("li"); li.textContent = b; ol.appendChild(li); });
  $boardContent.innerHTML = ""; $boardContent.appendChild(ol);
}

export function renderBoardFromJSON(board){
  if (!board || !$boardContent) return false;
  try {
    const kind  = String(board.kind || "").toLowerCase();
    const data  = board.data || {};
    const items = board.items || [];

    $boardContent.innerHTML = "";

    const title = board.title || data.title;
    if (title) {
      const t = document.createElement("div");
      t.style.fontWeight = "600"; t.style.margin = "0 0 8px"; t.textContent = String(title);
      $boardContent.appendChild(t);
    }

    if (kind === "shapes" || kind === "scene" || (Array.isArray(data.shapes) && data.shapes.length)) {
      $boardContent.appendChild(renderShapesScene(data)); return true;
    }

    if (kind === "ten_frame") { $boardContent.appendChild(renderTenFrame(data)); return true; }

    if (kind === "number_line") {
      const spec = { min: Number(data.min ?? 0), max: Number(data.max ?? 10), tick: Number(data.tick ?? 1), path: Array.isArray(data.path) ? data.path : [] };
      const svg = renderNumberLineSVG(spec); if (svg) $boardContent.appendChild(svg); return true;
    }

    if (kind === "spelling" && (data.word || data.letters)) {
      const word = (data.word || (data.letters || []).join("") || "").toUpperCase();
      const letters = (data.letters || word.split("")).map(x => String(x).toUpperCase());
      $boardContent.appendChild(renderSpellingBoard({ word, letters })); return true;
    }

    if (kind === "formula" && data.latex) { renderMathToBoard("$$" + data.latex + "$$"); return true; }

    if (kind === "math_steps") {
      const ol = document.createElement("ol");
      ol.style.margin = "0"; ol.style.paddingLeft = "18px";
      (data.steps || items || []).forEach(s => { const li=document.createElement("li"); li.textContent=String(s); ol.appendChild(li); });
      $boardContent.appendChild(ol);
      if (board.number_line) {
        const svg = renderNumberLineSVG(board.number_line);
        if (svg) $boardContent.appendChild(document.createElement("div")).appendChild(svg);
      }
      return true;
    }

    if (kind === "poem") {
      $boardContent.appendChild(renderPoem((items && items.join("\n")) || data.text || "")); return true;
    }

    if (kind === "list") {
      const ul = document.createElement("ul"); ul.style.margin = "0"; ul.style.paddingLeft = "18px";
      items.forEach(s => { const li=document.createElement("li"); li.textContent=String(s); ul.appendChild(li); });
      $boardContent.appendChild(ul); return true;
    }

    // Fallback: show JSON (debug)
    const pre = document.createElement("pre"); pre.textContent = JSON.stringify(board, null, 2);
    $boardContent.appendChild(pre); return true;
  } catch (e) {
    console.warn("[board] JSON render failed:", e); return false;
  }
}

// ===== [S-BLOCK 10] HEURISTICS ===============================================
export function getSilenceProfile(){
  if (isChild()) return { ms: 6000,  max: 6 };    // quick nudges for little kids
  if (isTeen())  return { ms: 10000, max: 4 };    // moderate
  return            { ms: 16000, max: 3 };        // gentle pacing for adults
}
export function looksLikeTeachingText(s){
  if (!s) return false;
  const t = s.toLowerCase();
  if (t.length < 120 && /\b(hi|hello|hey)\b/.test(t)) return false;

  const numbered  = /(^|\s)(\n?\d+[\.\)]|•|-)\s/.test(s);
  const stepWords = /\b(step|steps|first,|next,|then,|finally|plan|checkpoints|practice|homework|exercise|solve|how to|study|spell|spelling|letters|phonics|blend|segment|syllable|sound it out)\b/i.test(t);
  const multi     = (s.match(/[\.?!]\s/g)||[]).length >= 2 || s.includes('\n');

  return numbered || stepWords || multi;
}
export function shouldUpdateBoard(userText, reply){
  if (!studyMode) return false;
  if (isChild() && studyMode) return true; // always mirror for young kids
  return looksLikeTeachingText(userText) || looksLikeTeachingText(reply);
}

// ===== [S-BLOCK 11] GATEKEEPING & SILENCE NUDGES =============================
export function isGatekeepingPrompt(text){
  const t = (text || "").toLowerCase();
  return /\b(say (yes|ok)|tell me (yes|ok)|are you ready|should we start|do you want to (continue|learn)|give me (a )?thumbs? up|tap ok)\b/.test(t);
}

export async function autoContinueGate(){
  if (!isChild() || !studyMode) return;
  if (gateAutoTries >= 2) return; gateAutoTries++;

  try{
    const data = await callChat({
      user_text: "yes, please continue.",
      include_seed: false,
      source: "auto_yes_child"
    });

    const reply = (data.reply ?? data.text ?? "").trim();
    if (!reply) return;

    const didJSON = !!(data.board && renderBoardFromJSON(data.board));
    if (!didJSON) renderBoardFromText(reply);

    appendBubble("coach", reply);
    addToHistory({ sender: "coach", text: reply });
    setLastCoach(reply);

    if (getState().voiceEnabled) {
      await onSpeak(reply);
      startSilenceTimer();
    }
  } catch(e){
    console.warn("auto-continue failed", e);
  }
}

export function clearSilenceTimer(){
  if (silenceTimer) { clearTimeout(silenceTimer); silenceTimer = null; }
}

export async function startSilenceTimer(){
  clearSilenceTimer();
  const { voiceEnabled } = getState();
  if (!voiceEnabled) return;

  const { ms, max } = getSilenceProfile();

  silenceTimer = setTimeout(async () => {
    try {
      const { listening, talking } = getState();
      if (!listening || talking || document.hidden || nudgesSent >= max) return;

      const data = await callChat({
        user_text: "",
        include_seed: false,
        no_reply: true,
        source: "nudge_proactive"
      });

      const reply = (data.reply ?? data.text ?? "").trim();
      if (!reply) return;

      appendBubble("coach", reply);
      addToHistory({ sender: "coach", text: reply });
      setLastCoach(reply);

      if ((data.board && renderBoardFromJSON(data.board)) || shouldUpdateBoard("", reply)) {
        if (!data.board) renderBoardFromText(reply);
      }

      nudgesSent++;
      if (getState().voiceEnabled) {
        await onSpeak(reply);
        ensureSRStart(40);
      }
      // keep the proactive chain going
      startSilenceTimer();
    } catch {}
  }, ms);
}

// ============================================================================
// End of studymode.js
// ============================================================================
