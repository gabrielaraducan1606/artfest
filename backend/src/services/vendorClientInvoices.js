// src/services/vendorClientInvoices.js
//
// Facturile furnizorului către client (Invoice direction VENDOR_TO_CLIENT), emise din panoul furnizorului pentru
// orice comandă a lui: marketplace, domeniu propriu, comandă manuală. Documentul e generat de Artfest (PDF din
// datele furnizorului); NU se trimite către SmartBill sau ANAF (emiterea fiscală automată nu e activă).
//
// Reguli (2026-12-21):
//  - CIORNA (status DRAFT) se poate modifica oricând; numărul definitiv se dă abia la emitere;
//  - o factură EMISĂ (orice alt status, inclusiv toate facturile istorice) nu se mai rescrie: 409;
//  - numerotarea automată e serializată per furnizor (lock tranzacțional) și continuă de la cel mai mare număr
//    existent cu același prefix - documentele existente nu se renumerotează;
//  - un număr introdus manual nu poate repeta un număr existent al aceluiași furnizor.

import { prisma as defaultPrisma } from "../db.js";

export class VendorClientInvoiceError extends Error {
  constructor(code, status = 409, message = null) {
    super(message || code);
    this.code = code;
    this.status = status;
    this.userMessage = message;
  }
}

export const DRAFT_NUMBER_PREFIX = "CIORNA-";
export const isIssued = (invoice) => Boolean(invoice) && invoice.status !== "DRAFT";
const LOCK_TX = { maxWait: 10_000, timeout: 30_000 };

/** Prefixul numerotării automate existente (neschimbat): AF-<an>-NNNNN. */
export const autoNumberPrefix = (now = new Date()) => `AF-${now.getFullYear()}-`;

/** Următorul număr după cel mai mare număr existent cu prefixul anului (pur). */
export function nextNumberFrom(numbers = [], prefix) {
  let max = 0;
  for (const n of numbers) {
    if (typeof n !== "string" || !n.startsWith(prefix)) continue;
    const tail = n.slice(prefix.length);
    if (!/^\d+$/.test(tail)) continue;
    max = Math.max(max, Number.parseInt(tail, 10));
  }
  return `${prefix}${String(max + 1).padStart(5, "0")}`;
}

