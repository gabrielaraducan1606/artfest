// backend/src/services/vendorCommissionInvoiceService.js
//
// FAZA 2 (Model B, facturare lunară comision, 2026-09-07) - logica de
// generare a facturii de comision, extrasă din
// adminInvoicesRoutes.js (POST /billing/create-vendor-commission-invoice)
// într-un singur loc reutilizabil.
//
// IMPORTANT (decizie 2026-09-07): emiterea rămâne STRICT MANUALĂ, din
// admin - NU există (și nu trebuie adăugat) niciun scheduler/cron/job
// automat. Acest fișier există DOAR ca să scoată logica de generare
// din ruta HTTP într-o funcție pură, testabilă determinist, apelată
// de EXACT același endpoint admin de azi - nimic mai mult.
//
// NU duplică nimic din marketplaceCalc.js/Model B (Faza 1) - citește
// STRICT VendorEarningEntry.commissionNet, deja calculat acolo. NU
// atinge Stripe/payout/COD - doar citește entries + scrie Invoice/
// VendorPayout, exact ca fluxul admin existent.

import { prisma } from "../db.js";
import { commissionCreditCarryEnabled } from "../config/financialRules.js";
import fs from "fs/promises";
import path from "path";
import {
  getSmartBillInvoicePdfBuffer,
  getSmartBillInvoiceTotal,
  issueSmartBillInvoice,
  SmartBillIssueError,
} from "../lib/smartbill.js";
import { getBillingDetails } from "./subscriptionBillingDetails.js";
import { randomUUID } from "node:crypto";
import { sendVendorCommissionInvoiceEmail } from "../lib/mailer.js";

export const EARNING_ENTRY_TYPES = ["SALE", "REFUND", "ADJUSTMENT"];

function money2(n) {
  const v = Number(n || 0);
  return Math.round(v * 100) / 100;
}

/* =========================================================
   LIMITE DE LUNĂ ÎN Europe/Bucharest — determinist, testabil,
   fără nicio dependență nouă (doar Intl, integrat în Node).

   Metodă (standard, fără bibliotecă de timezone):
   1. Aflăm data calendaristică (an/lună/zi) în Bucharest a unui
      instant UTC dat, via Intl.DateTimeFormat.
   2. Pentru a converti "miezul nopții local, ziua D" înapoi într-un
      instant UTC: facem o presupunere inițială (tratăm D ca UTC),
      citim ce oră arată ceasul din Bucharest la acel instant (asta
      ne dă offset-ul REAL, corect inclusiv la schimbarea de oră -
      DST-ul e o proprietate a INSTANTULUI, nu o constantă fixă), apoi
      corectăm presupunerea cu acel offset.

   Precizie: metoda poate fi imprecisă doar în fereastra de ~1h chiar
   în jurul momentului exact al tranziției DST (03:00-04:00 local, în
   ultima duminică din martie/octombrie) - limitele noastre sunt
   mereu la miezul nopții (00:00 local), niciodată în acea fereastră,
   deci corecția într-un singur pas e suficientă și corectă pentru
   acest caz de utilizare (verificat explicit cu teste pe luna
   octombrie, care conține tranziția de toamnă).
========================================================= */

const BUCHAREST_TZ = "Europe/Bucharest";

function getZonedDateParts(date, timeZone) {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  const parts = {};
  for (const p of dtf.formatToParts(date)) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return parts;
}

function zonedMidnightToUtc(year, monthIndex0, day, timeZone) {
  // Pas 1: presupunere inițială - tratăm miezul nopții local ca UTC.
  const guess = new Date(Date.UTC(year, monthIndex0, day, 0, 0, 0, 0));

  // Pas 2: offset-ul real al fusului orar LA acel instant (surprinde DST).
  const zonedAtGuess = getZonedDateParts(guess, timeZone);
  const asIfUtc = Date.UTC(
    zonedAtGuess.year,
    zonedAtGuess.month - 1,
    zonedAtGuess.day,
    zonedAtGuess.hour,
    zonedAtGuess.minute,
    zonedAtGuess.second
  );
  const offsetMs = asIfUtc - guess.getTime();

  // Pas 3: corectăm presupunerea cu offset-ul găsit.
  return new Date(guess.getTime() - offsetMs);
}

/**
 * Limitele lunii calendaristice (Europe/Bucharest) care conține
 * `referenceDate`, deplasată cu `monthOffset` luni (0 = luna curentă,
 * -1 = luna anterioară). Interval half-open: [periodFrom, periodTo).
 */
