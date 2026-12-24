// src/services/invoicing/vendorInvoicing.js
//
// Facturarea FURNIZORULUI către client, comună pentru marketplace, domeniul propriu și comenzile manuale
// (orice comandă a furnizorului, aceeași factură VENDOR_TO_CLIENT ca în services/vendorClientInvoices.js).
//
//  - EXTERNAL (toate planurile): furnizorul încarcă PDF-ul emis în programul lui + seria, numărul, data, totalul.
//  - OBLIO (Pro / Business): emitere MANUALĂ din ciorna facturii, prin contul Oblio al furnizorului.
//  - Downgrade: documentele existente rămân descărcabile; doar emiterea prin integrare se oprește.
//  - Emitere automată: NU există. Trimitere în SPV / ANAF: NU există.
//
// Protecții: o factură emisă nu se înlocuiește; emiterea Oblio se rezervă pe rândul ciornei
// (providerStatus ISSUING) cu o idempotencyKey stabilă, reluată identic la reîncercare; ciorna nu se mai poate
// modifica cât timp emiterea e în curs sau incertă; documentele stau DOAR în bucketul privat.

import crypto from "node:crypto";
import { prisma as defaultPrisma } from "../../db.js";
import { getEffectivePlan, planRights } from "../effectivePlan.js";
import { lockVendorNumbering } from "../vendorClientInvoices.js";
import { providerOf } from "./providers.js";
import { isInvoicingEncryptionConfigured, maskAccount, openInvoicingCredentials, sealInvoicingCredentials } from "./credentials.js";
import { buildOblioInvoicePayload, createOblioClient, OblioError } from "./oblioClient.js";
import { getInvoicePdf, newDocumentKey, putInvoicePdf, validateInvoicePdf } from "./privateDocuments.js";

export class VendorInvoicingError extends Error {
  constructor(code, status = 409, message = null) {
    super(message || code);
    this.code = code;
    this.status = status;
    this.userMessage = message;
  }
}

export const ISSUE_STATE = Object.freeze({ ISSUING: "ISSUING", NOT_SENT: "NOT_SENT", UNCERTAIN: "UNCERTAIN", NEEDS_REVIEW: "NEEDS_REVIEW", ISSUED: "ISSUED" });
export const LOCKED_DRAFT_STATES = [ISSUE_STATE.ISSUING, ISSUE_STATE.UNCERTAIN, ISSUE_STATE.NEEDS_REVIEW];
const ISSUING_TIMEOUT_MS = 5 * 60 * 1000;
const LOCK_TX = { maxWait: 10_000, timeout: 30_000 };

const defaultOblio = (credentials) => createOblioClient({ email: credentials.email, secret: credentials.secret });

/* =========================================================
   Drepturi (abonament)
========================================================= */

/** Încărcarea și descărcarea: toate planurile. Integrări API: doar planurile plătite (Pro / Business). */
export async function invoicingRights({ db = defaultPrisma, vendorId, resolvePlan = getEffectivePlan }) {
  const rights = planRights(await resolvePlan(vendorId, { db }));
  return { planCode: rights.planCode, canUpload: true, canDownload: true, canUseIntegrations: rights.isPaidPlan === true };
}

async function requireIntegrations(db, vendorId, resolvePlan) {
  const rights = await invoicingRights({ db, vendorId, resolvePlan });
  if (!rights.canUseIntegrations) {
    throw new VendorInvoicingError("integrations_require_paid_plan", 403, "Integrările cu programele de facturare sunt disponibile pentru abonamentele Pro și Business.");
  }
  return rights;
}

/* =========================================================
   Setări (Setări -> Facturare)
========================================================= */

