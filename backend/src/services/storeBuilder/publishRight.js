// backend/src/services/storeBuilder/publishRight.js
//
// REGULA UNICĂ a dreptului de publicare a magazinului independent. Folosită de:
//   - Store Builder (storeBuilderAccess -> publicare de către vânzător);
//   - ruta publică Storefront (resolvePublicStore, prin storeBuilderAccess);
//   - Admin – Administrare domenii (condițiile de publicare pe domeniu).
//
// Condiții:
//   1. abonament plătit activ / în grație (planRights.isPaidPlan: Basic și expirat după grație => NU);
//   2. publicarea pornită (config/storeBuilder.js: oprirea explicită e respectată mereu);
//   3. dreptul ownStorefront:
//        - din plan: meta.capabilities.ownStorefront === true (singura sursă în producție, neschimbată);
//        - DOAR în mediul local / de test autorizat: implicit pentru Pro / Business plătite, pentru testare.
//          Nu se scrie nimic în baza de date; STORE_BUILDER_PUBLISH_ENABLED=true NU îl acordă în afara
//          mediului de test (nu ocolește verificarea mediului, a bazei de date sau a abonamentului).

import { storeBuilderConfig } from "../../config/storeBuilder.js";

/**
 * @param {{ isPaidPlan: boolean, inGrace?: boolean, canPublishOwnStore?: boolean }} rights  planRights(effective)
 * @returns {{ canPublish: boolean, reason: null | "plan_required" | "not_launched", source: null | "plan" | "local_test", inGrace: boolean }}
 */
export function ownStorePublishRight(rights, env = process.env) {
  const cfg = storeBuilderConfig(env);
  const isPaidPlan = Boolean(rights?.isPaidPlan);
  const inGrace = Boolean(rights?.inGrace);
  if (!isPaidPlan) return { canPublish: false, reason: "plan_required", source: null, inGrace };
  if (!cfg.publishEnabled) return { canPublish: false, reason: "not_launched", source: null, inGrace };
  if (rights.canPublishOwnStore === true) return { canPublish: true, reason: null, source: "plan", inGrace };
  if (cfg.localTest) return { canPublish: true, reason: null, source: "local_test", inGrace };
  return { canPublish: false, reason: "not_launched", source: null, inGrace };
}

/**
 * REGULA UNICĂ white-label: poate magazinul ascunde mențiunea „Tehnologie oferită de Artfest”?
 *   - din plan: capabilities.whiteLabel (planRights.canRemovePlatformCredit) - singura sursă în producție;
 *   - DOAR în mediul local / de test autorizat: Business plătit, pentru testare (nu se scrie nimic în DB,
 *     beneficiul nu se activează pentru planuri).
 * Pro: mențiunea rămâne mereu (discretă, fără link, fără redirecționare).
 * @returns {{ canHide: boolean, source: null | "plan" | "local_test" }}
 */
// Decizie 2026-12-24: plan plătit valid (Pro / Business, inclusiv în grație) => FĂRĂ mențiune publicitară;
// fără plan plătit (viitoarele site-uri de prezentare Basic) => mențiunea discretă „Creat cu Artfest”.
// Informațiile juridice despre rolul Artfest (plăți, infrastructură) sunt separate, în documentele magazinului.
export function whiteLabelRight(rights) {
  if (!rights?.isPaidPlan) return { canHide: false, source: null };
  return { canHide: true, source: "plan" };
}

/** Mențiunea se afișează doar fără plan plătit (al doilea argument, configurația, nu mai contează). */
export function showPlatformCredit(canHide) {
  return canHide !== true;
}
