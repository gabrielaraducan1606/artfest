// backend/src/config/domainsInfra.js
//
// Infrastructura magazinelor independente pe domenii proprii (Administrare domenii, Admin).
//
// IMPLICIT: SIMULARE. Nicio operațiune reală asupra Vercel / DNS până când TOATE sunt adevărate:
//   - DOMAINS_LIVE_ENABLED=true          comutatorul de siguranță (singura setare nouă, pe server);
//   - VERCEL_API_TOKEN                   token Vercel (secret, doar backend; nu apare în răspunsuri/loguri);
//   - VERCEL_STORES_PROJECT_ID           proiectul Vercel COMUN al magazinelor independente (nu cel artfest.ro);
//   - VERCEL_TEAM_ID                     opțional, echipa Vercel;
//   - procesul NU rulează local / în teste (NODE_ENV=production pe server).
// Restul setărilor funcționale (nameservere, timpi, scenarii) sunt constante aici, nu variabile .env.

import { localTestProblems } from "./localTestEnvironment.js";

export const VERCEL_NAMESERVERS = Object.freeze(["ns1.vercel-dns.com", "ns2.vercel-dns.com"]);
export const VERCEL_API_BASE = "https://api.vercel.com";

// Domeniile infrastructurii Artfest și ale furnizorilor de infrastructură: nu pot fi asociate unui magazin.
export const RESERVED_SECOND_LEVEL_LABELS = Object.freeze(["artfest"]);
export const RESERVED_SUFFIXES = Object.freeze([
  "artfest.ro",
  "vercel.app",
  "vercel.com",
  "vercel-dns.com",
  "onrender.com",
  "render.com",
  "neon.tech",
  "r2.dev",
  "r2.cloudflarestorage.com",
  "cloudflare.com",
  "workers.dev",
  "pages.dev",
  "rotld.ro",
]);

/**
 * Simularea domeniilor e permisă DOAR într-un mediu local / de test verificat (config/localTestEnvironment.js) — același principiu ca la
 * Stripe TEST (config/localStripeTest.js), nu doar NODE_ENV:
 *   - procesul nu rulează pe un server publicat (Render / Vercel) și NODE_ENV este „development” sau „test”;
 *   - TOATE conexiunile la baza de date indică localhost sau endpointul Neon DEV cunoscut;
 *   - niciuna nu indică baza de PRODUCȚIE.
 * O bază necunoscută sau de producție => fără simulare: domeniile noi se înregistrează „vercel” și rămân
 * blocate până la configurarea integrării; domeniile simulate existente nu se conectează și nu se publică.
 */
export function simulationProblems(env = process.env) {
  return localTestProblems(env);
}

export function simulationAllowed(env = process.env) {
  return simulationProblems(env).length === 0;
}

export function domainsInfraConfig(env = process.env) {
  const token = String(env.VERCEL_API_TOKEN || "").trim();
  const projectId = String(env.VERCEL_STORES_PROJECT_ID || "").trim();
  const teamId = String(env.VERCEL_TEAM_ID || "").trim() || null;
  const nodeEnv = String(env.NODE_ENV || "").trim().toLowerCase();

  const problems = [];
  if (env.DOMAINS_LIVE_ENABLED !== "true") problems.push("DOMAINS_LIVE_ENABLED nu este true (simulare)");
  if (!token) problems.push("VERCEL_API_TOKEN lipsește");
  if (!projectId) problems.push("VERCEL_STORES_PROJECT_ID lipsește");
  if (nodeEnv !== "production") problems.push("operațiunile reale rulează doar pe serverul de producție");

  const live = problems.length === 0;
  const simProblems = simulationProblems(env);
  const simulation = !live && simProblems.length === 0;
  return {
    mode: live ? "vercel" : "simulated",
    live,
    simulationAllowed: simProblems.length === 0,
    simulationProblems: simProblems,
    // furnizorul înregistrat la achiziție: în producție mereu „vercel” (blocat până la configurare), niciodată simulat
    purchaseProvider: simulation ? "simulated" : "vercel",
    problems,
    // fără token: doar dacă există, nu valoarea
    vercel: { projectId: projectId || null, teamId, hasToken: Boolean(token) },
    nameservers: VERCEL_NAMESERVERS,
  };
}

/** Pentru Admin: starea configurației, fără secrete. */
export function publicInfraView(env = process.env) {
  const cfg = domainsInfraConfig(env);
  return {
    mode: cfg.mode,
    live: cfg.live,
    simulationAllowed: cfg.simulationAllowed,
    simulationProblems: cfg.simulationProblems,
    problems: cfg.problems,
    projectConfigured: Boolean(cfg.vercel.projectId),
    tokenConfigured: cfg.vercel.hasToken,
    nameservers: cfg.nameservers,
  };
}