export function getBucharestMonthBoundaries(referenceDate = new Date(), monthOffset = 0) {
  const parts = getZonedDateParts(referenceDate, BUCHAREST_TZ);

  const totalMonths = parts.year * 12 + (parts.month - 1) + monthOffset;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonthIndex0 = ((totalMonths % 12) + 12) % 12;

  const nextTotalMonths = totalMonths + 1;
  const nextYear = Math.floor(nextTotalMonths / 12);
  const nextMonthIndex0 = ((nextTotalMonths % 12) + 12) % 12;

  return {
    periodFrom: zonedMidnightToUtc(targetYear, targetMonthIndex0, 1, BUCHAREST_TZ),
    periodTo: zonedMidnightToUtc(nextYear, nextMonthIndex0, 1, BUCHAREST_TZ),
  };
}

/** Regula business: "pe data de 1, pentru luna anterioară". */
export function getPreviousBucharestMonthBoundaries(referenceDate = new Date()) {
  return getBucharestMonthBoundaries(referenceDate, -1);
}

/* =========================================================
   CREDIT REPORTAT - lunile încheiate pe minus

   O lună cu total <= 0 (retururi sau reduceri suportate de Artfest peste comision) nu produce
   factură. Suma datorată vendorului se scade din prima factură următoare care o acoperă; înainte
   rămânea neînchisă și nu se mai scădea nicăieri. Documentele emise nu se modifică.
========================================================= */

// doar lunile de după introducerea regulii; soldurile mai vechi se verifică manual
export const CREDIT_CARRY_FROM = zonedMidnightToUtc(2026, 11, 1, BUCHAREST_TZ);

/**
 * Rândurile lunilor anterioare care se închid odată cu factura curentă. Lunile se parcurg în ordine;
 * când totalul redevine pozitiv, luna aceea își are propria factură, care preia ea creditul.
 */
export function selectCarriedCreditEntries(entries) {
  const months = new Map();
  for (const entry of [...entries].sort((a, b) => new Date(a.occurredAt) - new Date(b.occurredAt))) {
    const key = getBucharestMonthBoundaries(new Date(entry.occurredAt)).periodFrom.getTime();
    months.set(key, [...(months.get(key) || []), entry]);
  }

  let carried = [];
  for (const month of months.values()) {
    carried = [...carried, ...month];
    if (money2(carried.reduce((sum, e) => sum + Number(e.commissionNet || 0), 0)) > 0) carried = [];
  }
  return carried;
}

async function loadCarriedCreditEntries({ vendorId, periodFrom, currency }) {
  // oprit implicit (COMMISSION_CREDIT_CARRY_ENABLED): factura conține doar luna ei, ca până acum
  if (!commissionCreditCarryEnabled()) return [];
  if (periodFrom <= CREDIT_CARRY_FROM) return [];

  return selectCarriedCreditEntries(
    await prisma.vendorEarningEntry.findMany({
      where: {
        vendorId,
        currency,
        payoutId: null,
        type: { in: EARNING_ENTRY_TYPES },
        occurredAt: { gte: CREDIT_CARRY_FROM, lt: periodFrom },
      },
    })
  );
}

/* =========================================================
   GENERARE FACTURĂ - un singur vendor, o singură perioadă.
========================================================= */

/**
 * @param {object} params
 * @param {string} params.vendorId
 * @param {Date} params.periodFrom - inclusiv
 * @param {Date} params.periodTo - exclusiv
 * @param {number} [params.vatRate]
 * @param {boolean} [params.dryRun] - dacă true, NU scrie nimic (fără
 *   Invoice/VendorPayout/payoutId/email) - doar calculează și raportează.
 * @returns {Promise<{status: "CREATED"|"SKIPPED_NO_COMMISSION"|"SKIPPED_ALREADY_EXISTS"|"DRY_RUN"|"ERROR", ...}>}
 */
