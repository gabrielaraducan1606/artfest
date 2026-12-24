// backend/src/routes/adminAiUsageRoutes.js
//
// Admin „Consum AI” (doar ADMIN; docs/credite-ai-analiza.md §11):
//  GET /api/admin/ai-usage            -> starea protecțiilor și a monitorizării, registrul funcționalităților;
//  GET /api/admin/ai-usage/report     -> raportul pe perioadă (?from=&to= | ?days=, &category=&feature=&role=):
//                                        din tabelul AiUsageStat, sau din memorie dacă tabelul lipsește;
//  GET /api/admin/ai-usage/settings   -> configurarea AI efectivă, valorile de bază, istoricul;
//  PUT /api/admin/ai-usage/settings   -> { patch, baseRevision, note } salvează o revizie nouă.
//  GET /api/admin/ai-usage/credits    -> deficitul de credite pe furnizor + istoricul deficitelor / compensărilor
//                                        / bonusurilor (portofelul, aiCreditWallet.js; debitarea oprită implicit).
//  GET /credits/vendors?q=            -> căutare furnizor (nume / email) cu portofelul lui;
//  GET /credits/vendors/:vendorId     -> portofelul complet (inclusiv deficitul) + tot istoricul;
//  POST /credits/bonus                -> { vendorId, credits, reason, requestId } credite bonus, motiv obligatoriu;
//  GET|POST /credits/packs, PUT /credits/packs/:id -> pachetele de credite (create inactive).
// Fără texte de cereri sau răspunsuri: doar contoare. Costurile sunt ESTIMATE, nu facturi OpenAI.

import { Router } from "express";
import { prisma } from "../db.js";
import { authRequired, requireRole } from "../api/auth.js";
import {
  AI_CATEGORIES,
  AI_FEATURES,
  creditPriceTable,
  isAdminToggleableFeature,
  isMeteredFeature,
  resolveAiCreditsMode,
} from "../config/aiFeatures.js";
import { AI_MODEL_PRICES, aiUsageMonitor } from "../services/ai/aiUsageMonitor.js";
import { aiSettings as defaultSettings, defaultAiSettings, isMissingTableError } from "../services/ai/aiSettings.js";
import { isCreditConfirmationEnabled } from "../services/ai/aiCreditConfirmation.js";
import { createAiCreditWallet } from "../services/ai/aiCreditWallet.js";
import { createAiCreditPacks } from "../services/ai/aiCreditPacks.js";
import { isAiCreditDebitActive, isAiCreditWalletVisible } from "../services/ai/aiCreditFlags.js";
import { aiCreditPurchaseAvailability, createAiCreditPurchases, isAiCreditPurchaseEnabled, purchaseStripeFee, refundQuote } from "../services/ai/aiCreditPurchases.js";
import { aiCreditInvoicingSettings, retryAiCreditInvoiceRequest } from "../services/ai/aiCreditInvoices.js";
import {
  buildAiUsageReport,
  createAiCostAlerts,
  kpiRanges,
  resolveReportRange,
  subjectsFromMemory,
} from "../services/ai/aiUsageReport.js";

const CATEGORY_VALUES = Object.values(AI_CATEGORIES);
const ROLE_VALUES = ["VENDOR", "USER", "ADMIN", "INFLUENCER", "GUEST"];

/* alertele de cost ale procesului (server.js le pornește) */
export const aiCostAlerts = createAiCostAlerts({ monitor: aiUsageMonitor, settings: defaultSettings });

export function cleanReportFilters(query = {}) {
  const category = CATEGORY_VALUES.includes(query.category) ? query.category : null;
  const feature = Object.prototype.hasOwnProperty.call(AI_FEATURES, query.feature) ? query.feature : null;
  const roleRaw = String(query.role || "").toUpperCase();
  const role = ROLE_VALUES.includes(roleRaw) ? roleRaw : null;
  return { category, feature, role };
}

/** Numele afișate (vânzător: numele magazinului; cumpărător: numele sau emailul). Nu aruncă. */
async function resolveNames(db, vendors, buyers) {
  try {
    const vIds = vendors.map((v) => v.subjectId).filter(Boolean);
    const uIds = [...new Set([...vIds, ...buyers.map((b) => b.subjectId)].filter(Boolean))];
    if (!uIds.length) return;
    const [vendorRows, userRows] = await Promise.all([
      vIds.length ? db.vendor.findMany({ where: { userId: { in: vIds } }, select: { userId: true, displayName: true } }) : [],
      db.user.findMany({ where: { id: { in: uIds } }, select: { id: true, email: true, firstName: true, lastName: true, name: true } }),
    ]);
    const vendorName = new Map(vendorRows.map((v) => [v.userId, v.displayName]));
    const userName = new Map(
      userRows.map((u) => [u.id, [u.firstName, u.lastName].filter(Boolean).join(" ") || u.name || u.email || null])
    );
    for (const v of vendors) v.name = vendorName.get(v.subjectId) || userName.get(v.subjectId) || null;
    for (const b of buyers) b.name = userName.get(b.subjectId) || null;
  } catch {
    /* numele sunt opționale */
  }
}

