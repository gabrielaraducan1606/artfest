// backend/src/services/ai/aiUsageContext.js
//
// Contextul unui apel AI: funcționalitatea (din config/aiFeatures.js) și cererea HTTP care l-a declanșat.
// Se stabilește DOAR pe server:
//  - pe rută: app.use("/api/...", aiFeatureMiddleware("product_analyze"));
//  - în servicii: await withAiFeature("product_moderation", () => openai.responses.create(...)).
// Contextul interior îl înlocuiește pe cel exterior (ex. moderarea pornită dintr-o salvare de produs
// devine PLATFORM_INTERNAL), dar păstrează cererea HTTP pentru identificarea actorului.

import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import { getAiFeature } from "../../config/aiFeatures.js";

const storage = new AsyncLocalStorage();

export function currentAiContext() {
  return storage.getStore() || null;
}

function assertFeature(feature) {
  if (!getAiFeature(feature)) throw new Error(`ai_feature_unknown:${feature}`);
}

/** Rulează fn cu funcționalitatea AI dată (moștenește cererea HTTP din contextul exterior). */
export function withAiFeature(feature, fn) {
  assertFeature(feature);
  const parent = storage.getStore();
  return storage.run({ ...(parent || {}), feature }, fn);
}

/** Middleware Express: tot ce rulează în cererea curentă are funcționalitatea dată. */
const ORIGINAL_EMIT = Symbol("artfest.ai.originalEmit");

export function aiFeatureMiddleware(feature) {
  assertFeature(feature);
  return (req, _res, next) =>
    storage.run({ feature, req }, () => {
      // Evenimentele fluxului cererii (upload multipart - multer/busboy) rulează altfel în contextul
      // în care a fost creată cererea, deci handlerul de după upload ar pierde funcționalitatea.
      // Legăm emit-ul cererii de contextul curent (cel mai specific middleware câștigă).
      if (typeof req?.emit === "function") {
        req[ORIGINAL_EMIT] ||= req.emit;
        req.emit = AsyncResource.bind(req[ORIGINAL_EMIT], "ArtfestAiFeature", req);
      }
      return next();
    });
}

/**
 * Actorul apelului, citit la momentul apelului (după autentificarea din router).
 * Doar date minime, fără date personale în jurnale: rol și id-ul intern al utilizatorului.
 */
export function aiActorFromContext(ctx = currentAiContext()) {
  const user = ctx?.req?.user || null;
  const role = String(user?.role || (user ? "USER" : "GUEST")).toUpperCase();
  const userId = user?.sub || user?.id || null;
  return { role, userId: userId ? String(userId) : null };
}

/**
 * client.responses.create(body, options) cu funcționalitatea dată.
 * Rezultatul (APIPromise), erorile și opțiunile rămân exact cele ale SDK-ului.
 */
export function aiResponsesCreate(client, feature, body, options) {
  return withAiFeature(feature, () =>
    options === undefined ? client.responses.create(body) : client.responses.create(body, options)
  );
}