export async function generateVendorCommissionInvoice({
  vendorId,
  periodFrom,
  periodTo,
  vatRate = 0,
  dryRun = false,
  issue = issueSmartBillInvoice,
}) {
  const vendor = await prisma.vendor.findUnique({
    where: { id: vendorId },
    include: {
      billing: true,
      user: { select: { email: true } },
      earningEntries: {
        where: {
          payoutId: null,
          type: { in: EARNING_ENTRY_TYPES },
          occurredAt: { gte: periodFrom, lt: periodTo },
        },
        orderBy: { occurredAt: "asc" },
      },
    },
  });

  if (!vendor) {
    return { status: "ERROR", vendorId, reason: "vendor_not_found" };
  }

  if (!vendor.billing) {
    return { status: "ERROR", vendorId, reason: "vendor_billing_missing" };
  }

  if (!vendor.earningEntries.length) {
    return { status: "SKIPPED_NO_COMMISSION", vendorId, reason: "no_entries", periodFrom, periodTo };
  }

  const carried = await loadCarriedCreditEntries({
    vendorId,
    periodFrom,
    currency: vendor.earningEntries[0].currency || "RON",
  });
  const carriedCredit = money2(carried.reduce((sum, e) => sum + Number(e.commissionNet || 0), 0));
  vendor.earningEntries = [...carried, ...vendor.earningEntries];

  const commissionNet = money2(
    vendor.earningEntries.reduce((sum, e) => sum + Number(e.commissionNet || 0), 0)
  );

  /*
   * Comportament existent, păstrat neschimbat (nu inventez o regulă
   * financiară nouă) - dacă suma comisionului pe perioadă e <= 0
   * (posibil, de exemplu, dacă un refund depășește vânzările din
   * aceeași lună), NU se creează factură.
   */
  if (commissionNet <= 0) {
    return {
      status: "SKIPPED_NO_COMMISSION",
      vendorId,
      reason: "zero_or_negative_commission",
      commissionNet,
      carriedCredit,
      entryCount: vendor.earningEntries.length,
      periodFrom,
      periodTo,
    };
  }

  const currency = vendor.earningEntries[0]?.currency || "RON";
  const totalVat = money2((commissionNet * vatRate) / 100);
  const totalGross = money2(commissionNet + totalVat);

  const issueDate = new Date();
  const dueDate = new Date(issueDate);
  dueDate.setDate(dueDate.getDate() + 7);

  if (dryRun) {
    return {
      status: "DRY_RUN",
      vendorId,
      vendorDisplayName: vendor.displayName,
      periodFrom,
      periodTo,
      entryCount: vendor.earningEntries.length,
      commissionNet,
      carriedCredit,
      totalVat,
      totalGross,
      currency,
    };
  }

  const platform = await prisma.platformBilling.findUnique({ where: { id: "platform" } });
  if (!platform) {
    return { status: "ERROR", vendorId, reason: "platform_billing_missing" };
  }

  const smartBillSeries = process.env.SMARTBILL_SERIES || platform.invoiceSeries || "AF";

  // client: aceeași sursă ca la abonamente (VendorBilling), cu județul și localitatea separate
  const { details: client } = await getBillingDetails({ db: prisma, vendorId: vendor.id });
  client.name = client.name || vendor.displayName || "";
  if (!client.county || !client.city) {
    return { status: "ERROR", vendorId, reason: "billing_locality_missing", periodFrom, periodTo };
  }
  const clientName = client.name;

  const description = `Comision platformă ArtFest pentru ${vendor.earningEntries.length} tranzacții`;
  const totals = { commissionNet, totalVat, totalGross, currency, vatRate, issueDate, dueDate };

  // 1. rezervarea perioadei, ÎNAINTE de SmartBill (cereri simultane / dublu click / reîncercări)
  const claim = await claimCommissionInvoice({
    db: prisma, vendor, periodFrom, periodTo, clientName, totals, now: issueDate,
    expected: { series: smartBillSeries, clientVatCode: client.vatCode || null, clientName },
  });
  if (claim.status !== "CLAIMED") return { ...claim, vendorId, periodFrom, periodTo };

  // 2. emiterea (endpointul și clasificarea erorilor de la abonamente)
  let smartBill;
  try {
    smartBill = await issue(
      commissionSmartBillPayload({
        client, seriesName: smartBillSeries, issueDate, dueDate, currency, commissionNet, vatRate, description,
        observations: commissionObservation({ periodFrom, periodTo, claimId: claim.invoice.id }),
      })
    );
  } catch (smartBillErr) {
    const outcome = smartBillErr instanceof SmartBillIssueError ? smartBillErr.outcome : "unknown";
    const lastError = smartBillErr?.message || String(smartBillErr);
    console.error("[vendorCommissionInvoiceService] SmartBill:", outcome, lastError);
    // "unknown": factura poate exista - nu se reîncearcă până la verificarea Admin
    const next = outcome === "unknown" ? COMMISSION_CLAIM.NEEDS_REVIEW : COMMISSION_CLAIM.NOT_SENT;
    await moveClaim(prisma, claim.invoice, COMMISSION_CLAIM.ISSUING, next, { lastError, outcome, at: new Date().toISOString() });
    return {
      status: next === COMMISSION_CLAIM.NEEDS_REVIEW ? "NEEDS_REVIEW" : "ERROR",
      vendorId,
      reason: next === COMMISSION_CLAIM.NEEDS_REVIEW ? "smartbill_outcome_unknown" : "smartbill_create_failed",
      invoiceId: claim.invoice.id,
      error: lastError,
      periodFrom,
      periodTo,
    };
  }

  // 3. salvarea: factura + payout + legarea entry-urilor, pe rândul rezervat
  let created;
  try {
    created = await finalizeCommissionInvoice({
      db: prisma, claimId: claim.invoice.id, vendor, periodFrom, periodTo, totals, description, clientName,
      providerSeries: smartBill.series, providerNumber: smartBill.number, providerInvoiceId: smartBill.documentId, providerPayload: smartBill,
    });
  } catch (txErr) {
    const lastError = `Factura ${smartBill.series} ${smartBill.number} a fost emisă, dar nu a putut fi salvată: ${txErr?.message}`;
    console.error("[vendorCommissionInvoiceService]", lastError);
    await moveClaim(prisma, claim.invoice, COMMISSION_CLAIM.ISSUING, COMMISSION_CLAIM.NEEDS_REVIEW, { lastError, providerResult: smartBill, at: new Date().toISOString() });
    return { status: "NEEDS_REVIEW", vendorId, reason: "invoice_save_failed", invoiceId: claim.invoice.id, error: lastError, periodFrom, periodTo };
  }

  let updatedInvoice = created;

  try {
    const pdfBuffer = await getSmartBillInvoicePdfBuffer({
      seriesName: created.providerSeries || created.series,
      number: created.providerNumber || created.number,
    });

    const dir = path.join(process.cwd(), "uploads", "invoices");
    await fs.mkdir(dir, { recursive: true });

    const fileName = `${created.providerSeries || created.series}-${
      created.providerNumber || created.number
    }.pdf`;
    const absPath = path.join(dir, fileName);

    await fs.writeFile(absPath, pdfBuffer);

    const pdfUrl = `/uploads/invoices/${fileName}`;

    updatedInvoice = await prisma.invoice.update({
      where: { id: created.id },
      data: { pdfUrl, providerPdfUrl: pdfUrl },
      include: { lines: true },
    });
  } catch (pdfErr) {
    console.error("[vendorCommissionInvoiceService] PDF save failed:", pdfErr);
  }

  try {
    const to = vendor.billing?.email || vendor.email || vendor.user?.email;

    if (to) {
      const invoiceNumber = `${updatedInvoice.providerSeries || updatedInvoice.series}-${
        updatedInvoice.providerNumber || updatedInvoice.number
      }`;

      const pdfPath =
        updatedInvoice.providerPdfUrl || updatedInvoice.pdfUrl
          ? path.join(
              process.cwd(),
              (updatedInvoice.providerPdfUrl || updatedInvoice.pdfUrl).replace(/^\//, "")
            )
          : null;

      await sendVendorCommissionInvoiceEmail({
        to,
        vendorName: vendor.displayName || vendor.billing?.vendorName || vendor.billing?.companyName,
        invoiceNumber,
        totalGross: updatedInvoice.totalGross,
        currency: updatedInvoice.currency || "RON",
        attachments: pdfPath
          ? [
              {
                filename: `Factura-comision-${invoiceNumber}.pdf`,
                content: await fs.readFile(pdfPath),
                contentType: "application/pdf",
              },
            ]
          : [],
      });
    }
  } catch (emailErr) {
    console.error("[vendorCommissionInvoiceService] email send failed:", emailErr);
  }

  return {
    status: "CREATED",
    vendorId,
    invoice: updatedInvoice,
    commissionNet,
    carriedCredit,
    totalGross,
    currency,
    periodFrom,
    periodTo,
  };
}

/* =========================================================
   PROTECȚIA EMITERII (2026-12-21) - aceleași reguli ca la facturile de abonament:
   - perioada se REZERVĂ înainte de SmartBill: rândul Invoice (DRAFT, număr provizoriu) ocupă constrângerea
     existentă vendor_monthly_invoice_unique, deci o a doua cerere (simultană / dublu click) nu mai emite;
   - "not_sent" / "rejected": sigur nu există factura -> NOT_SENT, Adminul poate reîncerca (aceeași rezervare);
   - "unknown" (timeout, 5xx, răspuns fără număr), proces oprit în timpul emiterii sau factura emisă dar nesalvată:
     NEEDS_REVIEW. Nu se emite nimic nou până când Adminul confirmă: fie factura NU există (-> NOT_SENT), fie
     indică seria + numărul găsite în SmartBill, verificate prin citire (totalul trebuie să fie același).
   Fără migrație: starea stă în Invoice.providerStatus, istoricul în Invoice.meta.issuance.
   TVA-ul, formulele și facturile deja emise rămân neschimbate.
========================================================= */

export const COMMISSION_CLAIM = Object.freeze({
  ISSUING: "ISSUING",
  NOT_SENT: "NOT_SENT",
  NEEDS_REVIEW: "NEEDS_REVIEW",
});
const CLAIM_STATES = Object.values(COMMISSION_CLAIM);
export const COMMISSION_ISSUING_TIMEOUT_MS = 10 * 60 * 1000;

const withoutDiacritics = (value) => String(value || "").normalize("NFD").replace(/\p{M}/gu, "");
const isoDay = (d) => new Date(d).toISOString().slice(0, 10);

export function isCommissionClaim(invoice) {
  return Boolean(invoice) && invoice.status === "DRAFT" && CLAIM_STATES.includes(invoice.providerStatus);
}

/** Cererea POST /invoice/v2 (ca la abonamente). Produsul și TVA-ul: exact regula de până acum. */
/** Text pe factură: perioada + referința rezervării, ca factura să poată fi recunoscută la o verificare manuală. */
export function commissionObservation({ periodFrom, periodTo, claimId }) {
  return `Comision perioada ${isoDay(periodFrom)} - ${isoDay(new Date(new Date(periodTo).getTime() - 1))}. Ref. ${claimId}`;
}

export function commissionSmartBillPayload({ client, seriesName, issueDate, dueDate, currency, commissionNet, vatRate, description, observations = null }) {
  return {
    ...(observations ? { observations } : {}),
    isDraft: false,
    seriesName,
    issueDate: isoDay(issueDate),
    dueDate: isoDay(dueDate),
    currency,
    language: "RO",
    useStock: false,
    sendEmail: false,
    client: {
      name: client.name,
      vatCode: client.vatCode || "",
      regCom: client.regCom || "",
      address: client.address || "",
      city: client.city,
      county: withoutDiacritics(client.county),
      country: "Romania",
      email: client.email || "",
      isTaxPayer: Boolean(client.isTaxPayer),
      saveToDb: true,
    },
    products: [
      {
        name: description,
        code: "COMISION-PLATFORMA",
        measuringUnitName: "buc",
        currency,
        quantity: 1,
        price: Number(commissionNet),
        isTaxIncluded: false,
        taxName: Number(vatRate) > 0 ? "Normala" : "Scutit",
        taxPercentage: Number(vatRate || 0),
        isService: true,
        saveToDb: true,
      },
    ],
  };
}

const issuanceMeta = (invoice, entry) => {
  const meta = invoice?.meta && typeof invoice.meta === "object" ? invoice.meta : {};
  const history = Array.isArray(meta.issuance?.history) ? meta.issuance.history : [];
  return { ...meta, issuance: { ...(meta.issuance || {}), ...entry, history: [...history, entry].slice(-30) } };
};

/** Schimbare condiționată de stare (doar dacă rândul e încă în starea citită). */
export async function moveClaim(db, invoice, from, to, entry = {}) {
  const fresh = await db.invoice.findUnique({ where: { id: invoice.id }, select: { meta: true } });
  const { count } = await db.invoice.updateMany({
    where: { id: invoice.id, status: "DRAFT", providerStatus: from },
    data: { providerStatus: to, providerSyncedAt: new Date(), meta: issuanceMeta(fresh, { state: to, ...entry }) },
  });
  return count === 1;
}

const findPeriodInvoice = (db, vendorId, periodFrom, periodTo) =>
  db.invoice.findUnique({
    where: { vendor_monthly_invoice_unique: { vendorId, type: "COMMISSION", periodFrom, periodTo } },
  });

/**
 * Rezervă perioada pentru emitere. Rezultat:
 *  CLAIMED (se poate emite), SKIPPED_ALREADY_EXISTS (factură emisă), IN_PROGRESS (altă cerere emite acum),
 *  NEEDS_REVIEW (rezultat incert - verificare Admin înainte de orice reîncercare).
 */
export async function claimCommissionInvoice({ db = prisma, vendor, periodFrom, periodTo, clientName, totals, now = new Date(), expected = {} }) {
  const claimData = {
    issueDate: totals.issueDate,
    dueDate: totals.dueDate,
    currency: totals.currency,
    clientName,
    clientEmail: vendor.billing?.email || null,
    clientPhone: vendor.billing?.phone || null,
    clientAddress: vendor.billing?.address || null,
    totalNet: totals.commissionNet,
    totalVat: totals.totalVat,
    totalGross: totals.totalGross,
  };
  // ce trebuie să conțină factura (verificat la o asociere manuală): seria, clientul, perioada
  const entry = { state: COMMISSION_CLAIM.ISSUING, at: now.toISOString(), expected: { ...expected, periodFrom: isoDay(periodFrom), periodTo: isoDay(new Date(periodTo.getTime() - 1)) } };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const existing = await findPeriodInvoice(db, vendor.id, periodFrom, periodTo);
    if (!existing) {
      try {
        const invoice = await db.invoice.create({
          data: {
            vendorId: vendor.id,
            direction: "PLATFORM_TO_VENDOR",
            type: "COMMISSION",
            periodFrom,
            periodTo,
            number: `PENDING-${randomUUID()}`,
            status: "DRAFT",
            provider: "SMARTBILL",
            providerStatus: COMMISSION_CLAIM.ISSUING,
            providerSyncedAt: now,
            meta: issuanceMeta(null, { ...entry, startedAt: now.toISOString(), attempts: 1 }),
            ...claimData,
          },
        });
        return { status: "CLAIMED", invoice };
      } catch (error) {
        if (error?.code !== "P2002") throw error;
        continue; // creat în paralel: citim rândul celuilalt
      }
    }
    if (!isCommissionClaim(existing)) return { status: "SKIPPED_ALREADY_EXISTS" };
    if (existing.providerStatus === COMMISSION_CLAIM.ISSUING) {
      const startedAt = new Date(existing.meta?.issuance?.startedAt || existing.providerSyncedAt || existing.updatedAt);
      if (now.getTime() - startedAt.getTime() < COMMISSION_ISSUING_TIMEOUT_MS) return { status: "IN_PROGRESS", invoiceId: existing.id };
      // procesul s-a oprit în timpul trimiterii: nu știm dacă factura există
      await moveClaim(db, existing, COMMISSION_CLAIM.ISSUING, COMMISSION_CLAIM.NEEDS_REVIEW, {
        at: now.toISOString(),
        lastError: "Emiterea a fost întreruptă. Verifică în SmartBill dacă factura există.",
      });
      return { status: "NEEDS_REVIEW", reason: "issuing_interrupted", invoiceId: existing.id };
    }
    if (existing.providerStatus === COMMISSION_CLAIM.NEEDS_REVIEW) {
      return { status: "NEEDS_REVIEW", reason: "awaiting_admin_review", invoiceId: existing.id };
    }
    // NOT_SENT: sigur nu există -> reluăm aceeași rezervare, cu sumele de acum
    const attempts = Number(existing.meta?.issuance?.attempts || 1) + 1;
    const { count } = await db.invoice.updateMany({
      where: { id: existing.id, status: "DRAFT", providerStatus: COMMISSION_CLAIM.NOT_SENT },
      data: {
        ...claimData,
        providerStatus: COMMISSION_CLAIM.ISSUING,
        providerSyncedAt: now,
        meta: issuanceMeta(existing, { ...entry, startedAt: now.toISOString(), attempts }),
      },
    });
    if (count !== 1) return { status: "IN_PROGRESS", invoiceId: existing.id };
    return { status: "CLAIMED", invoice: await db.invoice.findUnique({ where: { id: existing.id } }) };
  }
  return { status: "IN_PROGRESS" };
}

