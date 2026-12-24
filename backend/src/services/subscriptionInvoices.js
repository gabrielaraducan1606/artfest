// backend/src/services/subscriptionInvoices.js
//
// Facturile fiscale Artfest pentru plățile de abonament confirmate de Stripe.
//
//  1. sincronizarea abonamentului (payments/stripeSubscriptionSync.js) scrie câte o cerere pentru
//     fiecare plată; stripeInvoiceId e unic, deci un webhook repetat nu creează a doua cerere;
//  2. jobul emite cererile. Abonamentul nu depinde de rezultat;
//  3. se reîncearcă singur doar dacă factura SIGUR nu a fost emisă. La un răspuns pierdut cererea
//     trece pe NEEDS_REVIEW și o rezolvă un om, din Admin.
//
// Modurile și regimul fiscal: config/subscriptionInvoicing.js (implicit oprit).
// Facturile de comision au fluxul lor, neatins (vendorCommissionInvoiceService.js).

import { prisma as defaultPrisma } from "../db.js";
import { invoicingSettings } from "../config/subscriptionInvoicing.js";
import { SmartBillIssueError, getSmartBillInvoiceTotal, issueSmartBillInvoice } from "../lib/smartbill.js";
import { getBillingDetails } from "./subscriptionBillingDetails.js";

const MINUTE = 60_000;
const ISSUING_TIMEOUT_MS = 10 * MINUTE;
const WAIT_FOR_DATA_MS = 6 * 60 * MINUTE;
const MAX_AUTO_ATTEMPTS = 8;
const SIMULATED_SERIES = "SIMULARE";
const UPGRADE_KIND = "subscription_update";

const toDate = (seconds) => (seconds ? new Date(seconds * 1000) : null);
const idOf = (value) => (typeof value === "string" ? value : value?.id) || null;
const bucharest = (date, options) => new Intl.DateTimeFormat("ro-RO", { timeZone: "Europe/Bucharest", ...options }).format(date);
const dayLabel = (date) => bucharest(date, { day: "2-digit", month: "2-digit", year: "numeric" });
const isoDay = (date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bucharest" }).format(date);

export class InvoiceRequestError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const entry = (now, text, adminId) => ({ at: now.toISOString(), text, ...(adminId ? { adminId } : {}) });

/* ===================== 1. Cererile ===================== */

/** Nu aruncă: o problemă la facturare nu are voie să blocheze activarea abonamentului. */
export async function recordPaidInvoices({ db = defaultPrisma, row, invoices, findPlanByPrice }) {
  if (invoicingSettings().mode === "off") return;
  try {
    const data = [];
    for (const invoice of invoices) {
      if (invoice.status !== "paid" || !(invoice.amount_paid > 0)) continue;
      const line = (invoice.lines?.data || []).filter((l) => l.amount >= 0 && l.period).at(-1);
      const plan = (await findPlanByPrice(db, idOf(line?.price)))?.plan ?? row.plan;
      data.push({
        stripeInvoiceId: invoice.id,
        vendorId: row.vendorId,
        vendorSubscriptionId: row.id,
        stripeSubscriptionId: row.stripeSubscriptionId,
        stripePaymentId: idOf(invoice.payment_intent) || idOf(invoice.charge),
        livemode: invoice.livemode === true,
        kind: invoice.billing_reason || "subscription",
        planName: plan.name,
        amountCents: invoice.amount_paid,
        currency: invoice.currency.toUpperCase(),
        periodFrom: toDate(line?.period.start),
        periodTo: toDate(line?.period.end),
        paidAt: toDate(invoice.status_transitions?.paid_at || invoice.created),
      });
    }
    if (data.length) await db.subscriptionInvoiceRequest.createMany({ data, skipDuplicates: true });
  } catch (error) {
    // jobul de abonamente reia plățile fără cerere (missingInvoiceRequests)
    console.error("[subscription invoices] cererea nu a fost salvată", { subscriptionId: row.stripeSubscriptionId, message: error?.message });
  }
}

/** Abonamentele a căror ultimă plată nu are cerere de factură. */
export async function missingInvoiceRequests(db = defaultPrisma) {
  if (invoicingSettings().mode === "off") return [];
  const rows = await db.vendorSubscription.findMany({
    where: { stripeSubscriptionId: { not: null } },
    orderBy: { updatedAt: "desc" },
    take: 500,
  });
  const paid = rows.filter((r) => r.meta?.lastPaidInvoiceId);
  const known = await db.subscriptionInvoiceRequest.findMany({
    where: { stripeInvoiceId: { in: paid.map((r) => r.meta.lastPaidInvoiceId) } },
    select: { stripeInvoiceId: true },
  });
  const ids = new Set(known.map((k) => k.stripeInvoiceId));
  return paid.filter((r) => !ids.has(r.meta.lastPaidInvoiceId)).map((r) => r.stripeSubscriptionId);
}

/* ===================== 2. Emiterea ===================== */

const describe = (request) => {
  const period = request.periodFrom && request.periodTo ? `, ${dayLabel(request.periodFrom)} - ${dayLabel(request.periodTo)}` : "";
  const what = request.kind === UPGRADE_KIND ? `Diferență schimbare abonament Artfest ${request.planName}` : `Abonament Artfest ${request.planName}`;
  return `${what}${period}`;
};

const withoutDiacritics = (value) => value.normalize("NFD").replace(/\p{M}/gu, "");

// totalul facturii = exact suma încasată, deci prețul trimis include TVA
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
        code: "ABONAMENT-ARTFEST",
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
    observations: `Plata Stripe ${request.stripeInvoiceId}`,
  };
}