export function createAdminAiUsageRouter({
  db = prisma,
  monitor = aiUsageMonitor,
  settings = defaultSettings,
  costAlerts = aiCostAlerts,
  env = process.env,
  auth = [authRequired, requireRole("ADMIN")],
  wallet = createAiCreditWallet({ db, limits: () => settings.get().wallet }),
  packs = createAiCreditPacks({ db }),
  stripeClient = null,
} = {}) {
  const router = Router();
  // Stripe se încarcă doar la nevoie (citirea comisionului unei plăți)
  let purchasesInstance = null;
  const purchaseService = async () =>
    (purchasesInstance ||= createAiCreditPurchases({ db, stripe: stripeClient || (await import("../lib/stripe.js")).stripe, wallet, packs, env }));
  router.use(...auth);

  const creditFlags = () => ({
    debitActive: isAiCreditDebitActive(env),
    walletVisible: isAiCreditWalletVisible(env),
    purchaseAvailable: isAiCreditPurchaseEnabled(env),
    // motivele exacte pentru care cumpărarea e oprită (Admin: verificarea configurării)
    purchaseBlockers: aiCreditPurchaseAvailability(env).reasons,
    invoicingMode: aiCreditInvoicingSettings(env).mode,
  });

  async function vendorNames(ids) {
    if (!ids.length) return new Map();
    try {
      const rows = await db.vendor.findMany({ where: { id: { in: ids } }, select: { id: true, displayName: true } });
      return new Map(rows.map((r) => [r.id, r.displayName]));
    } catch {
      return new Map(); // numele sunt opționale
    }
  }

  function walletError(res, error, where) {
    const missing = isMissingTableError(error);
    if (!missing) console.warn(`[admin-ai-usage] ${where}:`, error?.message || error);
    return res.status(missing ? 503 : 500).json({
      ok: false,
      error: missing ? "table_missing" : "failed",
      message: missing
        ? "Portofelul de credite va fi disponibil după aplicarea migrațiilor portofelului."
        : "Operația nu a putut fi efectuată.",
    });
  }

  router.get("/credits", async (req, res) => {
    const kinds = String(req.query.kinds || "deficit,compensation,purchase,bonus").split(",").map((k) => k.trim()).filter(Boolean);
    try {
      const [deficits, history] = await Promise.all([
        wallet.adminDeficits({ limit: 200 }),
        wallet.adminHistory({ kinds, vendorId: req.query.vendorId ? String(req.query.vendorId).slice(0, 64) : null, limit: 200 }),
      ]);
      const names = await vendorNames([...new Set([...deficits.vendors.map((v) => v.vendorId), ...history.map((h) => h.vendorId)])]);
      for (const v of deficits.vendors) v.name = names.get(v.vendorId) || null;
      for (const h of history) h.name = names.get(h.vendorId) || null;
      res.json({ available: true, ...creditFlags(), limits: settings.get().wallet, deficits, history });
    } catch (error) {
      const missing = isMissingTableError(error);
      if (!missing) console.warn("[admin-ai-usage] credits:", error?.message || error);
      res.json({
        available: false,
        reason: missing ? "table_missing" : "db_unavailable",
        ...creditFlags(),
        limits: settings.get().wallet,
        deficits: { totals: { vendors: 0, credits: 0 }, vendors: [] },
        history: [],
      });
    }
  });

  router.get("/credits/vendors", async (req, res) => {
    const q = String(req.query.q || "").trim().slice(0, 80);
    if (q.length < 2) return res.json({ vendors: [] });
    try {
      const rows = await db.vendor.findMany({
        where: {
          OR: [
            { displayName: { contains: q, mode: "insensitive" } },
            { user: { is: { email: { contains: q, mode: "insensitive" } } } },
            { id: q },
          ],
        },
        select: { id: true, displayName: true, user: { select: { email: true } } },
        take: 10,
        orderBy: { displayName: "asc" },
      });
      const vendors = [];
      for (const r of rows) {
        const w = await wallet.adminWallet(r.id);
        vendors.push({ vendorId: r.id, name: r.displayName, email: r.user?.email || null, wallet: w });
      }
      res.json({ vendors });
    } catch (error) {
      walletError(res, error, "credits/vendors");
    }
  });

  router.get("/credits/vendors/:vendorId", async (req, res) => {
    const vendorId = String(req.params.vendorId).slice(0, 64);
    try {
      const [w, history, names] = await Promise.all([
        wallet.adminWallet(vendorId),
        wallet.adminHistory({ kinds: wallet.HISTORY_KINDS, vendorId, limit: 200 }),
        vendorNames([vendorId]),
      ]);
      res.json({ vendorId, name: names.get(vendorId) || null, wallet: w, history });
    } catch (error) {
      walletError(res, error, "credits/vendor");
    }
  });

  router.post("/credits/bonus", async (req, res) => {
    const userId = req.user?.sub || req.user?.id || null;
    const vendorId = String(req.body?.vendorId || "").slice(0, 64);
    const credits = Number(req.body?.credits);
    const reason = String(req.body?.reason || "").trim();
    const requestId = String(req.body?.requestId || "").trim().slice(0, 80);
    const errors = [];
    if (!vendorId) errors.push("vendorId");
    if (!Number.isInteger(credits) || credits < 1 || credits > 10000) errors.push("credits");
    if (reason.length < 5 || reason.length > 300) errors.push("reason");
    if (requestId.length < 8) errors.push("requestId");
    if (errors.length) {
      return res.status(400).json({ ok: false, error: "invalid", errors, message: "Completează furnizorul, creditele (1-10.000) și motivul (minimum 5 caractere)." });
    }
    try {
      const exists = await db.vendor.findUnique({ where: { id: vendorId }, select: { id: true } });
      if (!exists) return res.status(404).json({ ok: false, error: "vendor_not_found", message: "Furnizorul nu există." });
      const r = await wallet.grantBonus({ vendorId, credits, reason, requestId, userId });
      res.json(r);
    } catch (error) {
      walletError(res, error, "credits/bonus");
    }
  });

  router.get("/credits/packs", async (_req, res) => {
    try {
      res.json({ available: true, purchaseAvailable: isAiCreditPurchaseEnabled(env), packs: await packs.list() });
    } catch (error) {
      const missing = isMissingTableError(error);
      if (!missing) console.warn("[admin-ai-usage] packs:", error?.message || error);
      res.json({ available: false, reason: missing ? "table_missing" : "db_unavailable", purchaseAvailable: isAiCreditPurchaseEnabled(env), packs: [] });
    }
  });

  /*
   * Ansamblul pe furnizori (doar citire, din registrele existente - fără registre noi): sold, lunare / bonus /
   * cumpărate, consumul lunii și total, bonusuri acordate, pachete cumpărate, valoarea plătită, rambursări.
   * Consumul = intrările „debit” din AiCreditLedger; achizițiile = AiCreditPurchase (PAID / rambursate).
   */
  router.get("/credits/overview", async (req, res) => {
    const q = String(req.query.q || "").trim().slice(0, 80);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    // începutul lunii curente în ora României (perioada creditelor lunare)
    const ym = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bucharest", year: "numeric", month: "2-digit" }).format(new Date());
    const monthStart = new Date(`${ym}-01T00:00:00+02:00`);
    try {
      let vendorFilter = null;
      if (q.length >= 2) {
        const found = await db.vendor.findMany({ where: { OR: [{ displayName: { contains: q, mode: "insensitive" } }, { user: { is: { email: { contains: q, mode: "insensitive" } } } }, { id: q }] }, select: { id: true }, take: 50 });
        vendorFilter = found.map((v) => v.id);
        if (!vendorFilter.length) return res.json({ available: true, ...creditFlags(), monthStart, items: [] });
      }
      const wallets = await db.$queryRawUnsafe(
        `SELECT * FROM "AiCreditWallet" ${vendorFilter ? `WHERE "vendorId" = ANY($2::text[])` : ""} ORDER BY "updatedAt" DESC LIMIT $1`,
        ...(vendorFilter ? [limit, vendorFilter] : [limit])
      );
      const ids = wallets.map((w) => w.vendorId);
      if (!ids.length) return res.json({ available: true, ...creditFlags(), monthStart, items: [] });
      const ledger = await db.$queryRawUnsafe(
        `SELECT "vendorId",
            COALESCE(SUM("credits") FILTER (WHERE "kind" = 'debit' AND "createdAt" >= $2), 0)::int AS "usedMonth",
            COALESCE(SUM("credits") FILTER (WHERE "kind" = 'debit'), 0)::int AS "usedTotal",
            COALESCE(SUM("credits") FILTER (WHERE "kind" = 'bonus'), 0)::int AS "bonusGranted",
            COALESCE(SUM("credits") FILTER (WHERE "kind" = 'purchase'), 0)::int AS "creditsPurchased",
            COALESCE(SUM("credits") FILTER (WHERE "kind" = 'purchase_refund'), 0)::int AS "creditsRefunded",
            MAX("createdAt") AS "lastActivityAt"
         FROM "AiCreditLedger" WHERE "vendorId" = ANY($1::text[]) GROUP BY "vendorId"`,
        ids,
        monthStart
      );
      let purchases = [];
      try {
        purchases = await db.aiCreditPurchase.groupBy({
          by: ["vendorId"],
          where: { vendorId: { in: ids }, status: { in: ["PAID", "REFUNDED", "PARTIALLY_REFUNDED"] } },
          _count: { _all: true },
          _sum: { priceCents: true, refundedCents: true },
        });
      } catch (error) {
        if (!isMissingTableError(error)) throw error; // migrația achizițiilor neaplicată: fără valori de plată
      }
      const names = await vendorNames(ids);
      const byLedger = new Map(ledger.map((l) => [l.vendorId, l]));
      const byPurchase = new Map(purchases.map((p) => [p.vendorId, p]));
      const int = (v) => Math.max(0, Math.trunc(Number(v) || 0));
      res.json({
        available: true,
        ...creditFlags(),
        monthStart,
        items: wallets.map((w) => {
          const l = byLedger.get(w.vendorId) || {};
          const p = byPurchase.get(w.vendorId);
          const monthly = int(w.monthlyCredits);
          const bonus = int(w.bonusCredits);
          const purchased = int(w.purchasedCredits);
          return {
            vendorId: w.vendorId,
            name: names.get(w.vendorId) || null,
            planCode: w.planCode || null,
            available: monthly + bonus + purchased,
            monthly,
            monthlyAllowance: int(w.monthlyAllowance),
            bonus,
            purchased,
            deficit: int(w.deficitCredits),
            usedMonth: int(l.usedMonth),
            usedTotal: int(l.usedTotal),
            bonusGranted: int(l.bonusGranted),
            creditsPurchased: int(l.creditsPurchased),
            creditsRefunded: int(l.creditsRefunded),
            purchasesCount: p?._count?._all || 0,
            paidCents: int(p?._sum?.priceCents),
            refundedCents: int(p?._sum?.refundedCents),
            lastActivityAt: l.lastActivityAt || w.updatedAt || null,
          };
        }),
      });
    } catch (error) {
      if (isMissingTableError(error)) return res.json({ available: false, reason: "table_missing", items: [] });
      walletError(res, error, "credits/overview");
    }
  });

  /* ---------- achiziții de credite, documentele lor și operațiunile nereconciliate ---------- */

  const lim = (q, d = 50) => Math.min(200, Math.max(1, Number(q) || d));

  /** Achizițiile cu furnizorul, comisionul Stripe notat, documentele și factura asociată (achiziție - Stripe - factură). */
  async function purchaseItems(rows) {
      const ids = rows.map((r) => r.id);
      const docs = ids.length ? await db.aiCreditInvoiceRequest.findMany({ where: { purchaseId: { in: ids } }, orderBy: { createdAt: "asc" } }) : [];
      const vendorIds = [...new Set(rows.map((r) => r.vendorId))];
      const vendors = vendorIds.length ? await db.vendor.findMany({ where: { id: { in: vendorIds } }, select: { id: true, displayName: true } }) : [];
      const name = new Map(vendors.map((v) => [v.id, v.displayName]));
      // factura asociată (infrastructura existentă: Invoice type AI_CREDITS), pentru legătura achiziție - Stripe - factură
      const invoiceIds = [...new Set(docs.flatMap((d) => [d.invoiceId, d.originalInvoiceId]).filter(Boolean))];
      const invoices = invoiceIds.length
        ? await db.invoice.findMany({ where: { id: { in: invoiceIds } }, select: { id: true, series: true, number: true, status: true, totalGross: true, currency: true, issueDate: true, type: true, pdfUrl: true, providerPdfUrl: true } }).catch(() => [])
        : [];
      const invoiceView = new Map(invoices.map((i) => [i.id, { id: i.id, label: [i.series, i.number].filter(Boolean).join(" "), status: i.status, totalGross: Number(i.totalGross || 0), currency: i.currency || "RON", issueDate: i.issueDate || null, hasDocument: Boolean(i.pdfUrl || i.providerPdfUrl) }]));
      return rows.map((r) => ({
        ...r,
        vendorName: name.get(r.vendorId) || null,
        stripeFee: purchaseStripeFee(r),
        refundRequests: (Array.isArray(r.history) ? r.history : []).filter((h) => h && h.refundHold).map((h) => h.refundHold),
        refundIncidents: (Array.isArray(r.history) ? r.history : []).filter((h) => h && h.refundIncident).map((h) => h.refundIncident),
        documents: docs.filter((d) => d.purchaseId === r.id).map((d) => ({ id: d.id, kind: d.kind, status: d.status, amountCents: d.amountCents, invoiceId: d.invoiceId, invoice: d.invoiceId ? invoiceView.get(d.invoiceId) || null : null, originalInvoiceId: d.originalInvoiceId, lastError: d.lastError, attempts: d.attempts, nextAttemptAt: d.nextAttemptAt, updatedAt: d.updatedAt })),
      }));
  }

  router.get("/credits/purchases", async (req, res) => {
    try {
      const where = {};
      if (req.query.vendorId) where.vendorId = String(req.query.vendorId);
      if (req.query.status) where.status = String(req.query.status).toUpperCase();
      const rows = await db.aiCreditPurchase.findMany({ where, orderBy: { createdAt: "desc" }, take: lim(req.query.limit) });
      res.json({
        ...creditFlags(),
        available: true,
        purchaseAvailable: isAiCreditPurchaseEnabled(env),
        invoicingMode: aiCreditInvoicingSettings(env).mode,
        items: await purchaseItems(rows),
      });
    } catch (error) {
      if (isMissingTableError(error)) return res.json({ available: false, reason: "table_missing", items: [] });
      walletError(res, error, "credits/purchases");
    }
  });

  /*
   * Evidența financiară a creditelor AI pe o perioadă (filtre: perioadă, furnizor, stare plată). DOAR CITIRE, din
   * evidențele existente - fără registru paralel:
   *  - încasări: AiCreditPurchase (sume plătite, rambursate) + comisionul Stripe notat la confirmare (istoricul achiziției);
   *  - costuri AI: AiUsageStat = tokenii REALI raportați de OpenAI x tarifele de listă din aiUsageMonitor -> ESTIMARE
   *    (nu factura OpenAI); separat: acțiunile taxabile (vendor_action) și cele gratuite (restul);
   *  - consumul de credite pe surse (lunare / bonus / cumpărate) din AiCreditLedger (diferențele soldurilor la debitare);
   *  - costul creditelor incluse în abonamente = creditele lunare consumate x costul mediu estimat pe credit.
   * Diferența încasări - costuri se calculează doar cu un curs USD/RON dat explicit (usdRon); nu e profit contabil
   * (sumele pot include TVA; regimul fiscal nu e confirmat).
   */
  router.get("/credits/finance", async (req, res) => {
    const dayRe = /^\d{4}-\d{2}-\d{2}$/;
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bucharest" }).format(new Date());
    const from = dayRe.test(String(req.query.from || "")) ? String(req.query.from) : `${today.slice(0, 7)}-01`;
    const to = dayRe.test(String(req.query.to || "")) ? String(req.query.to) : today;
    const fromDate = new Date(`${from}T00:00:00+02:00`);
    const toDate = new Date(new Date(`${to}T00:00:00+02:00`).getTime() + 24 * 3600 * 1000);
    const vendorId = req.query.vendorId ? String(req.query.vendorId).slice(0, 64) : null;
    const status = req.query.status ? String(req.query.status).toUpperCase().slice(0, 24) : null;
    const usdRon = Number(req.query.usdRon);
    const rate = Number.isFinite(usdRon) && usdRon > 0 && usdRon < 100 ? usdRon : null;
    try {
      // încasări
      let purchases = [];
      let purchasesAvailable = true;
      try {
        purchases = await db.aiCreditPurchase.findMany({
          where: { createdAt: { gte: fromDate, lt: toDate }, ...(vendorId ? { vendorId } : {}), ...(status ? { status } : {}) },
          orderBy: { createdAt: "desc" },
          take: 500,
        });
      } catch (error) {
        if (!isMissingTableError(error)) throw error;
        purchasesAvailable = false;
      }
      const paidRows = purchases.filter((p) => p.paidAt && ["PAID", "REFUNDED", "PARTIALLY_REFUNDED"].includes(p.status));
      const fees = paidRows.map(purchaseStripeFee);
      const sum = (list, f) => list.reduce((a, x) => a + (Number(f(x)) || 0), 0);
      const receipts = {
        currency: "RON",
        purchasesPaid: paidRows.length,
        creditsSold: sum(paidRows, (p) => p.credits),
        creditsRefunded: sum(paidRows, (p) => p.refundedCredits),
        grossCents: sum(paidRows, (p) => p.priceCents),
        refundedCents: sum(paidRows, (p) => p.refundedCents),
        stripeFeesCents: sum(fees.filter(Boolean), (f) => f.feeCents),
        stripeFeesKnown: fees.filter(Boolean).length,
        stripeFeesMissing: fees.filter((f) => !f).length,
      };
      receipts.netCents = receipts.grossCents - receipts.refundedCents - receipts.stripeFeesCents;
      // rambursările pe tipuri (confirmate de Stripe) și incidentele deschise
      const refundsSeen = paidRows.flatMap((p) => (Array.isArray(p.history) ? p.history : []).filter((h) => h && h.stripeRefund).map((h) => h.stripeRefund));
      receipts.refundsByType = ["commercial", "mandatory", "artfest_error", "stripe_external"].map((type) => {
        const list = refundsSeen.filter((x) => (x.source === "stripe_external" ? "stripe_external" : x.mode || "commercial") === type);
        return { type, count: list.length, cents: list.reduce((a, x) => a + (Number(x.cents) || 0), 0) };
      });
      const incidents = paidRows.flatMap((p) => (Array.isArray(p.history) ? p.history : []).filter((h) => h && h.refundIncident).map((h) => ({ purchaseId: p.id, vendorId: p.vendorId, ...h.refundIncident })));
      receipts.refundIncidents = { count: incidents.length, excessCents: incidents.reduce((a, x) => a + (Number(x.excessCents) || 0), 0), items: incidents.slice(0, 50) };

      // costuri AI estimate (tokeni reali x tarif de listă); rândurile agregate au subjectId = '', cele per utilizator id-ul lui
      let subject = "";
      if (vendorId) {
        const v = await db.vendor.findUnique({ where: { id: vendorId }, select: { userId: true } }).catch(() => null);
        subject = v?.userId || "__none__";
      }
      let usage = [];
      let usageAvailable = true;
      try {
        usage = await db.$queryRawUnsafe(
          `SELECT "feature", "category", "aiModel", SUM("requests")::int AS "requests", SUM("inputTokens")::bigint AS "inputTokens",
                  SUM("outputTokens")::bigint AS "outputTokens", SUM("costMicroUsd")::bigint AS "costMicroUsd"
             FROM "AiUsageStat" WHERE "day" >= $1 AND "day" <= $2 AND "subjectId" = $3
             GROUP BY 1, 2, 3 ORDER BY 7 DESC`,
          from,
          to,
          subject
        );
      } catch (error) {
        if (!isMissingTableError(error)) throw error;
        usageAvailable = false;
      }
      const usd = (micro) => Math.round(Number(micro || 0)) / 1e6;
      const byFeature = usage.map((u) => ({ feature: u.feature, category: u.category, model: u.aiModel || null, requests: Number(u.requests), inputTokens: Number(u.inputTokens), outputTokens: Number(u.outputTokens), costUsd: usd(u.costMicroUsd) }));
      const paidCostUsd = byFeature.filter((f) => f.category === "vendor_action").reduce((a, f) => a + f.costUsd, 0);
      const freeCostUsd = byFeature.filter((f) => f.category !== "vendor_action").reduce((a, f) => a + f.costUsd, 0);

      // consumul de credite pe surse (debitările din perioadă)
      let credits = { debited: 0, fromMonthly: 0, fromBonus: 0, fromPurchased: 0 };
      try {
        const rows = await db.$queryRawUnsafe(
          `WITH l AS (
             SELECT "kind", "createdAt", "vendorId",
                    LAG("monthlyAfter") OVER w - "monthlyAfter" AS dm,
                    LAG("bonusAfter") OVER w - "bonusAfter" AS db,
                    LAG("purchasedAfter") OVER w - "purchasedAfter" AS dp,
                    "credits"
               FROM "AiCreditLedger" ${vendorId ? `WHERE "vendorId" = $3` : ""}
             WINDOW w AS (PARTITION BY "vendorId" ORDER BY "id"))
           SELECT COALESCE(SUM("credits"), 0)::int AS debited,
                  COALESCE(SUM(GREATEST(dm, 0)), 0)::int AS "fromMonthly",
                  COALESCE(SUM(GREATEST(db, 0)), 0)::int AS "fromBonus",
                  COALESCE(SUM(GREATEST(dp, 0)), 0)::int AS "fromPurchased"
             FROM l WHERE "kind" = 'debit' AND "createdAt" >= $1 AND "createdAt" < $2`,
          ...(vendorId ? [fromDate, toDate, vendorId] : [fromDate, toDate])
        );
        credits = { debited: Number(rows[0]?.debited || 0), fromMonthly: Number(rows[0]?.fromMonthly || 0), fromBonus: Number(rows[0]?.fromBonus || 0), fromPurchased: Number(rows[0]?.fromPurchased || 0) };
      } catch (error) {
        if (!isMissingTableError(error)) throw error;
      }
      // fără consum AI taxabil înregistrat, costul pe credit e NECUNOSCUT (null), nu 0
      const hasPaidUsage = byFeature.some((f) => f.category === "vendor_action" && f.requests > 0);
      const perCreditUsd = credits.debited > 0 && hasPaidUsage ? paidCostUsd / credits.debited : null;
      const share = (n) => (perCreditUsd == null ? null : Math.round(n * perCreditUsd * 1e6) / 1e6);
      const aiCosts = {
        currency: "USD",
        basis: "estimated_from_tokens",
        totalUsd: Math.round((paidCostUsd + freeCostUsd) * 1e6) / 1e6,
        paidFeaturesUsd: Math.round(paidCostUsd * 1e6) / 1e6,
        freeFeaturesUsd: Math.round(freeCostUsd * 1e6) / 1e6,
        perCreditUsd: perCreditUsd == null ? null : Math.round(perCreditUsd * 1e6) / 1e6,
        includedCreditsUsd: share(credits.fromMonthly),
        bonusCreditsUsd: share(credits.fromBonus),
        purchasedCreditsUsd: share(credits.fromPurchased),
        byFeature,
      };
      const ron = (u) => (rate == null || u == null ? null : Math.round(u * rate * 100));
      const difference = rate == null
        ? null
        : {
            usdRon: rate,
            vsPurchasedCreditsCostCents: aiCosts.purchasedCreditsUsd == null ? null : receipts.netCents - ron(aiCosts.purchasedCreditsUsd),
            vsTotalAiCostCents: receipts.netCents - ron(aiCosts.totalUsd),
          };
      res.json({
        ...creditFlags(),
        period: { from, to },
        filters: { vendorId, status },
        available: { purchases: purchasesAvailable, usage: usageAvailable },
        receipts,
        credits,
        aiCosts,
        difference,
        notes: [
          "Costurile AI sunt estimate: tokenii raportați de OpenAI x tarifele de listă configurate; nu sunt factura OpenAI.",
          "Sumele încasate pot include TVA; regimul fiscal al pachetelor nu este confirmat. Diferența nu este profit contabil.",
          "Comisioanele Stripe sunt cele reale ale tranzacțiilor, unde au fost citite; rambursările nu returnează comisionul.",
        ],
        purchases: await purchaseItems(purchases.slice(0, 200)),
      });
    } catch (error) {
      walletError(res, error, "credits/finance");
    }
  });

  // comisionul Stripe pentru o achiziție plătită fără comision notat (citire din Stripe, o singură dată)
  router.post("/credits/purchases/:id/stripe-fee", async (req, res) => {
    try {
      const service = await purchaseService();
      const fee = await service.recordStripeFee(String(req.params.id));
      res.json({ ok: Boolean(fee), fee });
    } catch (error) {
      walletError(res, error, "credits/stripe-fee");
    }
  });

  // cât se poate rambursa dintr-un pachet (doar partea neconsumată); rambursarea propriu-zisă se face în Stripe
  router.get("/credits/purchases/:id/refund-quote", async (req, res) => {
    try {
      const purchase = await db.aiCreditPurchase.findUnique({ where: { id: String(req.params.id) } });
      if (!purchase) return res.status(404).json({ error: "purchase_not_found" });
      const w = await wallet.adminWallet(purchase.vendorId);
      const service = await purchaseService();
      const lim = await service.refundLimits(purchase.id);
      // credits / cents = rambursarea comercială (partea neconsumată); exceptionalMaxCents = obligatorie / eroare Artfest
      res.json({ purchaseId: purchase.id, ...refundQuote(purchase, w?.wallet || w), commercialMaxCents: lim.commercialMaxCents, exceptionalMaxCents: lim.exceptionalMaxCents, unconsumedCredits: lim.unconsumed, busy: lim.busy });
    } catch (error) {
      walletError(res, error, "credits/refund-quote");
    }
  });

  /*
   * Rambursare din Admin (Stripe TEST local; în producție doar după activarea aprobată a cumpărării):
   * { mode: commercial | mandatory | artfest_error, amountCents?, reason, requestId }.
   * commercial: plafon în backend = contravaloarea creditelor neconsumate; creditele se blochează înainte de Stripe.
   */
  router.post("/credits/purchases/:id/refund", async (req, res) => {
    try {
      const service = await purchaseService();
      const out = await service.adminRefund({
        purchaseId: String(req.params.id),
        mode: String(req.body?.mode || "commercial"),
        amountCents: req.body?.amountCents ?? null,
        reason: req.body?.reason,
        requestId: req.body?.requestId,
        adminId: req.user?.sub || req.user?.id || null,
      });
      res.json(out);
    } catch (error) {
      if (error?.code && error?.status) return res.status(error.status).json({ ok: false, error: error.code, message: error.message, ...(error.maxCents != null ? { maxCents: error.maxCents } : {}) });
      walletError(res, error, "credits/refund");
    }
  });

  router.get("/credits/invoice-requests", async (req, res) => {
    try {
      const where = req.query.status ? { status: String(req.query.status).toUpperCase() } : {};
      const items = await db.aiCreditInvoiceRequest.findMany({ where, orderBy: { createdAt: "desc" }, take: lim(req.query.limit) });
      res.json({ available: true, mode: aiCreditInvoicingSettings(env).mode, missing: aiCreditInvoicingSettings(env).missing, items });
    } catch (error) {
      if (isMissingTableError(error)) return res.json({ available: false, reason: "table_missing", items: [] });
      walletError(res, error, "credits/invoice-requests");
    }
  });

  router.post("/credits/invoice-requests/:id/retry", async (req, res) => {
    try {
      const r = await retryAiCreditInvoiceRequest({ db, id: String(req.params.id), confirmedNotIssued: req.body?.confirmedNotIssued === true, adminId: req.user?.sub || null });
      res.status(r.ok ? 200 : r.error === "not_found" ? 404 : 409).json(r);
    } catch (error) {
      walletError(res, error, "credits/invoice-retry");
    }
  });

  // operațiuni AI întrerupte: rezervări expirate fără debitare (nicio debitare retroactivă)
  router.get("/credits/unreconciled", async (req, res) => {
    try {
      const rows = await db.$queryRawUnsafe(
        `SELECT "id", "vendorId", "feature", "credits", "status", "createdAt", "expiresAt" FROM "AiCreditReservation"
         WHERE "status" = 'expired' OR ("status" = 'active' AND "expiresAt" <= NOW())
         ORDER BY "createdAt" DESC LIMIT $1`,
        lim(req.query.limit)
      );
      res.json({ available: true, items: rows.map((r) => ({ ...r, credits: Number(r.credits) })) });
    } catch (error) {
      if (isMissingTableError(error)) return res.json({ available: false, reason: "table_missing", items: [] });
      walletError(res, error, "credits/unreconciled");
    }
  });

  router.post("/credits/packs", async (req, res) => {
    try {
      const r = await packs.create(req.body || {}, { userId: req.user?.sub || null });
      res.status(r.ok ? 201 : 400).json(r.ok ? r : { ...r, message: "Verifică denumirea (2-80 caractere), creditele (minimum 1) și prețul." });
    } catch (error) {
      walletError(res, error, "packs/create");
    }
  });

  router.put("/credits/packs/:id", async (req, res) => {
    try {
      const r = await packs.update(req.params.id, req.body || {}, { userId: req.user?.sub || null });
      const status = r.ok ? 200 : r.errors?.includes("not_found") ? 404 : 400;
      res.status(status).json(r.ok ? r : { ...r, message: status === 404 ? "Pachetul nu există." : "Valori invalide." });
    } catch (error) {
      walletError(res, error, "packs/update");
    }
  });

  router.get("/", async (_req, res) => {
    const effective = settings.get();
    await costAlerts?.check?.().catch(() => {});
    res.json({
      estimatedOnly: true,
      ...monitor.snapshot(),
      creditsMode: resolveAiCreditsMode(env),
      creditsDebiting: false, // debitarea creditelor NU e implementată încă
      creditConfirmation: isCreditConfirmationEnabled(env),
      limits: effective.limits,
      planMonthlyCredits: effective.planMonthlyCredits,
      settings: settings.status(),
      costAlerts: costAlerts?.status?.() || { thresholds: effective.costAlerts, active: [] },
      features: Object.entries(AI_FEATURES).map(([key, f]) => ({
        feature: key,
        category: f.category,
        label: f.label,
        metered: isMeteredFeature(key),
        toggleable: isAdminToggleableFeature(key),
        enabled: !isAdminToggleableFeature(key) || effective.featureEnabled?.[key] !== false,
        credits: isMeteredFeature(key) ? effective.featureCredits?.[key] ?? null : 0,
      })),
      creditPrices: creditPriceTable(),
      modelPrices: AI_MODEL_PRICES,
    });
  });

  router.get("/report", async (req, res) => {
    const range = resolveReportRange(req.query);
    const filters = cleanReportFilters(req.query);
    const k = kpiRanges();
    const from = k.from < range.from ? k.from : range.from;
    const to = k.today > range.to ? k.today : range.to;
    const store = monitor.store;

    let source = "memory";
    let rows;
    let vendors;
    let buyers;
    let dbError = null;
    if (req.query.source !== "memory" && store?.queryAggregateRows) {
      try {
        rows = await store.queryAggregateRows({ from, to });
        [vendors, buyers] = await Promise.all([
          filters.role && filters.role !== "VENDOR" ? [] : store.querySubjects({ ...range, ...filters, role: "VENDOR", limit: 50 }),
          filters.role && filters.role !== "USER" ? [] : store.querySubjects({ ...range, ...filters, role: "USER", limit: 50 }),
        ]);
        source = "db";
      } catch (error) {
        dbError = isMissingTableError(error) ? "table_missing" : "db_unavailable";
      }
    }
    if (source === "memory") {
      const mem = monitor.memoryRows();
      rows = mem.aggregate;
      vendors = filters.role && filters.role !== "VENDOR" ? [] : subjectsFromMemory(mem.subjects, { ...range, ...filters, role: "VENDOR" });
      buyers = filters.role && filters.role !== "USER" ? [] : subjectsFromMemory(mem.subjects, { ...range, ...filters, role: "USER" });
    }
    await resolveNames(db, vendors, buyers);

    const report = buildAiUsageReport({ rows, kpiRows: rows, range: { from: range.from, to: range.to }, filters, subjects: { vendors, buyers } });
    res.json({
      ...report,
      source,
      dbError,
      memorySince: monitor.snapshot().startedAt,
    });
  });

  router.get("/settings", async (_req, res) => {
    await settings.refresh().catch(() => {});
    let history = [];
    try {
      history = await settings.history(20);
    } catch {
      history = [];
    }
    res.json({ settings: settings.get(), defaults: defaultAiSettings(env), status: settings.status(), history });
  });

  router.put("/settings", async (req, res) => {
    const userId = req.user?.sub || req.user?.id || null;
    try {
      const result = await settings.save({
        patch: req.body?.patch,
        baseRevision: req.body?.baseRevision,
        note: req.body?.note,
        userId,
      });
      if (result.ok) return res.json(result);
      const status = result.error === "invalid" ? 400 : result.error === "conflict" ? 409 : 503;
      const message =
        result.error === "invalid"
          ? "Unele valori nu sunt valide."
          : result.error === "conflict"
            ? "Configurarea a fost modificată între timp. Reîncarcă pagina și încearcă din nou."
            : result.error === "table_missing"
              ? "Salvarea din Admin va fi disponibilă după aplicarea migrației pentru configurarea AI."
              : "Baza de date nu este disponibilă.";
      return res.status(status).json({ ...result, message });
    } catch (error) {
      console.warn("[admin-ai-usage] settings:", error?.message || error);
      return res.status(500).json({ ok: false, error: "save_failed", message: "Configurarea nu a putut fi salvată." });
    }
  });

  return router;
}

export default createAdminAiUsageRouter();
