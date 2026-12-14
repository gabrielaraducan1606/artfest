// backend/src/routes/publicFairCatalogRoutes.js
//
// Catalogul public al târgului (artfest.ro/cadou), fără autentificare:
//   GET  /api/public/cadou                 - catalogul (cache max 60 s); {enabled:false} dacă e oprit
//   GET  /api/public/cadou/items/:id       - detaliile unui produs vizibil
//   POST /api/public/cadou/quote           - cotația coșului (prețuri + disponibilitate din DB)
//   POST /api/public/cadou/reservations    - trimiterea solicitării (Idempotency-Key obligatoriu)
// Nu există niciun endpoint public de citire a unei rezervări (fără enumerare după număr).
// Limitarea pe IP folosește primul IP din X-Forwarded-For (proxy Vercel); plafoanele reale ale
// rezervărilor sunt în baza de date (per telefon + global), independente de proxy.

import { Router } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { getRequestIp } from "./artfestFairHttp.js";
import { getPublicCatalog, parseCartInput, publicItemDetail, publicQuote, quoteCart } from "../services/fairCatalogService.js";
import { CatalogError, submitReservation } from "../services/fairReservationService.js";
import { FairError } from "../services/artfestFairService.js";
import { sendFairReservationAdminEmail } from "../lib/mailer.js";

const clientKey = (req) => ipKeyGenerator(getRequestIp(req) || "0.0.0.0");

function limiter(windowMs, limit, message) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: clientKey,
    handler: (_req, res) => res.status(429).json({ error: "rate_limited", message }),
  });
}

export function handleCatalog(fn, tag = "fairCatalog") {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (error) {
      if (error instanceof CatalogError) return res.status(error.status).json({ error: error.code, message: error.message, ...error.payload });
      if (error instanceof FairError) {
        const extra = {};
        for (const k of ["fields", "problems", "artfestCostCents", "currentStatus"]) if (error[k] !== undefined) extra[k] = error[k];
        return res.status(error.status).json({ error: error.code, message: error.message, ...extra });
      }
      if (error?.status === 400 && error?.code) return res.status(400).json({ error: error.code, message: "Date invalide." });
      console.error(`[${tag}]`, req.method, req.originalUrl, error?.code || "", error?.message || error);
      return res.status(500).json({ error: "server_error", message: "A apărut o eroare. Încearcă din nou." });
    }
  };
}

export function createPublicFairCatalogRouter({ sendEmail = sendFairReservationAdminEmail, env = process.env, limits = {} } = {}) {
  const router = Router();
  const readLimiter = limiter(60 * 1000, limits.read ?? 240, "Prea multe cereri. Încearcă din nou într-un minut.");
  const quoteLimiter = limiter(60 * 1000, limits.quote ?? 60, "Prea multe cereri. Încearcă din nou într-un minut.");
  const submitLimiter = limiter(10 * 60 * 1000, limits.submit ?? 20, "Prea multe solicitări. Încearcă din nou în câteva minute.");

  router.get(
    "/",
    readLimiter,
    handleCatalog(async (_req, res) => {
      const snap = await getPublicCatalog();
      res.set("X-Robots-Tag", "index, follow");
      if (!snap.catalog || !snap.catalog.enabled) {
        res.set("Cache-Control", "no-store");
        return res.json({ enabled: false });
      }
      res.set("Cache-Control", "public, max-age=30");
      return res.json(snap.catalog);
    })
  );

  router.get(
    "/items/:id",
    readLimiter,
    handleCatalog(async (req, res) => {
      const snap = await getPublicCatalog();
      if (!snap.catalog?.enabled) return res.status(404).json({ error: "not_found", message: "Produsul nu este disponibil." });
      const item = publicItemDetail(snap, String(req.params.id || ""));
      if (!item) return res.status(404).json({ error: "not_found", message: "Produsul nu mai este disponibil." });
      res.set("Cache-Control", "public, max-age=30");
      return res.json({ item });
    })
  );

  router.post(
    "/quote",
    quoteLimiter,
    handleCatalog(async (req, res) => {
      res.set("Cache-Control", "no-store");
      const snap = await getPublicCatalog();
      if (!snap.catalog?.enabled) return res.status(409).json({ error: "catalog_disabled", message: "Catalogul nu este disponibil." });
      let cart;
      try {
        cart = parseCartInput(req.body || {});
      } catch (e) {
        throw new CatalogError(400, e.code || "invalid_cart", "Coșul conține date invalide.");
      }
      const quote = await quoteCart({ cart });
      return res.json(publicQuote(quote));
    })
  );

  router.post(
    "/reservations",
    submitLimiter,
    handleCatalog(async (req, res) => {
      res.set("Cache-Control", "no-store");
      const result = await submitReservation({ body: req.body || {}, idempotencyKey: req.get("Idempotency-Key"), env, sendEmail });
      return res.status(result.replayed ? 200 : 201).json(result);
    })
  );

  return router;
}

export default createPublicFairCatalogRouter();