export function publicSettings(settings) {
  const provider = settings?.provider || "EXTERNAL";
  return {
    provider,
    mode: settings?.mode || "MANUAL",
    status: settings?.status || "NOT_CONNECTED",
    account: settings?.accountLabel || null,
    company: settings?.companyCif ? { cif: settings.companyCif, name: settings.companyName || null } : null,
    seriesName: settings?.seriesName || null,
    lastCheckedAt: settings?.lastCheckedAt || null,
    lastError: settings?.lastError || null,
    connected: settings?.status === "CONNECTED" && Boolean(settings?.credentialsCipher),
  };
}

export const loadSettings = (db, vendorId) => db.vendorInvoicingSettings.findUnique({ where: { vendorId: String(vendorId) } });

/** Programul folosit. EXTERNAL oricând; un program cu API doar dacă e implementat și planul îl permite. */
export async function selectProvider({ db = defaultPrisma, vendorId, provider, resolvePlan = getEffectivePlan }) {
  const p = providerOf(provider);
  if (!p) throw new VendorInvoicingError("invalid_provider", 400);
  if (!p.implemented) throw new VendorInvoicingError("provider_not_available_yet", 409, `${p.label} va fi disponibil ulterior. Până atunci poți încărca facturile emise în program.`);
  if (p.requiresPaidPlan) await requireIntegrations(db, vendorId, resolvePlan);
  const current = await loadSettings(db, vendorId);
  const changed = current && current.provider !== p.code;
  const saved = await db.vendorInvoicingSettings.upsert({
    where: { vendorId: String(vendorId) },
    create: { vendorId: String(vendorId), provider: p.code },
    // alt program: conexiunea veche se șterge (credențialele sunt legate de program)
    update: changed
      ? { provider: p.code, status: "NOT_CONNECTED", credentialsCipher: null, credentialsKeyVersion: null, accountLabel: null, companyCif: null, companyName: null, seriesName: null, lastError: null, connectedAt: null }
      : { provider: p.code },
  });
  return publicSettings(saved);
}

async function oblioFor(db, vendorId, { oblioFactory = defaultOblio, env = process.env } = {}) {
  const settings = await loadSettings(db, vendorId);
  if (!settings || settings.provider !== "OBLIO" || !settings.credentialsCipher) throw new VendorInvoicingError("oblio_not_connected", 409, "Contul Oblio nu este conectat.");
  let credentials;
  try {
    credentials = openInvoicingCredentials(settings, env);
  } catch {
    throw new VendorInvoicingError("oblio_credentials_unreadable", 409, "Conexiunea Oblio trebuie refăcută.");
  }
  return { settings, client: oblioFactory(credentials) };
}

const oblioMessage = (error) =>
  error?.outcome === "auth" ? "Datele de conectare Oblio nu sunt valide." : error?.outcome === "not_sent" ? "Oblio nu răspunde momentan. Încearcă din nou." : error?.message || "Eroare Oblio";

/** Conectare: credențialele se verifică la Oblio ÎNAINTE de salvare; se salvează doar criptat. */
export async function connectOblio({ db = defaultPrisma, vendorId, email, secret, oblioFactory = defaultOblio, resolvePlan = getEffectivePlan, env = process.env, now = new Date() }) {
  await requireIntegrations(db, vendorId, resolvePlan);
  if (!isInvoicingEncryptionConfigured(env)) throw new VendorInvoicingError("invoicing_encryption_not_configured", 503, "Conectarea programelor de facturare nu este încă disponibilă.");
  const cleanEmail = String(email || "").trim();
  const cleanSecret = String(secret || "").trim();
  if (!cleanEmail || !cleanSecret) throw new VendorInvoicingError("oblio_credentials_required", 400, "Completează emailul contului Oblio și cheia API.");
  let companies;
  try {
    companies = await oblioFactory({ email: cleanEmail, secret: cleanSecret }).listCompanies();
  } catch (error) {
    if (error instanceof OblioError) throw new VendorInvoicingError(`oblio_${error.outcome}`, error.outcome === "auth" ? 400 : 503, oblioMessage(error));
    throw error;
  }
  const sealed = sealInvoicingCredentials({ vendorId: String(vendorId), provider: "OBLIO" }, { email: cleanEmail, secret: cleanSecret }, env);
  const data = { provider: "OBLIO", status: "CONNECTED", ...sealed, accountLabel: maskAccount(cleanEmail), lastCheckedAt: now, lastError: null, connectedAt: now, companyCif: null, companyName: null, seriesName: null };
  const saved = await db.vendorInvoicingSettings.upsert({ where: { vendorId: String(vendorId) }, create: { vendorId: String(vendorId), ...data }, update: data });
  return { settings: publicSettings(saved), companies };
}

