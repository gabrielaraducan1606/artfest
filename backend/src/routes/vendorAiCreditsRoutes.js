// backend/src/routes/vendorAiCreditsRoutes.js
//
// „Creditele tale AI” pentru furnizor (docs/credite-ai-analiza.md §15.3):
//  GET  /api/vendor/ai-credits          -> sold (minimum 0) pe găleți, următoarea alocare, istoricul consumului
//  GET  /api/vendor/ai-credits/summary  -> doar soldul (afișarea compactă din asistent)
//  GET  /api/vendor/ai-credits/packs    -> pachetele ACTIVE + câte credite devin disponibile după cumpărare
//  POST /api/vendor/ai-credits/purchase -> plată unică Stripe Checkout (AI_CREDIT_PURCHASE_ENABLED, oprit implicit)
//  GET  /api/vendor/ai-credits/purchases/:id -> starea unei achiziții (revenirea în asistent după plată)
//  GET  /api/vendor/ai-credits/plan-allowances -> creditele lunare efective pe plan (configurarea din Admin,
//       implicit 20 / 100 / 300), pentru planurile tarifare din onboarding, „Servicii și abonamente” și
//       pagina de abonament. Doar utilizator autentificat (orice rol), independent de AI_CREDIT_WALLET_UI.
//
// Deficitul nu apare niciodată aici (e intern). Asistentul pentru întrebări e gratuit.
// Vizibil doar cu AI_CREDIT_WALLET_UI (implicit: local da, producție nu) - altfel { enabled: false }.

import { Router } from "express";
import { prisma } from "../db.js";
import { authRequired, requireRole } from "../api/auth.js";
import { isAiCreditDebitActive, isAiCreditWalletVisible } from "../services/ai/aiCreditFlags.js";
import { AiCreditPurchaseError, aiCreditPurchaseAvailability, createAiCreditPurchases, isAiCreditPurchaseEnabled } from "../services/ai/aiCreditPurchases.js";
import { creditCostFor, getAiFeature, isMeteredFeature, AI_FEATURES } from "../config/aiFeatures.js";
import { createAiCreditWallet } from "../services/ai/aiCreditWallet.js";
import { createAiCreditPacks } from "../services/ai/aiCreditPacks.js";
import { purchaseQuoteText, quotePurchase } from "../services/ai/aiCreditWalletRules.js";
import { aiSettings, isMissingTableError } from "../services/ai/aiSettings.js";
import { DEFAULT_PLAN_MONTHLY_CREDITS } from "../config/aiFeatures.js";

/** Creditele lunare pe plan pentru afișare: doar planurile cunoscute, numere întregi >= 0, altfel implicitul. */
export function planAllowancesView(planMonthlyCredits = {}) {
  const out = {};
  for (const [plan, fallback] of Object.entries(DEFAULT_PLAN_MONTHLY_CREDITS)) {
    const n = Number(planMonthlyCredits?.[plan]);
    out[plan] = Number.isInteger(n) && n >= 0 ? n : fallback;
  }
  return out;
}

/** Tariful în credite al fiecărei acțiuni taxabile (cu prețurile din Admin), afișat înaintea execuției. */
export function featurePrices(settings = aiSettings) {
  const overrides = settings.get?.()?.featureCredits || null;
  return Object.keys(AI_FEATURES)
    .filter(isMeteredFeature)
    .map((feature) => ({ feature, label: getAiFeature(feature).label, credits: creditCostFor(feature, {}, overrides), perPhotos: feature === "product_batch_group" ? 4 : null }));
}