/**
 * Factura emisă devine definitivă pe rândul rezervat: număr, linie, payout, entry-urile legate.
 * Tranzacție: dacă entry-urile au fost luate între timp (alt payout), nu se salvează nimic.
 */
export async function finalizeCommissionInvoice({
  db = prisma, claimId, vendor, periodFrom, periodTo, totals, description, clientName,
  providerSeries, providerNumber, providerInvoiceId = null, providerPayload = null, fromState = COMMISSION_CLAIM.ISSUING, note = null,
}) {
  const { commissionNet, totalVat, totalGross, currency, vatRate, issueDate } = totals;
  return db.$transaction(async (tx) => {
    const current = await tx.invoice.findUnique({ where: { id: claimId }, select: { meta: true } });
    const { count } = await tx.invoice.updateMany({
      where: { id: claimId, status: "DRAFT", providerStatus: fromState },
      data: {
        series: providerSeries,
        number: String(providerNumber),
        issueDate,
        clientName,
        status: "UNPAID",
        providerInvoiceId: providerInvoiceId ? String(providerInvoiceId) : null,
        providerSeries,
        providerNumber: String(providerNumber),
        providerStatus: "ISSUED",
        providerPayload,
        providerSyncedAt: new Date(),
        meta: issuanceMeta(current, { state: "ISSUED", at: new Date().toISOString(), series: providerSeries, number: String(providerNumber), ...(note ? { note } : {}) }),
      },
    });
    if (count !== 1) throw new Error("commission_claim_changed");

    await tx.invoiceLine.create({
      data: {
        invoiceId: claimId,
        type: "COMMISSION",
        description,
        quantity: 1,
        unitNet: commissionNet,
        vatRate,
        totalNet: commissionNet,
        totalVat,
        totalGross,
        vendorId: vendor.id,
      },
    });

    const payout = await tx.vendorPayout.create({
      data: {
        vendorId: vendor.id,
        periodFrom,
        periodTo,
        currency,
        totalItemsNet: money2(vendor.earningEntries.reduce((sum, e) => sum + Number(e.itemsNet || 0), 0)),
        totalCommissionNet: commissionNet,
        totalVendorNet: money2(vendor.earningEntries.reduce((sum, e) => sum + Number(e.vendorNet || 0), 0)),
        invoiceId: claimId,
        status: "UNPAID",
        issuedAt: issueDate,
      },
    });

    const ids = vendor.earningEntries.map((e) => e.id);
    const linked = await tx.vendorEarningEntry.updateMany({ where: { id: { in: ids }, payoutId: null }, data: { payoutId: payout.id } });
    if (linked.count !== ids.length) throw new Error("earning_entries_changed");

    return tx.invoice.findUnique({ where: { id: claimId }, include: { lines: true } });
  });
}