/** Verificarea conexiunii (citire). O indisponibilitate Oblio nu marchează conexiunea invalidă. */
export async function verifyOblio({ db = defaultPrisma, vendorId, oblioFactory = defaultOblio, env = process.env, now = new Date() }) {
  const { client } = await oblioFor(db, vendorId, { oblioFactory, env });
  try {
    const companies = await client.listCompanies();
    const saved = await db.vendorInvoicingSettings.update({ where: { vendorId: String(vendorId) }, data: { status: "CONNECTED", lastCheckedAt: now, lastError: null } });
    return { settings: publicSettings(saved), companies };
  } catch (error) {
    if (!(error instanceof OblioError)) throw error;
    const data = error.outcome === "auth" ? { status: "INVALID", lastCheckedAt: now, lastError: oblioMessage(error) } : { lastCheckedAt: now, lastError: oblioMessage(error) };
    const saved = await db.vendorInvoicingSettings.update({ where: { vendorId: String(vendorId) }, data });
    return { settings: publicSettings(saved), companies: null, error: { code: `oblio_${error.outcome}`, message: oblioMessage(error) } };
  }
}

export async function listOblioSeries({ db = defaultPrisma, vendorId, cif, oblioFactory = defaultOblio, env = process.env }) {
  const { client } = await oblioFor(db, vendorId, { oblioFactory, env });
  const companies = await client.listCompanies();
  if (!companies.some((c) => c.cif === String(cif))) throw new VendorInvoicingError("oblio_company_not_found", 404, "Firma nu aparține contului Oblio conectat.");
  return (await client.listSeries(String(cif))).filter((s) => s.type === "Factura");
}

/** Firma și seria: verificate în contul Oblio, nu acceptate din formular. */
export async function selectOblioCompany({ db = defaultPrisma, vendorId, cif, seriesName, oblioFactory = defaultOblio, resolvePlan = getEffectivePlan, env = process.env }) {
  await requireIntegrations(db, vendorId, resolvePlan);
  const { client } = await oblioFor(db, vendorId, { oblioFactory, env });
  const company = (await client.listCompanies()).find((c) => c.cif === String(cif));
  if (!company) throw new VendorInvoicingError("oblio_company_not_found", 404, "Firma nu aparține contului Oblio conectat.");
  const series = (await client.listSeries(company.cif)).find((s) => s.type === "Factura" && s.name === String(seriesName));
  if (!series) throw new VendorInvoicingError("oblio_series_not_found", 404, "Seria de facturi nu există în Oblio pentru această firmă.");
  const saved = await db.vendorInvoicingSettings.update({
    where: { vendorId: String(vendorId) },
    data: { companyCif: company.cif, companyName: company.name, seriesName: series.name },
  });
  return publicSettings(saved);
}

/** Deconectare: credențialele se șterg; facturile și documentele existente rămân. */
export async function disconnectProvider({ db = defaultPrisma, vendorId }) {
  const saved = await db.vendorInvoicingSettings.upsert({
    where: { vendorId: String(vendorId) },
    create: { vendorId: String(vendorId) },
    update: { status: "NOT_CONNECTED", credentialsCipher: null, credentialsKeyVersion: null, accountLabel: null, lastError: null },
  });
  return publicSettings(saved);
}

