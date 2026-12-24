// src/components/AIAssistant/VendorAIAssistant/creditConfirmationView.js
//
// Confirmarea costului în credite pentru acțiunile AI cerute prin asistent
// (backend/src/ai/copilotRouter.js -> resultType "credit_confirmation").
// Serverul decide CE e taxabil și cât costă; aici doar afișăm oferta și
// retrimitem mesajul cu jetonul semnat de server. Fără jeton valid serverul
// cere din nou confirmarea - interfața nu poate ocoli costul.
// Azi serverul NU trimite acest răspuns (AI_CREDITS_CONFIRM_ACTIONS oprit).

/** Oferta din răspunsul copilotului, sau null dacă nu e o cerere de confirmare. */
export function creditConfirmationFromResult(result) {
  if (result?.resultType !== "credit_confirmation") return null;
  const quote = result.creditConfirmation || {};
  const credits = Number(quote.credits);
  if (!quote.token || !Number.isFinite(credits) || !result.pendingMessage) return null;
  return {
    credits,
    token: String(quote.token),
    expiresAt: quote.expiresAt || null,
    pendingMessage: String(result.pendingMessage),
  };
}

export function creditsLabel(credits) {
  const n = Number(credits) || 0;
  return n === 1 ? "1 credit AI" : `${n} credite AI`;
}

/** Oferta a expirat (10 minute pe server)? */
export function isCreditConfirmationExpired(confirmation, now = Date.now()) {
  const exp = Date.parse(confirmation?.expiresAt || "");
  return Number.isFinite(exp) && exp <= now;
}

/** Contextul trimis la confirmare: cel obișnuit + jetonul. */
export function creditConfirmationContext(baseContext, confirmation) {
  return { ...(baseContext || {}), creditConfirmation: confirmation.token };
}

export const CREDIT_CANCELLED_MESSAGE = "Am anulat acțiunea. Nu s-a consumat niciun credit.";
export const CREDIT_EXPIRED_MESSAGE = "Confirmarea a expirat. Trimite din nou cererea ca să vezi costul actualizat.";