/** Factura locală + cererea finalizată, în aceeași tranzacție. */
async function saveIssued({ db, request, client, result, provider, taxPercentage, now, issueDate = now, note, adminId }) {
  const gross = request.amountCents / 100;
  const net = Math.round((gross / (1 + taxPercentage / 100)) * 100) / 100;
  const totals = { totalNet: net, totalVat: Math.round((gross - net) * 100) / 100, totalGross: gross };
  const description = describe(request);

  return db.$transaction(async (tx) => {
    // (vendorId, number) și (vendorId, type, perioadă) sunt unice în Invoice, indiferent de serie
    const sameNumber = await tx.invoice.findFirst({ where: { vendorId: request.vendorId, number: result.number } });
    if (sameNumber?.series === result.series) {
      throw new InvoiceRequestError("invoice_already_linked", "Această factură este deja înregistrată.");
    }
    const { periodFrom, periodTo } = request;
    const samePeriod =
      periodFrom && periodTo
        ? await tx.invoice.findFirst({ where: { vendorId: request.vendorId, type: "SUBSCRIPTION", periodFrom, periodTo } })
        : null;

    const invoice = await tx.invoice.create({
      data: {
        vendorId: request.vendorId,
        direction: "PLATFORM_TO_VENDOR",
        type: "SUBSCRIPTION",
        series: result.series,
        number: sameNumber ? `${result.series}-${result.number}` : result.number,
        ...(samePeriod ? {} : { periodFrom, periodTo }),
        issueDate,
        dueDate: issueDate,
        currency: request.currency,
        clientName: client.name,
        clientEmail: client.email,
        clientAddress: [client.address, client.city, client.county].filter(Boolean).join(", "),
        ...totals,
        status: "PAID",
        paidAt: request.paidAt,
        externalId: request.stripeInvoiceId,
        stripePaymentStatus: "PAID",
        provider,
        providerInvoiceId: result.documentId || null,
        providerSeries: result.series,
        providerNumber: result.number,
        providerStatus: "ISSUED",
        providerSyncedAt: now,
        notes: provider === "LOCAL" ? "SIMULARE - acest document nu este o factură fiscală." : null,
        meta: {
          purpose: "vendor_subscription",
          stripeSubscriptionId: request.stripeSubscriptionId,
          vendorSubscriptionId: request.vendorSubscriptionId,
          kind: request.kind,
        },
        lines: {
          create: [
            { type: "SUBSCRIPTION", description, quantity: 1, unitNet: net, vatRate: taxPercentage, ...totals, vendorId: request.vendorId },
          ],
        },
      },
    });

    const { count } = await tx.subscriptionInvoiceRequest.updateMany({
      where: { id: request.id, status: request.status, invoiceId: null },
      data: {
        status: "ISSUED",
        invoiceId: invoice.id,
        clientSnapshot: client,
        providerResult: result,
        lastError: null,
        history: [...request.history, entry(now, note, adminId)],
      },
    });
    if (count !== 1) throw new InvoiceRequestError("request_changed", "Cererea a fost modificată între timp. Reîncarcă lista.");
    return invoice;
  });
}

const simulate = async (request) => ({ series: SIMULATED_SERIES, number: request.stripeInvoiceId, documentId: null });