/* =========================================================
   Factura emisă în alt program (încărcare PDF) - toate planurile
========================================================= */

const toCents = (v) => {
  const n = Number(String(v ?? "").replace(",", "."));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
};

/**
 * Asociază comenzii factura emisă de furnizor în alt program. O singură factură emisă pe comandă și furnizor:
 * o factură deja emisă NU se înlocuiește (corecția se face prin storno, în programul furnizorului).
 */
export async function uploadExternalInvoice({ db = defaultPrisma, vendorId, order, file, series, number, issueDate, total, actorId = null, storage = { put: putInvoicePdf }, now = new Date() }) {
  const cleanNumber = String(number || "").trim().slice(0, 64);
  const cleanSeries = String(series || "").trim().slice(0, 16);
  const date = new Date(String(issueDate || ""));
  const totalCents = toCents(total);
  if (!cleanNumber) throw new VendorInvoicingError("invoice_number_required", 400, "Completează numărul facturii.");
  if (Number.isNaN(date.getTime())) throw new VendorInvoicingError("invoice_date_required", 400, "Completează data facturii.");
  if (totalCents == null) throw new VendorInvoicingError("invoice_total_required", 400, "Completează totalul facturii.");
  validateInvoicePdf(file?.buffer);

  // verificări înainte de încărcare (nu urcăm fișiere pentru o cerere refuzată)
  const existing = await db.invoice.findFirst({ where: { vendorId, orderId: order.id, direction: "VENDOR_TO_CLIENT" }, orderBy: { createdAt: "asc" } });
  if (existing && existing.status !== "DRAFT") throw new VendorInvoicingError("invoice_already_issued", 409, "Comanda are deja o factură emisă. Pentru corecții emite storno în programul tău.");
  if (existing && LOCKED_DRAFT_STATES.includes(existing.providerStatus)) throw new VendorInvoicingError("invoice_issue_in_progress", 409, "Emiterea prin program este în curs pentru această comandă.");

  const document = await storage.put({ key: newDocumentKey({ vendorId, invoiceId: `order-${order.id}` }), buffer: file.buffer });

  return db.$transaction(async (tx) => {
    await lockVendorNumbering(tx, vendorId);
    const current = await tx.invoice.findFirst({ where: { vendorId, orderId: order.id, direction: "VENDOR_TO_CLIENT" }, orderBy: { createdAt: "asc" } });
    if (current && current.status !== "DRAFT") throw new VendorInvoicingError("invoice_already_issued", 409, "Comanda are deja o factură emisă.");
    const taken = await tx.invoice.findFirst({ where: { vendorId, number: cleanNumber, ...(current ? { NOT: { id: current.id } } : {}) }, select: { id: true } });
    if (taken) throw new VendorInvoicingError("invoice_number_taken", 409, "Există deja o factură cu acest număr.");

    const meta = {
      ...(current?.meta && typeof current.meta === "object" ? current.meta : {}),
      document: { ...document, fileName: String(file.originalname || "factura.pdf").slice(0, 160), uploadedAt: now.toISOString(), uploadedBy: actorId },
      totals: "declared_gross", // doar totalul declarat de furnizor; TVA-ul e în documentul încărcat
      requestedNumber: undefined,
    };
    const data = {
      direction: "VENDOR_TO_CLIENT",
      type: "OTHER",
      series: cleanSeries || null,
      number: cleanNumber,
      issueDate: date,
      dueDate: date,
      currency: order.currency || "RON",
      totalNet: totalCents / 100,
      totalVat: 0,
      totalGross: totalCents / 100,
      status: order.status === "PAID" || order.status === "FULFILLED" ? "PAID" : "UNPAID",
      provider: "EXTERNAL",
      providerSeries: cleanSeries || null,
      providerNumber: cleanNumber,
      providerStatus: "UPLOADED",
      providerSyncedAt: now,
      clientName: current?.clientName || null,
      meta,
    };
    if (current) {
      const { count } = await tx.invoice.updateMany({ where: { id: current.id, status: "DRAFT" }, data });
      if (count !== 1) throw new VendorInvoicingError("invoice_already_issued", 409);
      return tx.invoice.findUnique({ where: { id: current.id } });
    }
    return tx.invoice.create({ data: { ...data, vendorId, orderId: order.id } });
  }, LOCK_TX);
}

