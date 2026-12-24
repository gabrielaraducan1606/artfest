// backend/src/services/ai/aiCreditConfirmation.js
//
// Confirmarea costului în credite când asistentul GRATUIT ar porni o acțiune care consumă credite
// (ex. „schimbă prețul produsului X” = assistant_platform_action).
//
// Regula (decizia din 2026-12-09): utilizatorul e informat ÎNAINTE despre cost și confirmă executarea.
// Confirmarea e un jeton semnat de server (HMAC), legat de utilizator, funcționalitate, cost și mesaj,
// cu expirare scurtă: clientul nu poate „declara” singur că a confirmat și nu îl poate refolosi
// pentru alt mesaj, altă acțiune sau alt utilizator.
//
// Implicit OPRIT (AI_CREDITS_CONFIRM_ACTIONS nesetat): asistentul se comportă exact ca azi.
// Se pornește odată cu aplicarea creditelor, după actualizarea interfeței asistentului.

import crypto from "node:crypto";
import { creditCostFor, isMeteredFeature } from "../../config/aiFeatures.js";
import { aiSettings } from "./aiSettings.js";

/* prețurile curente (Admin), citite pe server la emitere și la verificare */
const currentPrices = () => {
  try {
    return aiSettings.get().featureCredits;
  } catch {
    return null;
  }
};

const TTL_MS = 10 * 60 * 1000;

export function isCreditConfirmationEnabled(env = process.env) {
  return ["1", "true", "on", "yes"].includes(String(env.AI_CREDITS_CONFIRM_ACTIONS ?? "").trim().toLowerCase());
}

function secret(env) {
  const s = env.AI_CREDITS_CONFIRM_SECRET || env.JWT_SECRET;
  if (!s) throw new Error("ai_credit_confirmation_secret_missing");
  return s;
}

/* amprenta mesajului (normalizat) - jetonul e valabil doar pentru aceeași cerere */
export function messageFingerprint(message) {
  const normalized = String(message || "").normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  return crypto.createHash("sha256").update(normalized).digest("base64url").slice(0, 32);
}

function sign(payload, env) {
  return crypto.createHmac("sha256", secret(env)).update(payload).digest("base64url");
}

/**
 * Oferta de confirmare: costul și jetonul semnat.
 * @returns {{ feature, credits, token, expiresAt }}
 */
export function issueCreditConfirmation({ userId, feature, message, input = {}, env = process.env, now = Date.now(), prices = currentPrices() }) {
  if (!userId) throw new Error("ai_credit_confirmation_user_required");
  if (!isMeteredFeature(feature)) throw new Error("ai_credit_confirmation_not_metered");
  const credits = creditCostFor(feature, input, prices);
  const exp = now + TTL_MS;
  const payload = [String(userId), feature, credits, messageFingerprint(message), exp].join(".");
  const token = `${Buffer.from(payload).toString("base64url")}.${sign(payload, env)}`;
  return { feature, credits, token, expiresAt: new Date(exp).toISOString() };
}

/**
 * Verifică jetonul pentru utilizatorul, funcționalitatea și mesajul CURENTE (determinate de server).
 * @returns {{ ok: true, credits } | { ok: false, reason }}
 */
export function verifyCreditConfirmation({ token, userId, feature, message, input = {}, env = process.env, now = Date.now(), prices = currentPrices() }) {
  try {
    const [encoded, signature] = String(token || "").split(".");
    if (!encoded || !signature) return { ok: false, reason: "missing" };
    const payload = Buffer.from(encoded, "base64url").toString("utf8");
    const expected = sign(payload, env);
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: "invalid" };
    const [tUser, tFeature, tCredits, tPrint, tExp] = payload.split(".");
    if (Number(tExp) < now) return { ok: false, reason: "expired" };
    if (tUser !== String(userId) || tFeature !== feature || tPrint !== messageFingerprint(message)) {
      return { ok: false, reason: "mismatch" };
    }
    // costul se recalculează pe server: dacă prețul s-a schimbat între timp, se cere o nouă confirmare
    if (Number(tCredits) !== creditCostFor(feature, input, prices)) return { ok: false, reason: "price_changed" };
    return { ok: true, credits: Number(tCredits) };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}
