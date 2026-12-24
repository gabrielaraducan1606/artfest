// src/features/aiCredits/aiCreditsEvents.js
//
// Semnalul comun „nu sunt credite AI” / „creditele nu pot fi verificate”: orice acțiune AI taxabilă refuzată de
// server (409 ai_credits_unavailable sau 503 ai_credits_temporarily_unavailable, din lib/api.js) anunță panoul de
// credite din Asistentul Artfest, care afișează mesajul și, la sold insuficient, cumpărarea directă.

export const AI_CREDITS_NEEDED_EVENT = "ai-credits:needed";
export const AI_CREDITS_CHANGED_EVENT = "ai-credits:changed";

const CODES = new Set(["ai_credits_unavailable", "ai_credits_temporarily_unavailable"]);

/** Detaliul evenimentului pentru un răspuns de eroare, sau null dacă nu ține de credite. */
export function aiCreditsNeededDetail(status, data) {
  const code = data?.error;
  if (!CODES.has(code) || (status !== 409 && status !== 503)) return null;
  return {
    code,
    temporary: code === "ai_credits_temporarily_unavailable",
    reason: data?.reason || null,
    message: data?.message || (code === "ai_credits_unavailable" ? "Nu mai ai credite AI disponibile." : "Creditele AI nu pot fi verificate momentan."),
    available: Number.isFinite(Number(data?.available)) ? Math.max(0, Number(data.available)) : null,
  };
}

export function reportAiCreditsNeeded(status, data, target = globalThis.window) {
  const detail = aiCreditsNeededDetail(status, data);
  if (!detail || !target?.dispatchEvent || typeof CustomEvent === "undefined") return false;
  target.dispatchEvent(new CustomEvent(AI_CREDITS_NEEDED_EVENT, { detail }));
  return true;
}

/** După o operațiune taxabilă reușită: panoul își recitește soldul. */
export function reportAiCreditsChanged(target = globalThis.window) {
  if (!target?.dispatchEvent || typeof CustomEvent === "undefined") return;
  target.dispatchEvent(new CustomEvent(AI_CREDITS_CHANGED_EVENT));
}