async function issueRequest({ db, request, settings, issue, now }) {
  const history = request.history || [];
  // starea se schimbă doar dacă cererea e încă cea citită
  const move = async (from, data) =>
    (await db.subscriptionInvoiceRequest.updateMany({ where: { id: request.id, status: from }, data })).count === 1;
  const wait = (reason) => move("PENDING", { lastError: reason, nextAttemptAt: new Date(now.getTime() + WAIT_FOR_DATA_MS) });

  if (settings.mode === "live" && request.kind === UPGRADE_KIND && !settings.upgradesConfirmed) {
    await wait("Facturarea diferenței de upgrade nu este confirmată.");
    return "waiting";
  }
  const { details: client, missing } = await getBillingDetails({ db, vendorId: request.vendorId });
  if (missing.length) {
    await wait(`Date de facturare incomplete: ${missing.join(", ")}`);
    return "waiting";
  }

  const attempts = request.attempts + 1;
  if (!(await move("PENDING", { status: "ISSUING", startedAt: now, attempts, clientSnapshot: client }))) return "taken";

  let result;
  try {
    result =
      settings.mode === "live"
        ? await issue(smartBillPayload({ request, client, fiscal: settings.fiscal, now }))
        : await simulate(request);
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
    await saveIssued({
      db,
      request: { ...request, status: "ISSUING", history },
      client,
      result,
      provider: settings.mode === "live" ? "SMARTBILL" : "LOCAL",
      taxPercentage: settings.fiscal?.taxPercentage ?? 0,
      now,
      note: `Emisă: ${result.series} ${result.number}`,
    });
    return "issued";
  } catch (error) {
    // factura există la furnizor, dar nu s-a salvat la noi
    const lastError = `Factura ${result.series} ${result.number} a fost emisă, dar nu a putut fi salvată: ${error?.message}`;
    console.error("[subscription invoices]", { id: request.id, message: lastError });
    await move("ISSUING", { status: "NEEDS_REVIEW", lastError, providerResult: result, history: [...history, entry(now, lastError)] });
    return "review";
  }
}

