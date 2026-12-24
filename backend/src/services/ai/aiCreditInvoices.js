// backend/src/services/ai/aiCreditInvoices.js
//
// Documentele fiscale pentru achizițiile de credite AI (decizia 2026-12-22): serviciu DISTINCT oferit de Artfest
// furnizorilor, pe aceeași infrastructură SmartBill ca abonamentele, dar cu evidență și comutator SEPARATE.
// Facturile abonamentelor (subscriptionInvoices.js) și ale comisioanelor nu sunt atinse.
//
// AI_CREDIT_INVOICING_MODE (independent de SUBSCRIPTION_INVOICING_MODE), implicit OPRIT:
//   off       nimic (cererile nu se creează);
//   record    plățile confirmate creează cereri; nu se emite nimic (Adminul le vede „în așteptare”);
//   simulate  documente de probă, fără SmartBill, doar pentru plăți Stripe TEST și doar în afara producției;
//   live      facturi reale SmartBill, doar pentru plăți LIVE și doar cu regimul fiscal complet.
// Regimul fiscal NU are valori implicite (TVA, serie, tipul plății se confirmă separat): fără ele „live” = „record”.
// Și cu ele, emiterea reală cere aprobarea explicită AI_CREDIT_LIVE_INVOICING=approved.
//
// Rambursările: se creează o cerere REFUND legată de factura inițială; documentul storno NU se emite automat
// (tratamentul contabil nu e confirmat): cererea rămâne în așteptare, cu motivul afișat.
//
// O problemă la facturare nu blochează niciodată plata confirmată sau alocarea creditelor.
import { prisma as defaultPrisma } from "../../db.js";
import { SmartBillIssueError, issueSmartBillInvoice } from "../../lib/smartbill.js";
import { getBillingDetails } from "../subscriptionBillingDetails.js";
import { isProductionApproved } from "./aiCreditFlags.js";

const MINUTE = 60_000;
const ISSUING_TIMEOUT_MS = 10 * MINUTE;
const WAIT_FOR_DATA_MS = 6 * 60 * MINUTE;
const MAX_AUTO_ATTEMPTS = 8;
export const SIMULATED_SERIES = "SIMULARE";
export const REFUND_WAIT_REASON = "Documentul storno nu se emite automat: tratamentul contabil al rambursării nu este confirmat.";

const FISCAL_VARS = {
  series: "AI_CREDIT_INVOICE_SERIES",
  taxName: "AI_CREDIT_INVOICE_TAX_NAME",
  taxPercentage: "AI_CREDIT_INVOICE_TAX_PERCENT",
  paymentType: "AI_CREDIT_INVOICE_PAYMENT_TYPE",
};

/**
 * Aprobarea regimului fiscal pentru facturile reale de credite AI: AI_CREDIT_LIVE_INVOICING=approved (valoarea
 * exactă), setată doar după aprobarea utilizatorului (TVA, serie, tipul plății, storno). Nesetată = fără SmartBill.
 */
export function isAiCreditLiveInvoicingApproved(env = process.env) {
  return isProductionApproved(env, "AI_CREDIT_LIVE_INVOICING");
}

/** Modul efectiv. Ca la abonamente: „simulate” devine „record” în producție. */
export function aiCreditInvoicingSettings(env = process.env) {
  const requested = String(env.AI_CREDIT_INVOICING_MODE || "off").trim().toLowerCase();
  if (requested === "simulate") return env.NODE_ENV === "production" ? { mode: "record", missing: [] } : { mode: "simulate", missing: [] };
  if (requested === "record") return { mode: "record", missing: [] };
  if (requested !== "live") return { mode: "off", missing: [] };
  const missing = Object.values(FISCAL_VARS).filter((name) => !String(env[name] ?? "").trim());
  const taxPercentage = Number(env[FISCAL_VARS.taxPercentage]);
  if (!missing.includes(FISCAL_VARS.taxPercentage) && !(taxPercentage >= 0 && taxPercentage < 100)) missing.push(FISCAL_VARS.taxPercentage);
  if (String(env[FISCAL_VARS.series] ?? "").trim().length > 16) missing.push(FISCAL_VARS.series);
  if (missing.length) return { mode: "record", missing };
  // facturarea REALĂ (SmartBill) rămâne oprită din cod până la aprobarea regimului fiscal (TVA, serie, storno):
  // „live” = doar evidența cererilor; emiterea reală cere o modificare de cod aprobată
  if (!isAiCreditLiveInvoicingApproved(env)) return { mode: "record", missing: [], liveBlocked: true };
  return {
    mode: "live",
    missing: [],
    fiscal: {
      series: env[FISCAL_VARS.series].trim(),
      taxName: env[FISCAL_VARS.taxName].trim(),
      taxPercentage,
      paymentType: env[FISCAL_VARS.paymentType].trim(),
    },
  };
}