export async function lockVendorNumbering(tx, vendorId) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`vendor-client-invoice:${vendorId}`}))`;
}

/** Totaluri din liniile trimise (aceeași formulă ca până acum). */
export function computeTotals(lines = []) {
  let totalNet = 0;
  let totalVat = 0;
  const linesCreate = lines.map((ln) => {
    const qty = Number(ln.qty || 0);
    const unitNet = Number(ln.unitPrice || 0);
    const vatRate = Number(ln.vatRate || 0);
    const base = qty * unitNet;
    const vat = (base * vatRate) / 100;
    totalNet += base;
    totalVat += vat;
    return { description: ln.description, quantity: qty, unitNet, vatRate, totalNet: base, totalVat: vat, totalGross: base + vat };
  });
  return { totalNet, totalVat, totalGross: totalNet + totalVat, linesCreate };
}

/**
 * Salvează ciorna sau emite factura furnizorului pentru o comandă.
 * @param {"draft"|"issue"} action
 * @returns {Promise<{ invoice, issued: boolean }>}
 */
export async function saveVendorClientInvoice({ db = defaultPrisma, vendorId, order, input, action = "issue", now = new Date(), mapLine = (l) => l }) {
  if (!["draft", "issue"].includes(action)) throw new VendorClientInvoiceError("invalid_action", 400);
  const { totalNet, totalVat, totalGross, linesCreate } = computeTotals(input.lines);
  const issueDate = new Date(input.issueDate);
  const dueDate = input.dueDate ? new Date(input.dueDate) : issueDate;
  const requestedNumber = String(input.number || "").trim();

  return db.$transaction(async (tx) => {
    await lockVendorNumbering(tx, vendorId);
    const existing = await tx.invoice.findFirst({
      where: { vendorId, orderId: order.id, direction: "VENDOR_TO_CLIENT" },
      orderBy: { createdAt: "asc" },
    });
    if (isIssued(existing)) {
      throw new VendorClientInvoiceError(
        "invoice_already_issued",
        409,
        "Factura pentru această comandă a fost deja emisă și nu mai poate fi modificată."
      );
    }
    // emitere prin programul de facturare în curs / incertă: ciorna trimisă nu se mai schimbă
    if (["ISSUING", "UNCERTAIN", "NEEDS_REVIEW"].includes(existing?.providerStatus)) {
      throw new VendorClientInvoiceError(
        "invoice_issue_in_progress",
        409,
        "Factura este în curs de emitere prin programul de facturare. Verifică starea emiterii înainte de modificări."
      );
    }

    let number;
    let status;
    if (action === "draft") {
      number = existing?.number || `${DRAFT_NUMBER_PREFIX}${order.id}`;
      status = "DRAFT";
    } else {
      if (requestedNumber) {
        if (requestedNumber.startsWith(DRAFT_NUMBER_PREFIX)) throw new VendorClientInvoiceError("invoice_number_invalid", 400, "Numărul facturii nu este valid.");
        const taken = await tx.invoice.findFirst({ where: { vendorId, number: requestedNumber, NOT: existing ? { id: existing.id } : undefined }, select: { id: true } });
        if (taken) throw new VendorClientInvoiceError("invoice_number_taken", 409, "Există deja o factură cu acest număr.");
        number = requestedNumber;
      } else {
        const prefix = autoNumberPrefix(now);
        const rows = await tx.invoice.findMany({
          where: { vendorId, direction: "VENDOR_TO_CLIENT", number: { startsWith: prefix } },
          select: { number: true },
        });
        number = nextNumberFrom(rows.map((r) => r.number), prefix);
      }
      status = order.status === "PAID" || order.status === "FULFILLED" ? "PAID" : "UNPAID";
    }

    const meta = {
      ...(existing?.meta && typeof existing.meta === "object" ? existing.meta : {}),
      ...(action === "draft" ? { requestedNumber: requestedNumber || null } : { issuedAt: now.toISOString(), requestedNumber: undefined }),
    };
    const data = {
      series: input.series || "FA",
      number,
      issueDate,
      dueDate,
      currency: input.currency || "RON",
      notes: input.notes || "",
      clientName: input.customer?.name || "",
      clientEmail: input.customer?.email || "",
      clientPhone: input.customer?.phone || "",
      clientAddress: input.customer?.address || "",
      totalNet,
      totalVat,
      totalGross,
      status,
      direction: "VENDOR_TO_CLIENT",
      type: "OTHER",
      periodFrom: null,
      periodTo: null,
      meta,
    };
    const lines = linesCreate.map(mapLine);

    let invoice;
    if (existing) {
      // doar o CIORNĂ ajunge aici; condiția pe status oprește o emitere concurentă
      const { count } = await tx.invoice.updateMany({ where: { id: existing.id, status: "DRAFT" }, data });
      if (count !== 1) throw new VendorClientInvoiceError("invoice_already_issued", 409, "Factura a fost emisă între timp.");
      await tx.invoiceLine.deleteMany({ where: { invoiceId: existing.id } });
      await tx.invoiceLine.createMany({ data: lines.map((l) => ({ ...l, invoiceId: existing.id })) });
      invoice = await tx.invoice.findUnique({ where: { id: existing.id }, include: { lines: true } });
    } else {
      invoice = await tx.invoice.create({ data: { ...data, vendorId, orderId: order.id, lines: { create: lines } }, include: { lines: true } });
    }
    return { invoice, issued: status !== "DRAFT" };
  }, LOCK_TX);
}

/* =========================================================
   Acces client (cont / fără cont): doar facturi EMISE, doar ale comenzii lui
========================================================= */

export const CLIENT_VISIBLE_INVOICE_WHERE = Object.freeze({ direction: "VENDOR_TO_CLIENT", status: { not: "DRAFT" } });

/** Factura emisă `invoiceId` a comenzii `orderId` (comanda e deja autorizată de apelant). */
export function findClientInvoice({ db = defaultPrisma, invoiceId, orderId }) {
  return db.invoice.findFirst({
    where: { id: String(invoiceId), orderId: String(orderId), ...CLIENT_VISIBLE_INVOICE_WHERE },
    include: { lines: true, vendor: { include: { billing: true } }, order: true },
  });
}

/** Lista minimă a facturilor emise pentru o comandă (fără date ale altor comenzi). */
export function listClientInvoicesForOrder({ db = defaultPrisma, orderId }) {
  return db.invoice.findMany({
    where: { orderId: String(orderId), ...CLIENT_VISIBLE_INVOICE_WHERE },
    select: { id: true, series: true, number: true, issueDate: true, totalGross: true, currency: true, vendorId: true },
    orderBy: { issueDate: "asc" },
  });
}

/**
 * PDF-ul facturii: documentul furnizorului din stocarea privată (încărcat / emis prin program), altfel cel generat
 * de Artfest din linii (același șablon ca pentru clienții cu cont). `documentOf` întoarce Buffer sau null.
 */
export async function sendClientInvoicePdf(res, invoice, { render, toPdf, documentOf = null }) {
  const stored = documentOf ? await documentOf(invoice) : null;
  const pdf = stored || (await toPdf(render({ invoice, billingProfile: invoice.vendor?.billing || null })));
  const fileName = `Factura-${invoice.series || "FA"}-${invoice.number || invoice.id}.pdf`.replace(/["\r\n]/g, "");
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${fileName}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.send(pdf);
}