export function createVendorAiCreditsRouter({
  db = prisma,
  env = process.env,
  settings = aiSettings,
  wallet = createAiCreditWallet({ db, limits: () => settings.get().wallet }),
  packs = createAiCreditPacks({ db }),
  auth = [authRequired, requireRole("VENDOR")],
  planAuth = [authRequired],
  findVendorId = async (req) => {
    const userId = req.user?.sub;
    if (!userId) return null;
    const v = await db.vendor.findUnique({ where: { userId }, select: { id: true } });
    return v?.id || null;
  },
  logger = console,
  stripeClient = null,
  purchases = null,
} = {}) {
  const router = Router();
  // Stripe se încarcă doar la prima cumpărare (lib/stripe.js cere cheia)
  let purchasesInstance = purchases;
  const purchaseService = async () => {
    if (!purchasesInstance) {
      const stripe = stripeClient || (await import("../lib/stripe.js")).stripe;
      purchasesInstance = createAiCreditPurchases({ db, stripe, wallet, packs, env, logger });
    }
    return purchasesInstance;
  };

  // înainte de router.use(auth): o vede și cine e încă în onboarding (rolul nu e verificat aici)
  router.get("/plan-allowances", ...planAuth, async (_req, res) => {
    try {
      // prima cerere după pornire așteaptă citirea configurării din Admin (altfel ar întoarce implicitul)
      if (settings.status?.().available == null) await settings.refresh?.();
    } catch {
      // baza indisponibilă: valorile implicite
    }
    const status = settings.status?.() || {};
    res.set("Cache-Control", "private, max-age=30");
    res.json({
      planMonthlyCredits: planAllowancesView(settings.get().planMonthlyCredits),
      source: status.available && status.overrides?.planMonthlyCredits ? "admin" : "default",
      // planurile tarifare marchează „Credite AI suplimentare” disponibile doar când cumpărarea e efectiv pornită
      purchaseAvailable: isAiCreditPurchaseEnabled(env),
    });
  });

  router.use(...auth);

  const flags = () => {
    const purchase = aiCreditPurchaseAvailability(env);
    return {
      enabled: isAiCreditWalletVisible(env),
      debitActive: isAiCreditDebitActive(env),
      purchaseAvailable: purchase.available,
      // de ce nu se poate cumpăra (coduri stabile; textul îl alege interfața)
      purchaseBlockers: purchase.reasons,
      freeAssistant: true,
    };
  };

  async function withVendor(req, res, fn) {
    const f = flags();
    if (!f.enabled) return res.json({ enabled: false });
    try {
      const vendorId = await findVendorId(req);
      if (!vendorId) return res.status(404).json({ error: "vendor_not_found" });
      return await fn(vendorId, f);
    } catch (error) {
      if (!isMissingTableError(error)) logger.warn?.("[ai-credits] vendor:", String(error?.message || error).slice(0, 200));
      // tarifele nu depind de portofel: rămân vizibile și când soldul nu poate fi citit
      return res.json({ ...f, available: false, reason: isMissingTableError(error) ? "wallet_not_ready" : "wallet_unavailable", prices: featurePrices(settings) });
    }
  }

  router.get("/", (req, res) =>
    withVendor(req, res, async (vendorId, f) => {
      const wallet_ = await wallet.vendorView(vendorId);
      const history = await wallet.vendorHistory(vendorId, { limit: Math.min(100, Number(req.query?.limit) || 30) });
      res.json({ ...f, available: true, wallet: wallet_, history, prices: featurePrices(settings) });
    })
  );

  router.get("/summary", (req, res) =>
    withVendor(req, res, async (vendorId, f) => {
      const w = await wallet.vendorView(vendorId);
      res.json({ ...f, available: true, credits: w.available, prices: featurePrices(settings) });
    })
  );

  router.get("/packs", (req, res) =>
    withVendor(req, res, async (vendorId, f) => {
      const list = await packs.list({ activeOnly: true });
      const current = await wallet.quote({ vendorId, packCredits: 0 });
      // deficitul intern intră doar în calcul: furnizorul vede câte credite devin disponibile și, transparent,
      // câte acoperă creditele folosite peste sold
      const items = list.map((p) => {
        const q = quotePurchase({ monthly: current.availableNow, deficit: current.deficit }, p.credits);
        return { pack: p, quote: { packCredits: q.packCredits, compensated: q.compensated, willBecomeAvailable: q.willBecomeAvailable, availableAfter: q.availableAfter }, text: purchaseQuoteText(q) };
      });
      // fără pachete active nu se poate cumpăra, chiar cu restul configurării complete
      const blockers = items.length ? f.purchaseBlockers : [...f.purchaseBlockers, "no_active_packs"];
      res.json({ ...f, purchaseAvailable: f.purchaseAvailable && items.length > 0, purchaseBlockers: blockers, available: true, availableNow: current.availableNow, packs: items });
    })
  );

  router.post("/purchase", async (req, res) => {
    const f = flags();
    if (!f.enabled || !f.purchaseAvailable) {
      return res.status(503).json({ error: "purchase_unavailable", message: "Cumpărarea creditelor AI nu este disponibilă încă." });
    }
    try {
      const vendorId = await findVendorId(req);
      if (!vendorId) return res.status(404).json({ error: "vendor_not_found" });
      const service = await purchaseService();
      const out = await service.startPurchase({
        vendorId,
        userId: req.user?.sub || null,
        packId: req.body?.packId,
        idempotencyKey: String(req.get?.("Idempotency-Key") || "").slice(0, 80) || null,
        returnPath: req.body?.returnPath,
      });
      res.json({ ok: true, ...out });
    } catch (error) {
      if (error instanceof AiCreditPurchaseError) return res.status(error.status).json({ error: error.code, message: error.message });
      logger.warn?.("[ai-credits] purchase:", String(error?.message || error).slice(0, 200));
      res.status(500).json({ error: "purchase_failed", message: "Plata nu a putut fi pornită. Încearcă din nou." });
    }
  });

  router.get("/purchases/:id", (req, res) =>
    withVendor(req, res, async (vendorId, f) => {
      const service = await purchaseService();
      const purchase = await service.vendorPurchase(vendorId, req.params.id);
      if (!purchase) return res.status(404).json({ error: "purchase_not_found" });
      const w = await wallet.vendorView(vendorId);
      res.json({ ...f, available: true, purchase, credits: w.available });
    })
  );

  return router;
}

export default createVendorAiCreditsRouter();