const entry = (now, text, adminId) => ({ at: now.toISOString(), text, ...(adminId ? { adminId } : {}) });
const isoDay = (date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bucharest" }).format(date);
const withoutDiacritics = (value) => String(value || "").normalize("NFD").replace(/\p{M}/gu, "");
const describe = (request) => `Pachet credite AI Artfest (${request.credits} credite)`;
const isUniqueViolation = (e) => e?.code === "P2002";

/**
 * Cererea de document pentru o achiziție plătită sau pentru o rambursare. Idempotentă (purchaseId, kind, sourceRef).
 * Nu aruncă: facturarea nu blochează alocarea creditelor.
 */
export async function recordAiCreditInvoiceRequest({ db = defaultPrisma, settings = aiCreditInvoicingSettings(), purchase, kind = "PURCHASE", sourceRef, amountCents, credits, now = new Date(), logger = console }) {
  if (settings.mode === "off") return null;
  try {
    let originalInvoiceId = null;
    if (kind === "REFUND") {
      const original = await db.aiCreditInvoiceRequest.findFirst({ where: { purchaseId: purchase.id, kind: "PURCHASE" }, select: { invoiceId: true } });
      originalInvoiceId = original?.invoiceId || null;
    }
    return await db.aiCreditInvoiceRequest.create({
      data: {
        purchaseId: purchase.id,
        vendorId: purchase.vendorId,
        kind,
        sourceRef: String(sourceRef),
        amountCents: Math.trunc(amountCents),
        credits: Math.trunc(credits),
        currency: purchase.currency || "RON",
        livemode: Boolean(purchase.livemode),
        paidAt: purchase.paidAt || now,
        originalInvoiceId,
        ...(kind === "REFUND" ? { lastError: REFUND_WAIT_REASON } : {}),
        history: [entry(now, kind === "REFUND" ? "Rambursare înregistrată" : "Plată confirmată")],
      },
    });
  } catch (error) {
    if (isUniqueViolation(error)) return null; // webhook repetat: cererea există deja
    logger.warn?.("[ai credit invoices] record:", error?.message || error);
    return null;
  }
}

function smartBillPayload({ request, client, fiscal, now }) {
  const amount = request.amountCents / 100;
  const day = isoDay(now);
  return {
    isDraft: false,
    seriesName: fiscal.series,
    issueDate: day,
    dueDate: day,
    currency: request.currency,
    language: "RO",
    useStock: false,
    sendEmail: false,
    client: { ...client, county: withoutDiacritics(client.county), saveToDb: false },
    products: [
      {
        name: describe(request),
        code: "CREDITE-AI-ARTFEST",
        measuringUnitName: "buc",
        currency: request.currency,
        quantity: 1,
        price: amount,
        isTaxIncluded: true,
        taxName: fiscal.taxName,
        taxPercentage: fiscal.taxPercentage,
        isService: true,
        saveToDb: false,
      },
    ],
    payment: { value: amount, type: fiscal.paymentType, isCash: false },
    observations: `Plata Stripe ${request.sourceRef}`,
  };
}

async function saveIssued({ db, request, client, result, provider, taxPercentage, now }) {
  const gross = request.amountCents / 100;
  const net = Math.round((gross / (1 + taxPercentage / 100)) * 100) / 100;
  const totals = { totalNet: net, totalVat: Math.round((gross - net) * 100) / 100, totalGross: gross };
  return db.$transaction(async (tx) => {
    const sameNumber = await tx.invoice.findFirst({ where: { vendorId: request.vendorId, number: result.number } });
    const invoice = await tx.invoice.create({
      data: {
        vendorId: request.vendorId,
        direction: "PLATFORM_TO_VENDOR",
        type: "AI_CREDITS",
        series: result.series,
        number: sameNumber ? `${result.series}-${result.number}` : result.number,
        issueDate: now,
        dueDate: now,
        currency: request.currency,
        clientName: client.name,
        clientEmail: client.email,
        clientAddress: [client.address, client.city, client.county].filter(Boolean).join(", "),
        ...totals,
        status: "PAID",
        paidAt: request.paidAt,
        externalId: request.sourceRef,
        stripePaymentStatus: "PAID",
        provider,
        providerInvoiceId: result.documentId || null,
        providerSeries: result.series,
        providerNumber: result.number,
        providerStatus: "ISSUED",
        providerSyncedAt: now,
        notes: provider === "LOCAL" ? "SIMULARE - acest document nu este o factură fiscală." : null,
        meta: { purpose: "ai_credit_purchase", purchaseId: request.purchaseId, credits: request.credits },
        lines: { create: [{ type: "OTHER", description: describe(request), quantity: 1, unitNet: net, vatRate: taxPercentage, ...totals, vendorId: request.vendorId }] },
      },
    });
    const { count } = await tx.aiCreditInvoiceRequest.updateMany({
      where: { id: request.id, status: "ISSUING", invoiceId: null },
      data: { status: "ISSUED", invoiceId: invoice.id, clientSnapshot: client, providerResult: result, lastError: null, history: [...(request.history || []), entry(now, `Emisă: ${result.series} ${result.number}`)] },
    });
    if (count !== 1) throw new Error("request_changed");
    return invoice;
  });
}

async function issueRequest({ db, request, settings, issue, now }) {
  const history = request.history || [];
  const move = async (from, data) => (await db.aiCreditInvoiceRequest.updateMany({ where: { id: request.id, status: from }, data })).count === 1;
  // documentul storno: niciodată automat până la confirmarea tratamentului contabil
  if (request.kind === "REFUND") {
    await move("PENDING", { lastError: REFUND_WAIT_REASON, nextAttemptAt: new Date(now.getTime() + WAIT_FOR_DATA_MS) });
    return "waiting";
  }
  const { details: client, missing } = await getBillingDetails({ db, vendorId: request.vendorId });
  if (missing.length) {
    await move("PENDING", { lastError: `Date de facturare incomplete: ${missing.join(", ")}`, nextAttemptAt: new Date(now.getTime() + WAIT_FOR_DATA_MS) });
    return "waiting";
  }
  const attempts = request.attempts + 1;
  if (!(await move("PENDING", { status: "ISSUING", startedAt: now, attempts, clientSnapshot: client }))) return "taken";

  let result;
  try {
    result = settings.mode === "live" ? await issue(smartBillPayload({ request, client, fiscal: settings.fiscal, now })) : { series: SIMULATED_SERIES, number: `AI-${request.sourceRef}`.slice(0, 60), documentId: null };
  } catch (error) {
    const outcome = error instanceof SmartBillIssueError ? error.outcome : "unknown";
    const lastError = error?.message || "Eroare necunoscută";
    if (outcome === "not_sent" && attempts < MAX_AUTO_ATTEMPTS) {
      const delay = Math.min(15 * 2 ** (attempts - 1), 24 * 60) * MINUTE;
      await move("ISSUING", { status: "PENDING", lastError, nextAttemptAt: new Date(now.getTime() + delay) });
      return "retry";
    }
    const status = outcome === "unknown" ? "NEEDS_REVIEW" : "FAILED";
    await move("ISSUING", { status, lastError, history: [...history, entry(now, lastError)] });
    return status === "FAILED" ? "failed" : "review";
  }
  try {
    await saveIssued({ db, request: { ...request, history }, client, result, provider: settings.mode === "live" ? "SMARTBILL" : "LOCAL", taxPercentage: settings.fiscal?.taxPercentage ?? 0, now });
    return "issued";
  } catch (error) {
    const lastError = `Documentul ${result.series} ${result.number} a fost emis, dar nu a putut fi salvat: ${error?.message}`;
    await move("ISSUING", { status: "NEEDS_REVIEW", lastError, providerResult: result, history: [...history, entry(now, lastError)] });
    return "review";
  }
}

/** Jobul (la fel ca la abonamente; sigur cu mai multe instanțe: fiecare cerere se preia condiționat). */
export async function processAiCreditInvoiceRequests({ db = defaultPrisma, settings = aiCreditInvoicingSettings(), issue = issueSmartBillInvoice, now = new Date(), limit = 20 } = {}) {
  const result = {};
  if (settings.mode === "off") return result;
  const stale = await db.aiCreditInvoiceRequest.updateMany({
    where: { status: "ISSUING", startedAt: { lt: new Date(now.getTime() - ISSUING_TIMEOUT_MS) } },
    data: { status: "NEEDS_REVIEW", lastError: "Emiterea a fost întreruptă. Verifică în SmartBill dacă documentul există." },
  });
  if (stale.count) result.review = stale.count;
  if (settings.mode === "record") return result;
  const requests = await db.aiCreditInvoiceRequest.findMany({
    // o plată TEST nu produce un document real și invers
    where: { status: "PENDING", nextAttemptAt: { lte: now }, livemode: settings.mode === "live" },
    orderBy: { paidAt: "asc" },
    take: limit,
  });
  for (const request of requests) {
    const outcome = await issueRequest({ db, request, settings, issue, now });
    result[outcome] = (result[outcome] || 0) + 1;
  }
  return result;
}

/** Admin: reîncercarea unei cereri FAILED (sau NEEDS_REVIEW confirmată ca neemisă). */
export async function retryAiCreditInvoiceRequest({ db = defaultPrisma, id, confirmedNotIssued = false, adminId = null, now = new Date() }) {
  const request = await db.aiCreditInvoiceRequest.findUnique({ where: { id } });
  if (!request) return { ok: false, error: "not_found" };
  const allowed = request.status === "FAILED" || (request.status === "NEEDS_REVIEW" && confirmedNotIssued);
  if (!allowed) return { ok: false, error: "not_retryable" };
  const { count } = await db.aiCreditInvoiceRequest.updateMany({
    where: { id, status: request.status },
    data: { status: "PENDING", nextAttemptAt: now, lastError: null, history: [...(request.history || []), entry(now, "Reîncercare din Admin", adminId)] },
  });
  return { ok: count === 1 };
}