/* =========================================================
   Emitere MANUALĂ prin Oblio, din ciorna facturii
========================================================= */

const issuanceMeta = (meta, entry) => {
  const base = meta && typeof meta === "object" ? meta : {};
  const history = Array.isArray(base.issuance?.history) ? base.issuance.history : [];
  return { ...base, issuance: { ...(base.issuance || {}), ...entry, history: [...history, { ...entry, at: entry.at || new Date().toISOString() }].slice(-30) } };
};

async function moveIssue(db, invoice, from, data, entry) {
  const fresh = await db.invoice.findUnique({ where: { id: invoice.id }, select: { meta: true } });
  const { count } = await db.invoice.updateMany({ where: { id: invoice.id, status: "DRAFT", providerStatus: from }, data: { ...data, meta: issuanceMeta(fresh?.meta, entry) } });
  return count === 1;
}

/**
 * Emite ciorna comenzii prin contul Oblio al furnizorului (o acțiune a furnizorului, niciodată automat).
 * Rezultat: { status: "ISSUED" | "NOT_SENT" | "UNCERTAIN" | "IN_PROGRESS" | "NEEDS_REVIEW", invoice?, message? }.
 */
export async function issueWithOblio({ db = defaultPrisma, vendorId, order, oblioFactory = defaultOblio, resolvePlan = getEffectivePlan, storage = { put: putInvoicePdf }, env = process.env, now = new Date() }) {
  await requireIntegrations(db, vendorId, resolvePlan);
  const { settings, client } = await oblioFor(db, vendorId, { oblioFactory, env });
  if (!settings.companyCif || !settings.seriesName) throw new VendorInvoicingError("oblio_company_not_selected", 409, "Alege firma și seria de facturi în Setări → Facturare.");

  const draft = await db.invoice.findFirst({ where: { vendorId, orderId: order.id, direction: "VENDOR_TO_CLIENT" }, orderBy: { createdAt: "asc" }, include: { lines: true } });
  if (!draft) throw new VendorInvoicingError("invoice_draft_required", 409, "Salvează mai întâi ciorna facturii.");
  if (draft.status !== "DRAFT") throw new VendorInvoicingError("invoice_already_issued", 409, "Factura pentru această comandă a fost deja emisă.");
  if (!draft.lines.length) throw new VendorInvoicingError("invoice_draft_empty", 409, "Ciorna nu are produse.");

  // 1. rezervarea (aceeași cheie de idempotență la fiecare reîncercare)
  const idempotencyKey = draft.meta?.issuance?.idempotencyKey || `artfest-${draft.id}`;
  const at = now.toISOString();
  if (draft.providerStatus === ISSUE_STATE.ISSUING) {
    const startedAt = new Date(draft.meta?.issuance?.startedAt || draft.updatedAt);
    if (now.getTime() - startedAt.getTime() < ISSUING_TIMEOUT_MS) return { status: "IN_PROGRESS" };
    // întrerupt: nu știm dacă există -> reluarea cu aceeași cheie e protejată de Oblio
    await moveIssue(db, draft, ISSUE_STATE.ISSUING, { providerStatus: ISSUE_STATE.UNCERTAIN }, { state: ISSUE_STATE.UNCERTAIN, at, lastError: "Emiterea a fost întreruptă." });
    draft.providerStatus = ISSUE_STATE.UNCERTAIN;
  }
  if (draft.providerStatus === ISSUE_STATE.NEEDS_REVIEW) return { status: "NEEDS_REVIEW", message: draft.meta?.issuance?.lastError || null };
  const from = draft.providerStatus ?? null;
  const claimed = await db.invoice.updateMany({
    where: { id: draft.id, status: "DRAFT", providerStatus: from },
    data: {
      provider: "OBLIO",
      providerStatus: ISSUE_STATE.ISSUING,
      providerSyncedAt: now,
      meta: issuanceMeta(draft.meta, { state: ISSUE_STATE.ISSUING, at, startedAt: at, idempotencyKey, cif: settings.companyCif, seriesName: settings.seriesName, attempts: Number(draft.meta?.issuance?.attempts || 0) + 1 }),
    },
  });
  if (claimed.count !== 1) return { status: "IN_PROGRESS" };

  // 2. emiterea
  let result;
  try {
    const vatRates = await client.listVatRates(settings.companyCif);
    result = await client.createInvoice(buildOblioInvoicePayload({ cif: settings.companyCif, seriesName: settings.seriesName, invoice: draft, vatRates, idempotencyKey }));
  } catch (error) {
    if (!(error instanceof OblioError)) {
      await moveIssue(db, draft, ISSUE_STATE.ISSUING, { providerStatus: ISSUE_STATE.UNCERTAIN }, { state: ISSUE_STATE.UNCERTAIN, at: new Date().toISOString(), lastError: "Eroare internă la emitere." });
      throw error;
    }
    const uncertain = error.outcome === "unknown";
    const state = uncertain ? ISSUE_STATE.UNCERTAIN : ISSUE_STATE.NOT_SENT;
    const message = error.code === "vat_rate_not_in_oblio" ? error.message : oblioMessage(error);
    await moveIssue(db, draft, ISSUE_STATE.ISSUING, { providerStatus: state, ...(uncertain ? {} : { provider: "LOCAL" }) }, { state, at: new Date().toISOString(), lastError: message, outcome: error.outcome });
    return { status: state, message };
  }

  // 3. factura emisă -> definitivă la noi
  let issued;
  try {
    issued = await db.$transaction(async (tx) => {
      await lockVendorNumbering(tx, vendorId);
      const taken = await tx.invoice.findFirst({ where: { vendorId, number: result.number, NOT: { id: draft.id } }, select: { id: true } });
      if (taken) throw new Error(`numărul ${result.number} este deja folosit de altă factură a furnizorului`);
      const fresh = await tx.invoice.findUnique({ where: { id: draft.id }, select: { meta: true } });
      const { count } = await tx.invoice.updateMany({
        where: { id: draft.id, status: "DRAFT", providerStatus: ISSUE_STATE.ISSUING },
        data: {
          series: result.seriesName,
          number: result.number,
          status: order.status === "PAID" || order.status === "FULFILLED" ? "PAID" : "UNPAID",
          provider: "OBLIO",
          providerSeries: result.seriesName,
          providerNumber: result.number,
          providerStatus: ISSUE_STATE.ISSUED,
          providerPayload: { cif: settings.companyCif, link: result.link }, // linkul Oblio rămâne doar pe server
          providerSyncedAt: new Date(),
          meta: { ...issuanceMeta(fresh?.meta, { state: ISSUE_STATE.ISSUED, at: new Date().toISOString(), seriesName: result.seriesName, number: result.number }), requestedNumber: undefined, issuedAt: new Date().toISOString() },
        },
      });
      if (count !== 1) throw new Error("ciorna s-a modificat în timpul emiterii");
      return tx.invoice.findUnique({ where: { id: draft.id } });
    }, LOCK_TX);
  } catch (error) {
    const lastError = `Factura ${result.seriesName} ${result.number} a fost emisă în Oblio, dar nu a putut fi salvată: ${error?.message}`;
    await moveIssue(db, draft, ISSUE_STATE.ISSUING, { providerStatus: ISSUE_STATE.NEEDS_REVIEW, providerPayload: { cif: settings.companyCif, ...result } }, { state: ISSUE_STATE.NEEDS_REVIEW, at: new Date().toISOString(), lastError });
    return { status: "NEEDS_REVIEW", message: lastError };
  }

  // 4. PDF-ul în stocarea privată (opțional acum; se reia la prima descărcare)
  issued = await storeOblioPdf({ db, invoice: issued, client, storage }).catch(() => issued);
  return { status: "ISSUED", invoice: issued };
}

