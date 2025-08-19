// interpretermode.js — Live Interpreter Mode (EN ↔ VI) helpers

let interpreterMode = false;

// host utils injected by init
let callChat, speak, appendBubble, addToHistory, setStatus;

export function initInterpreterMode(opts = {}) {
  ({ utils: { callChat, speak, appendBubble, addToHistory, setStatus } = {} } = opts);
}

export function isEnabled() { return interpreterMode; }

export function toggle() {
  interpreterMode = !interpreterMode;
  try {
    const btn = document.getElementById("interpreterBtn");
    if (btn) {
      btn.textContent = interpreterMode ? "Interpreter: ON" : "Interpreter";
      btn.setAttribute("aria-pressed", interpreterMode ? "true" : "false");
    }
  } catch {}
  return interpreterMode;
}

/**
 * Optional helper if the app wants to route finals through here.
 * Returns { text } translated.
 */
export async function sendInterpreterFinalChunk(text) {
  if (!text?.trim()) return { text: "" };
  const data = await callChat({ user_text: text, include_seed: false });
  const translated = (data.reply ?? data.text ?? "").trim();
  if (translated) {
    appendBubble?.("coach", translated);
    addToHistory?.({ sender: "coach", text: translated });
    await speak?.(translated);
    setStatus?.("Listening…");
  }
  return { text: translated };
}