export class CommissionReviewError extends Error {
  constructor(code, status = 409) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

/**
 * Decizia Admin pentru o emitere incertă (NEEDS_REVIEW):
 *  - outcome "not_issued": Adminul a verificat în SmartBill că factura NU există -> NOT_SENT (reîncercare permisă);
 *  - outcome "issued": seria + numărul găsite în SmartBill; se citesc din SmartBill și se acceptă doar dacă
 *    factura există și totalul e egal cu cel rezervat. Altfel nimic nu se schimbă.
 */
export async function resolveCommissionInvoiceReview({
  db = prisma, invoiceId, outcome, series, number, clientVatCode = null, clientName = null, reference = null, periodConfirmed = false,
  adminId = null, getTotal = getSmartBillInvoiceTotal,
}) {
  const invoice = await db.invoice.findUnique({ where: { id: String(invoiceId) } });
  if (!invoice || invoice.type !== "COMMISSION" || invoice.direction !== "PLATFORM_TO_VENDOR") throw new CommissionReviewError("not_found", 404);
  if (!isCommissionClaim(invoice) || invoice.providerStatus !== COMMISSION_CLAIM.NEEDS_REVIEW) throw new CommissionReviewError("not_in_review");
  const at = new Date().toISOString();

  if (outcome === "not_issued") {
    const ok = await moveClaim(db, invoice, COMMISSION_CLAIM.NEEDS_REVIEW, COMMISSION_CLAIM.NOT_SENT, { at, by: adminId, lastError: null, note: "Confirmat de Admin: factura nu există în SmartBill" });
    if (!ok) throw new CommissionReviewError("claim_changed");
    return { status: COMMISSION_CLAIM.NOT_SENT };
  }
  if (outcome !== "issued") throw new CommissionReviewError("invalid_outcome", 400);

  const seriesName = String(series || "").trim();
  const num = String(number || "").trim();
  if (!seriesName || !num) throw new CommissionReviewError("series_number_required", 400);
  const expected = invoice.meta?.issuance?.expected || {};
  // EMITENT: seria trebuie să fie cea a facturilor Artfest de comision; citirea de mai jos se face pe CIF-ul Artfest
  const expectedSeries = expected.series || process.env.SMARTBILL_SERIES || null;
  if (expectedSeries && seriesName !== expectedSeries) throw new CommissionReviewError("smartbill_series_mismatch");
  // IDENTIFICATORI: aceeași factură SmartBill nu poate fi asociată a doua oară
  const linked = await db.invoice.findFirst({ where: { provider: "SMARTBILL", providerSeries: seriesName, providerNumber: num, NOT: { id: invoice.id } }, select: { id: true } });
  if (linked) throw new CommissionReviewError("smartbill_invoice_already_linked");
  // BENEFICIAR: confirmat de Admin de pe factură (API-ul SmartBill nu întoarce clientul)
  const norm = (v) => String(v || "").toUpperCase().replace(/^RO/, "").replace(/[^A-Z0-9]/g, "");
  if (expected.clientVatCode) {
    if (norm(clientVatCode) !== norm(expected.clientVatCode)) throw new CommissionReviewError("client_vat_code_mismatch");
  } else if (norm(clientName) !== norm(expected.clientName || invoice.clientName)) {
    throw new CommissionReviewError("client_name_mismatch");
  }
  // PERIOADA + REFERINȚA: textul de pe factură (Observații) trebuie să conțină referința rezervării;
  // rezervările mai vechi (fără referință pe factură) cer confirmarea explicită a perioadei
  if (invoice.meta?.issuance?.expected) {
    if (!String(reference || "").includes(invoice.id)) throw new CommissionReviewError("reference_mismatch");
  } else if (periodConfirmed !== true) {
    throw new CommissionReviewError("period_confirmation_required", 400);
  }
  let total;
  try {
    total = await getTotal({ seriesName, number: num });
  } catch {
    throw new CommissionReviewError("smartbill_unavailable", 503); // nu putem confirma: nu schimbăm nimic
  }
  if (total == null) throw new CommissionReviewError("smartbill_invoice_not_found");
  if (Math.round(Number(total) * 100) !== Math.round(Number(invoice.totalGross) * 100)) throw new CommissionReviewError("smartbill_total_mismatch");

  // entry-urile rezervate atunci: aceeași perioadă, încă nelegate (aceeași selecție ca la emitere)
  const vendor = await db.vendor.findUnique({
    where: { id: invoice.vendorId },
    include: {
      earningEntries: {
        where: { payoutId: null, type: { in: EARNING_ENTRY_TYPES }, occurredAt: { gte: invoice.periodFrom, lt: invoice.periodTo } },
      },
    },
  });
  const carried = await loadCarriedCreditEntries({ vendorId: vendor.id, periodFrom: invoice.periodFrom, currency: invoice.currency });
  vendor.earningEntries = [...carried, ...vendor.earningEntries];
  const commissionNet = money2(vendor.earningEntries.reduce((sum, e) => sum + Number(e.commissionNet || 0), 0));
  if (Math.round(commissionNet * 100) !== Math.round(Number(invoice.totalNet) * 100)) throw new CommissionReviewError("entries_changed");

  const vatRate = Number(invoice.totalNet) > 0 ? money2((Number(invoice.totalVat) / Number(invoice.totalNet)) * 100) : 0;
  return finalizeCommissionInvoice({
    db,
    claimId: invoice.id,
    vendor,
    periodFrom: invoice.periodFrom,
    periodTo: invoice.periodTo,
    totals: { commissionNet, totalVat: Number(invoice.totalVat), totalGross: Number(invoice.totalGross), currency: invoice.currency, vatRate, issueDate: invoice.issueDate },
    description: `Comision platformă ArtFest pentru ${vendor.earningEntries.length} tranzacții`,
    clientName: invoice.clientName,
    providerSeries: seriesName,
    providerNumber: num,
    providerPayload: { confirmedByAdmin: adminId, total },
    fromState: COMMISSION_CLAIM.NEEDS_REVIEW,
    note: "Confirmată de Admin după verificare în SmartBill",
  });
}

/** Emiterile de comision care așteaptă o decizie (Admin). */
export async function listCommissionReviews({ db = prisma } = {}) {
  const rows = await db.invoice.findMany({
    where: { type: "COMMISSION", direction: "PLATFORM_TO_VENDOR", status: "DRAFT", providerStatus: { in: CLAIM_STATES } },
    include: { vendor: { select: { id: true, displayName: true } } },
    orderBy: { createdAt: "asc" },
    take: 200,
  });
  return rows.map((r) => ({
    id: r.id,
    vendor: r.vendor,
    state: r.providerStatus,
    periodFrom: r.periodFrom,
    periodTo: r.periodTo,
    totalGross: Number(r.totalGross),
    currency: r.currency,
    lastError: r.meta?.issuance?.lastError || null,
    expected: r.meta?.issuance?.expected || null,
    hasReference: Boolean(r.meta?.issuance?.expected),
    updatedAt: r.updatedAt,
  }));
}
