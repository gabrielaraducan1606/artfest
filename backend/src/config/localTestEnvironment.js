// backend/src/config/localTestEnvironment.js
//
// „Mediu local / de test autorizat”, FĂRĂ variabile noi: același principiu ca la Stripe TEST
// (config/localStripeTest.js). Toate condițiile trebuie îndeplinite:
//   - procesul NU rulează pe un server publicat (Render / Vercel) și NODE_ENV este „development” sau „test”;
//   - TOATE conexiunile la baza de date (DATABASE_URL, DIRECT_URL) indică localhost sau endpointul Neon DEV;
//   - niciuna nu indică baza de PRODUCȚIE. O bază necunoscută => NU e mediu de test.
// Folosit de: simularea domeniilor (config/domainsInfra.js) și publicarea de test a magazinelor
// independente (config/storeBuilder.js + services/storeBuilder/publishRight.js).

import { isDeployedServer, usesDevDatabase, usesProductionDatabase } from "./localStripeTest.js";

/** Motivele (în română) pentru care mediul NU este unul local / de test autorizat. [] = autorizat. */
export function localTestProblems(env = process.env) {
  const problems = [];
  const nodeEnv = String(env.NODE_ENV ?? "").trim().toLowerCase();
  if (isDeployedServer(env)) problems.push("rulează pe un server publicat sau în producție");
  else if (!["development", "test"].includes(nodeEnv)) problems.push("NODE_ENV nu este development / test");
  if (usesProductionDatabase(env)) problems.push("baza de date este cea de PRODUCȚIE");
  else if (!usesDevDatabase(env)) problems.push("baza de date nu este recunoscută ca DEV (localhost sau endpointul Neon DEV)");
  return problems;
}

export function isLocalTestEnvironment(env = process.env) {
  return localTestProblems(env).length === 0;
}