/** Jobul. Mai multe instanțe în paralel sunt sigure: fiecare cerere se preia condiționat. */
export async function processInvoiceRequests({
  db = defaultPrisma,
  settings = invoicingSettings(),
  issue = issueSmartBillInvoice,
  now = new Date(),
  limit = 20,
} = {}) {
  const result = {};
  if (settings.mode === "off") return result;

  // procesul s-a oprit în timpul trimiterii: nu știm dacă factura există
  const stale = await db.subscriptionInvoiceRequest.updateMany({
    where: { status: "ISSUING", startedAt: { lt: new Date(now.getTime() - ISSUING_TIMEOUT_MS) } },
    data: { status: "NEEDS_REVIEW", lastError: "Emiterea a fost întreruptă. Verifică în SmartBill dacă factura există." },
  });
  if (stale.count) result.review = stale.count;
  if (settings.mode === "record") return result;

  const requests = await db.subscriptionInvoiceRequest.findMany({
    // o plată de TEST nu poate produce o factură reală și invers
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

/* ===================== 3. Admin ===================== */

const STATUSES = ["PENDING", "ISSUING", "ISSUED", "FAILED", "NEEDS_REVIEW"];

export async function listInvoiceRequests({ db = defaultPrisma, status, take = 50, skip = 0 } = {}) {
  const { mode, missing } = invoicingSettings();
  if (mode === "off") return { mode, missing, total: 0, counts: {}, items: [] };

  const where = STATUSES.includes(status) ? { status } : {};
  const [items, total, groups] = await Promise.all([
    db.subscriptionInvoiceRequest.findMany({
      where,
      orderBy: { paidAt: "desc" },
      take,
      skip,
      include: { vendor: { select: { displayName: true } }, invoice: { select: { series: true, providerNumber: true } } },
    }),
    db.subscriptionInvoiceRequest.count({ where }),
    db.subscriptionInvoiceRequest.groupBy({ by: ["status"], _count: { _all: true } }),
  ]);
  return {
    mode,
    missing,
    total,
    counts: Object.fromEntries(groups.map((g) => [g.status, g._count._all])),
    items: items.map(({ vendor, invoice, clientSnapshot: _client, ...item }) => ({
      ...item,
      vendorName: vendor.displayName,
      invoiceLabel: invoice ? `${invoice.series} ${invoice.providerNumber}` : null,
    })),
  };
}

async function loadRequest(db, id) {
  if (invoicingSettings().mode === "off") throw new InvoiceRequestError("invoicing_off", "Facturarea abonamentelor este oprită.");
  const request = await db.subscriptionInvoiceRequest.findUnique({ where: { id } });
  if (!request) throw new InvoiceRequestError("request_not_found", "Cererea nu există.", 404);
  return request;
}

/**
 * Pune cererea din nou la rând. Din NEEDS_REVIEW doar cu confirmarea că factura NU există în
 * SmartBill: altfel s-ar emite a doua factură pentru aceeași plată.
 */
export async function retryInvoiceRequest({ db = defaultPrisma, id, confirmedNotIssued = false, adminId, now = new Date() }) {
  const request = await loadRequest(db, id);
  if (!["PENDING", "FAILED", "NEEDS_REVIEW"].includes(request.status)) {
    throw new InvoiceRequestError("request_not_retryable", "Cererea nu mai poate fi reîncercată.");
  }
  if (request.status === "NEEDS_REVIEW" && !confirmedNotIssued) {
    throw new InvoiceRequestError("confirmation_required", "Confirmă întâi că factura nu există în SmartBill.");
  }
  const { count } = await db.subscriptionInvoiceRequest.updateMany({
    where: { id, status: request.status },
    data: {
      status: "PENDING",
      attempts: 0,
      nextAttemptAt: now,
      lastError: null,
      history: [
        ...request.history,
        entry(now, request.status === "NEEDS_REVIEW" ? "Confirmat că factura nu există; pusă din nou la rând" : "Pusă din nou la rând", adminId),
      ],
    },
  });
  if (count !== 1) throw new InvoiceRequestError("request_changed", "Cererea a fost modificată între timp. Reîncarcă lista.");
}

/** Leagă cererea de o factură care există deja în SmartBill. Nu emite nimic. */
export async function linkInvoiceRequest({
  db = defaultPrisma,
  id,
  series,
  number,
  issueDate,
  adminId,
  now = new Date(),
  settings = invoicingSettings(),
  getTotal = getSmartBillInvoiceTotal,
}) {
  const request = await loadRequest(db, id);
  if (!["FAILED", "NEEDS_REVIEW"].includes(request.status)) {
    throw new InvoiceRequestError("request_not_linkable", "Doar o cerere eșuată sau de verificat poate fi legată de o factură existentă.");
  }
  // și în „live”, o plată de TEST nu se leagă de o factură fiscală reală
  if (settings.mode !== "live" || !request.livemode) {
    throw new InvoiceRequestError("link_needs_live", "Legarea de o factură din SmartBill este disponibilă doar pentru plăți reale, cu emiterea reală pornită.");
  }
  if (await db.invoice.findFirst({ where: { provider: "SMARTBILL", providerSeries: series, providerNumber: number } })) {
    throw new InvoiceRequestError("invoice_already_linked", "Această factură este deja înregistrată.");
  }
  const total = await getTotal({ seriesName: series, number }).catch(() => {
    throw new InvoiceRequestError("smartbill_unavailable", "SmartBill nu răspunde. Încearcă din nou în câteva minute.", 502);
  });
  if (total === null) throw new InvoiceRequestError("invoice_not_found", "Factura nu există în SmartBill. Verifică seria și numărul.");
  if (Math.round(total * 100) !== request.amountCents) {
    throw new InvoiceRequestError("amount_mismatch", `Totalul facturii (${total} lei) diferă de suma plătită.`);
  }
  const client = request.clientSnapshot || (await getBillingDetails({ db, vendorId: request.vendorId })).details;
  await saveIssued({
    db,
    request,
    client,
    result: { series, number, documentId: null },
    provider: "SMARTBILL",
    taxPercentage: settings.fiscal.taxPercentage,
    now,
    issueDate,
    note: `Legată manual de factura ${series} ${number}`,
    adminId,
  });
}

/* ===================== Vânzător ===================== */

/** Starea facturii fiscale pentru fiecare plată Stripe: "issued" | "simulated" | "processing". */
export async function fiscalStatusByPayment({ db = defaultPrisma, vendorId }) {
  if (invoicingSettings().mode === "off") return new Map();
  const requests = await db.subscriptionInvoiceRequest.findMany({
    where: { vendorId },
    select: { stripeInvoiceId: true, status: true, invoice: { select: { provider: true } } },
  });
  const stateOf = ({ status, invoice }) => {
    if (status !== "ISSUED") return "processing";
    return invoice?.provider === "LOCAL" ? "simulated" : "issued";
  };
  return new Map(requests.map((r) => [r.stripeInvoiceId, stateOf(r)]));
}
