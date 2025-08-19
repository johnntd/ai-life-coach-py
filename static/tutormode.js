// tutormode.js — simple toggle scaffold for Tutor mode
// (You can expand with tutor-specific behaviors later.)

let tutorMode = false;

// host utils (future use)
let callChat, speak, appendBubble, addToHistory, setStatus;

export function initTutorMode(opts = {}) {
  ({ utils: { callChat, speak, appendBubble, addToHistory, setStatus } = {} } = opts);
}

export function isEnabled() { return tutorMode; }

export function toggle() {
  tutorMode = !tutorMode;
  try {
    const btn = document.getElementById("tutorBtn");
    if (btn) {
      btn.textContent = tutorMode ? "Tutor: ON" : "Tutor";
      btn.setAttribute("aria-pressed", tutorMode ? "true" : "false");
    }
  } catch {}
  return tutorMode;
}
