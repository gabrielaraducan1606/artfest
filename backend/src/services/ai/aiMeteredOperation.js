// backend/src/services/ai/aiMeteredOperation.js
//
// Mecanismul CENTRALIZAT pentru acțiunile AI taxabile ale furnizorului (docs/credite-ai-analiza.md §15.6):
// rezervare la început -> debitare la succes -> restituire (eliberare) la eșec, pentru toate funcționalitățile.
//
// Costul se calculează O DATĂ per operațiune a furnizorului (creditCostFor din registrul aiFeatures, cu
// prețurile din Admin), NU per apel intern către OpenAI și nu per câmp generat: apelurile AI făcute în
// interiorul operațiunii (inclusiv o operațiune taxabilă imbricată) nu se mai taxează separat.
//
// Debitarea e OPRITĂ implicit și imposibilă în producție (aiCreditFlags.js): cu ea oprită, operațiunea rulează
// exact ca azi, fără nicio citire din portofel. Rutele taxabile îl folosesc prin services/ai/aiCreditMetering.js.
//
// Cu debitarea pornită, operațiunea taxabilă NU rulează gratuit: dacă portofelul nu poate fi verificat (bază
// indisponibilă), răspunsul e 503 „indisponibil temporar”, fără apel AI. Debitarea se decide la terminarea
// handlerului (res.end), nu la închiderea conexiunii: o operațiune terminată cu succes după ce clientul a închis
// pagina se debitează (regula existentă: rezultatul a fost produs); una care nu se termină rămâne rezervată
// până expiră și apare la Admin ca nereconciliată, fără debitare retroactivă.

import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { creditCostFor, isMeteredFeature } from "../../config/aiFeatures.js";
import { isAiCreditDebitActive } from "./aiCreditFlags.js";

const scope = new AsyncLocalStorage();

/** Operațiunea taxabilă în curs (dacă există) - apelurile AI din interiorul ei nu se taxează separat. */
export function currentMeteredOperation() {
  return scope.getStore() || null;
}

export const WALLET_UNAVAILABLE_MESSAGE = "Creditele AI nu pot fi verificate momentan. Încearcă din nou în câteva minute.";

/** Portofelul nu poate fi verificat: operațiunea taxabilă nu se execută (nici gratuit). */
export class AiCreditsTemporarilyUnavailableError extends Error {
  constructor() {
    super(WALLET_UNAVAILABLE_MESSAGE);
    this.name = "AiCreditsTemporarilyUnavailableError";
    this.code = "ai_credits_temporarily_unavailable";
    this.status = 503;
  }
}

/** Refuz ÎNAINTE de orice apel AI: nimic din ce a introdus furnizorul nu e modificat sau pierdut. */
export class AiCreditsUnavailableError extends Error {
  constructor(result) {
    super(result?.message || "Nu mai ai credite AI disponibile.");
    this.name = "AiCreditsUnavailableError";
    this.code = "ai_credits_unavailable";
    this.reason = result?.reason || "no_credits";
    this.status = 409;
    this.available = result?.available ?? 0;
  }
}

/**
 * @param {{ wallet, settings: { get(): { featureCredits } }, isActive?: () => boolean, logger? }} deps
 */