async function storeOblioPdf({ db, invoice, client, storage = { put: putInvoicePdf } }) {
  const link = invoice.providerPayload?.link;
  if (!link) return invoice;
  const buffer = await client.downloadPdf(link);
  const document = await storage.put({ key: newDocumentKey({ vendorId: invoice.vendorId, invoiceId: invoice.id }), buffer });
  const meta = { ...(invoice.meta || {}), document: { ...document, fileName: `Factura-${invoice.series}-${invoice.number}.pdf`, uploadedAt: new Date().toISOString(), source: "OBLIO" } };
  return db.invoice.update({ where: { id: invoice.id }, data: { meta } });
}

/** Starea documentului în Oblio (inclusiv e-Factura) - doar citire; transmiterea la ANAF NU e implementată. */
export async function refreshOblioStatus({ db = defaultPrisma, vendorId, invoiceId, oblioFactory = defaultOblio, env = process.env, now = new Date() }) {
  const invoice = await db.invoice.findFirst({ where: { id: String(invoiceId), vendorId, provider: "OBLIO", providerStatus: ISSUE_STATE.ISSUED } });
  if (!invoice) throw new VendorInvoicingError("invoice_not_found", 404);
  const { client } = await oblioFor(db, vendorId, { oblioFactory, env });
  let doc;
  try {
    doc = await client.findInvoice({ cif: invoice.providerPayload?.cif, seriesName: invoice.providerSeries, number: invoice.providerNumber });
  } catch (error) {
    if (!(error instanceof OblioError)) throw error;
    // Oblio indisponibil: păstrăm ultima stare confirmată
    return { unavailable: true, efactura: invoice.meta?.efactura || null, message: oblioMessage(error) };
  }
  if (!doc) return { found: false, efactura: invoice.meta?.efactura || null };
  const efactura = doc.einvoice ? { ...doc.einvoice, checkedAt: now.toISOString() } : null;
  await db.invoice.update({ where: { id: invoice.id }, data: { meta: { ...(invoice.meta || {}), efactura, providerCanceled: doc.canceled } } });
  return { found: true, efactura, canceled: doc.canceled };
}

/* =========================================================
   Documentul (descărcare autorizată de apelant)
========================================================= */

/**
 * PDF-ul facturii: documentul din stocarea privată, dacă există (încărcat / Oblio). Pentru Oblio fără PDF salvat,
 * se descarcă acum de la Oblio și se păstrează. null = factură generată de Artfest (se randează din linii).
 */
export async function invoiceDocumentBuffer({ db = defaultPrisma, invoice, storage = { get: getInvoicePdf, put: putInvoicePdf }, oblioFactory = defaultOblio, env = process.env }) {
  const key = invoice?.meta?.document?.key;
  if (key) return storage.get({ key });
  if (invoice?.provider === "OBLIO" && invoice.providerStatus === ISSUE_STATE.ISSUED && invoice.providerPayload?.link) {
    const { client } = await oblioFor(db, invoice.vendorId, { oblioFactory, env }).catch(() => ({}));
    if (!client) return null;
    const stored = await storeOblioPdf({ db, invoice, client, storage });
    return stored.meta?.document?.key ? storage.get({ key: stored.meta.document.key }) : null;
  }
  return null;
}

export const randomRequestId = () => crypto.randomBytes(8).toString("hex");