export function createMeteredOperations({ wallet, settings, isActive = () => isAiCreditDebitActive(), logger = console, retryDelaysMs = [200, 1000] } = {}) {
  /**
   * Debitarea după succes, cu reîncercări scurte (idempotentă: commit pe aceeași rezervare nu debitează de două ori).
   * Dacă tot nu se poate scrie, rezervarea rămâne activă, expiră și apare la Admin ca nereconciliată.
   */
  async function commitWithRetry(reservationId) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await wallet.commit({ reservationId });
      } catch (e) {
        if (attempt >= retryDelaysMs.length) {
          logger.warn?.("[ai-credits] commit (nereconciliat):", reservationId, e?.message || e);
          return null;
        }
        await new Promise((r) => setTimeout(r, retryDelaysMs[attempt]));
      }
    }
  }

  /**
   * Rulează o operațiune taxabilă.
   * @param {{ vendorId, feature, input?, idempotencyKey?, operation: () => Promise<any> }} args
   *   input = datele care stabilesc costul (ex. { imageCount }); idempotencyKey = o reîncercare a ACELEIAȘI
   *   operațiuni (ex. antetul Idempotency-Key) nu rezervă de două ori.
   * @returns {Promise<{ result, credits: { active, charged?, available?, notice? } }>}
   */
  async function run({ vendorId, feature, input = {}, idempotencyKey = null, operation }) {
    const parent = currentMeteredOperation();
    if (parent || !isActive() || !vendorId || !isMeteredFeature(feature)) {
      return { result: await operation(), credits: { active: false, nested: Boolean(parent) } };
    }
    const cost = creditCostFor(feature, input, settings?.get?.()?.featureCredits);
    if (cost <= 0) return { result: await operation(), credits: { active: false } };

    const key = idempotencyKey ? `${vendorId}:${feature}:${idempotencyKey}` : crypto.randomUUID();
    let reservation;
    try {
      reservation = await wallet.reserve({ vendorId, feature, credits: cost, idempotencyKey: key });
    } catch (e) {
      // portofelul indisponibil: operațiunea taxabilă NU rulează gratuit
      logger.warn?.("[ai-credits] reserve:", e?.message || e);
      throw new AiCreditsTemporarilyUnavailableError();
    }
    if (!reservation.ok) throw new AiCreditsUnavailableError(reservation);

    let result;
    try {
      result = await scope.run({ vendorId, feature, reservationId: reservation.reservationId, cost }, operation);
    } catch (error) {
      // eșec: nimic debitat
      await wallet.release({ reservationId: reservation.reservationId }).catch((e) => logger.warn?.("[ai-credits] release:", e?.message || e));
      throw error;
    }
    const c = await commitWithRetry(reservation.reservationId);
    if (!c) return { result, credits: { active: true, cost, charged: 0, error: "commit_failed" } };
    return { result, credits: { active: true, cost, charged: c.charged, available: c.available, notice: c.notice || null } };
  }

  /**
   * Middleware Express: o cerere HTTP = o operațiune a furnizorului. Rezervă înainte de handler,
   * debitează dacă răspunsul e de succes (< 400), eliberează altfel (eroare, anulare, conexiune închisă).
   * @param {string} feature
   * @param {{ input?: (req) => object, vendorId?: (req) => string|null }} opts
   */
  function middleware(feature, { input = () => ({}), vendorId = (req) => req.aiVendorId || null } = {}) {
    return async (req, res, next) => {
      const vid = vendorId(req);
      if (!isActive() || !vid || !isMeteredFeature(feature)) return next();
      const cost = creditCostFor(feature, input(req) || {}, settings?.get?.()?.featureCredits);
      if (cost <= 0) return next();
      const header = String(req.get?.("Idempotency-Key") || "").slice(0, 80);
      let reservation;
      try {
        reservation = await wallet.reserve({
          vendorId: vid,
          feature,
          credits: cost,
          idempotencyKey: header ? `${vid}:${feature}:${header}` : crypto.randomUUID(),
        });
      } catch (e) {
        // portofelul indisponibil: acțiunea taxabilă nu rulează gratuit
        logger.warn?.("[ai-credits] reserve:", e?.message || e);
        return res.status(503).json({ error: "ai_credits_temporarily_unavailable", message: WALLET_UNAVAILABLE_MESSAGE });
      }
      if (!reservation.ok) {
        return res.status(409).json({ error: "ai_credits_unavailable", reason: reservation.reason, message: reservation.message, available: reservation.available });
      }
      let settled = false;
      const settle = (success) => {
        if (settled) return;
        settled = true;
        if (success) commitWithRetry(reservation.reservationId);
        else wallet.release({ reservationId: reservation.reservationId }).catch((e) => logger.warn?.("[ai-credits] release:", e?.message || e));
      };
      // decizia = rezultatul handlerului (res.end), chiar dacă clientul a închis între timp conexiunea;
      // un handler care nu se mai termină lasă rezervarea să expire (nereconciliată, nedebitată)
      const end = res.end;
      res.end = function patchedEnd(...args) {
        settle(res.statusCode < 400);
        return end.apply(this, args);
      };
      scope.run({ vendorId: vid, feature, reservationId: reservation.reservationId, cost }, () => next());
    };
  }

  return { run, middleware };
}
