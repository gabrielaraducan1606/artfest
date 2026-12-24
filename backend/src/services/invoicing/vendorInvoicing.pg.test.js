// src/services/invoicing/vendorInvoicing.pg.test.js
//
// Facturarea furnizorului (încărcare PDF + Oblio) pe PostgreSQL REAL. Oblio și stocarea sunt SIMULATE:
// fără rețea, fără documente fiscale reale, fără R2.
//
// OPT-IN: INVOICE_PG_URL spre o bază LOCALĂ de test, cu migrația 20261221160000_vendor_invoicing_settings aplicată.
//   INVOICE_PG_URL=postgresql://postgres@127.0.0.1:55433/cod_test \
//   npm run test:backend:file -- src/services/invoicing/vendorInvoicing.pg.test.js

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto, { randomUUID } from "node:crypto";

const URL_ = process.env.INVOICE_PG_URL || "";
const safe = (() => {
  try {
    const u = new URL(URL_);
    return ["127.0.0.1", "localhost"].includes(u.hostname) && /test/i.test(u.pathname);
  } catch {
    return false;
  }
})();
Object.assign(process.env, {
  DATABASE_URL: safe ? URL_ : "postgresql://test:test@127.0.0.1:5/x",
  DIRECT_URL: safe ? URL_ : "postgresql://test:test@127.0.0.1:5/x",
  INTEGRATION_CREDENTIALS_KEY: crypto.randomBytes(32).toString("base64"),
});
const skip = safe ? false : "INVOICE_PG_URL lipsește sau nu e o bază locală de test";

let db, inv, vci, OblioError;
const PDF = Buffer.from("%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF");
const PAID = async () => ({ planCode: "pro", subscription: { id: "s" }, inGrace: false, plan: {} });
const BASIC = async () => ({ planCode: "basic", subscription: null, inGrace: false, plan: {} });

before(async () => {
  if (skip) return;
  const { PrismaClient } = await import("@prisma/client");
  db = new PrismaClient({ datasources: { db: { url: URL_ } } });
  inv = await import("./vendorInvoicing.js");
  vci = await import("../vendorClientInvoices.js");
  ({ OblioError } = await import("./oblioClient.js"));
});
after(async () => {
  if (skip) return;
  await Promise.all([db.$disconnect(), (await import("../../db.js")).prisma.$disconnect()]);
});

function memoryStorage() {
  const files = new Map();
  return {
    files,
    put: async ({ key, buffer }) => {
      files.set(key, buffer);
      return { key, bucket: "private", size: buffer.length, sha256: "x", mime: "application/pdf" };
    },
    get: async ({ key }) => files.get(key),
  };
}

async function setup(status = "PAID") {
  const user = await db.user.create({ data: { email: `vi-${randomUUID()}@example.com`, passwordHash: "x", firstName: "T", lastName: "T" } });
  const vendor = await db.vendor.create({ data: { userId: user.id, displayName: `Atelier ${randomUUID().slice(0, 6)}` } });
  const order = await db.order.create({ data: { orderNumber: `T-${randomUUID()}`, paymentMethod: "CARD", status, subtotal: 100, shippingTotal: 0, total: 100, shippingAddress: {} } });
  return { vendor, order };
}

/** Oblio simulat: firme, serii, cote TVA, emitere cu deduplicare pe idempotencyKey (comportamentul documentat). */
function fakeOblio({ failWith = null } = {}) {
  const issued = new Map();
  let counter = 52;
  const state = { calls: 0, failWith };
  const client = {
    listCompanies: async () => [{ cif: "RO1", name: "Atelier SRL", access: "admin" }],
    listSeries: async () => [{ type: "Factura", name: "FCT", next: "0053", isDefault: true }],
    listVatRates: async () => [{ name: "Scutit", percent: 0 }, { name: "Normala", percent: 21 }],
    createInvoice: async (payload) => {
      state.calls += 1;
      if (state.failWith) {
        const f = state.failWith;
        state.failWith = null;
        if (f === "unknown_after_create") {
          issued.set(payload.idempotencyKey, { seriesName: "FCT", number: String(++counter).padStart(4, "0"), link: "https://www.oblio.eu/utils/show_file/?id=9" });
          throw new OblioError("unknown", "timeout");
        }
        throw new OblioError(f, "eroare simulată");
      }
      if (!issued.has(payload.idempotencyKey)) {
        issued.set(payload.idempotencyKey, { seriesName: "FCT", number: String(++counter).padStart(4, "0"), link: "https://www.oblio.eu/utils/show_file/?id=9" });
      }
      state.lastPayload = payload;
      return issued.get(payload.idempotencyKey);
    },
    findInvoice: async ({ seriesName, number }) => ({ seriesName, number, canceled: false, einvoice: { code: 0, text: "In procesare", sent: false } }),
    downloadPdf: async () => PDF,
  };
  return { client, state, issued, factory: () => client };
}

async function connected(vendorId, oblio) {
  await inv.connectOblio({ db, vendorId, email: "a@firma.ro", secret: "cheie", oblioFactory: oblio.factory, resolvePlan: PAID });
  await inv.selectOblioCompany({ db, vendorId, cif: "RO1", seriesName: "FCT", oblioFactory: oblio.factory, resolvePlan: PAID });
}
const draftFor = (vendorId, order) =>
  vci.saveVendorClientInvoice({ db, vendorId, order, input: { issueDate: "2027-01-10", customer: { name: "Ana" }, lines: [{ description: "Cană", qty: 2, unitPrice: 50, vatRate: 0 }] }, action: "draft" });

test("drepturi: Basic -> încărcare da, integrări nu; programele neimplementate nu pot fi alese", { skip }, async () => {
  const { vendor } = await setup();
  assert.deepEqual(await inv.invoicingRights({ db, vendorId: vendor.id, resolvePlan: BASIC }), { planCode: "basic", canUpload: true, canDownload: true, canUseIntegrations: false });
  await assert.rejects(inv.selectProvider({ db, vendorId: vendor.id, provider: "OBLIO", resolvePlan: BASIC }), { code: "integrations_require_paid_plan" });
  await assert.rejects(inv.selectProvider({ db, vendorId: vendor.id, provider: "FGO", resolvePlan: PAID }), { code: "provider_not_available_yet" });
  assert.equal((await inv.selectProvider({ db, vendorId: vendor.id, provider: "EXTERNAL", resolvePlan: BASIC })).provider, "EXTERNAL");
  await assert.rejects(inv.connectOblio({ db, vendorId: vendor.id, email: "a", secret: "b", oblioFactory: fakeOblio().factory, resolvePlan: BASIC }), { code: "integrations_require_paid_plan" });
});

test("conectare Oblio: verificată înainte de salvare, credențiale doar criptate, firma și seria validate în Oblio", { skip }, async () => {
  const { vendor } = await setup();
  const oblio = fakeOblio();
  const { settings, companies } = await inv.connectOblio({ db, vendorId: vendor.id, email: "ana@firma.ro", secret: "cheie-secreta", oblioFactory: oblio.factory, resolvePlan: PAID });
  assert.deepEqual([settings.connected, settings.account, companies[0].cif], [true, "a***@firma.ro", "RO1"]);
  const row = await db.vendorInvoicingSettings.findUnique({ where: { vendorId: vendor.id } });
  assert.ok(row.credentialsCipher && !row.credentialsCipher.includes("cheie-secreta") && !JSON.stringify(settings).includes("cheie"));
  await assert.rejects(inv.selectOblioCompany({ db, vendorId: vendor.id, cif: "RO999", seriesName: "FCT", oblioFactory: oblio.factory, resolvePlan: PAID }), { code: "oblio_company_not_found" });
  await assert.rejects(inv.selectOblioCompany({ db, vendorId: vendor.id, cif: "RO1", seriesName: "ALTA", oblioFactory: oblio.factory, resolvePlan: PAID }), { code: "oblio_series_not_found" });
  assert.equal((await inv.selectOblioCompany({ db, vendorId: vendor.id, cif: "RO1", seriesName: "FCT", oblioFactory: oblio.factory, resolvePlan: PAID })).seriesName, "FCT");
  // credențiale greșite: nimic salvat
  const bad = { listCompanies: async () => { throw new OblioError("auth", "x"); } };
  const other = await setup();
  await assert.rejects(inv.connectOblio({ db, vendorId: other.vendor.id, email: "a", secret: "b", oblioFactory: () => bad, resolvePlan: PAID }), { code: "oblio_auth" });
  assert.equal(await db.vendorInvoicingSettings.findUnique({ where: { vendorId: other.vendor.id } }), null);
});

test("încărcare PDF extern: asociată comenzii, nu se înlocuiește, număr unic, document doar în stocarea privată", { skip }, async () => {
  const { vendor, order } = await setup("PENDING");
  const storage = memoryStorage();
  await draftFor(vendor.id, order); // o ciornă existentă devine factura încărcată
  const up = await inv.uploadExternalInvoice({ db, vendorId: vendor.id, order, file: { buffer: PDF, originalname: "f.pdf" }, series: "ABC", number: "0007", issueDate: "2027-01-11", total: "100,50", storage });
  assert.deepEqual([up.provider, up.status, up.series, up.number, Number(up.totalGross), up.providerStatus], ["EXTERNAL", "UNPAID", "ABC", "0007", 100.5, "UPLOADED"]);
  assert.ok(storage.files.has(up.meta.document.key) && up.meta.document.key.startsWith(`vendor-invoices/${vendor.id}/`));
  assert.equal(up.pdfUrl, null, "fără URL public");
  await assert.rejects(
    inv.uploadExternalInvoice({ db, vendorId: vendor.id, order, file: { buffer: PDF }, series: "ABC", number: "0008", issueDate: "2027-01-11", total: "1", storage }),
    { code: "invoice_already_issued" }
  );
  await assert.rejects(vci.saveVendorClientInvoice({ db, vendorId: vendor.id, order, input: { issueDate: "2027-01-10", lines: [{ description: "x", qty: 1, unitPrice: 1, vatRate: 0 }] }, action: "draft" }), { code: "invoice_already_issued" });
  const second = await setup("PENDING");
  // alt furnizor poate avea același număr; același furnizor nu
  const otherOrder = await db.order.create({ data: { orderNumber: `T-${randomUUID()}`, paymentMethod: "COD", status: "PENDING", subtotal: 1, shippingTotal: 0, total: 1, shippingAddress: {} } });
  await assert.rejects(inv.uploadExternalInvoice({ db, vendorId: vendor.id, order: otherOrder, file: { buffer: PDF }, number: "0007", issueDate: "2027-01-11", total: "1", storage }), { code: "invoice_number_taken" });
  assert.ok(await inv.uploadExternalInvoice({ db, vendorId: second.vendor.id, order: second.order, file: { buffer: PDF }, number: "0007", issueDate: "2027-01-11", total: "1", storage }));
  // fișier care nu e PDF / date lipsă: refuz înainte de încărcare
  const before = storage.files.size;
  await assert.rejects(inv.uploadExternalInvoice({ db, vendorId: vendor.id, order: otherOrder, file: { buffer: Buffer.from("<html>") }, number: "9", issueDate: "2027-01-11", total: "1", storage }), { code: "invoice_file_not_pdf" });
  await assert.rejects(inv.uploadExternalInvoice({ db, vendorId: vendor.id, order: otherOrder, file: { buffer: PDF }, number: "", issueDate: "2027-01-11", total: "1", storage }), { code: "invoice_number_required" });
  assert.equal(storage.files.size, before);
  // clientul primește exact documentul încărcat
  const found = await vci.findClientInvoice({ db, invoiceId: up.id, orderId: order.id });
  assert.deepEqual(await inv.invoiceDocumentBuffer({ db, invoice: found, storage }), PDF);
});

test("Oblio: emitere manuală din ciornă, o singură factură la cereri simultane, PDF în stocarea privată", { skip }, async () => {
  const { vendor, order } = await setup();
  const oblio = fakeOblio();
  await connected(vendor.id, oblio);
  await assert.rejects(inv.issueWithOblio({ db, vendorId: vendor.id, order, oblioFactory: oblio.factory, resolvePlan: PAID }), { code: "invoice_draft_required" });
  await draftFor(vendor.id, order);
  const storage = memoryStorage();
  const settled = await Promise.allSettled([1, 2, 3].map(() => inv.issueWithOblio({ db, vendorId: vendor.id, order, oblioFactory: oblio.factory, resolvePlan: PAID, storage })));
  // o singură emitere; celelalte cereri: „în curs” sau, dacă au ajuns după, „deja emisă”
  const outcomes = settled.map((r) => (r.status === "fulfilled" ? r.value.status : r.reason?.code));
  assert.equal(outcomes.filter((o) => o === "ISSUED").length, 1, outcomes.join());
  assert.ok(outcomes.every((o) => ["ISSUED", "IN_PROGRESS", "invoice_already_issued"].includes(o)), outcomes.join());
  assert.equal(oblio.state.calls, 1);
  const issued = settled.find((r) => r.status === "fulfilled" && r.value.status === "ISSUED").value.invoice;
  assert.deepEqual([issued.provider, issued.series, issued.number, issued.status, issued.providerStatus], ["OBLIO", "FCT", "0053", "PAID", "ISSUED"]);
  assert.ok(storage.files.has(issued.meta.document.key));
  assert.equal(oblio.state.lastPayload.idempotencyKey, `artfest-${issued.id}`);
  assert.deepEqual([oblio.state.lastPayload.sendEmail, oblio.state.lastPayload.products[0].vatName], [0, "Scutit"]);
  // a doua emitere: refuzată (factura e emisă)
  await assert.rejects(inv.issueWithOblio({ db, vendorId: vendor.id, order, oblioFactory: oblio.factory, resolvePlan: PAID }), { code: "invoice_already_issued" });
  // starea e-Factura: doar citire, păstrată
  const st = await inv.refreshOblioStatus({ db, vendorId: vendor.id, invoiceId: issued.id, oblioFactory: oblio.factory });
  assert.equal(st.efactura.code, 0);
  // Oblio indisponibil la verificare: ultima stare confirmată rămâne
  const down = { ...oblio.client, findInvoice: async () => { throw new OblioError("not_sent", "x"); } };
  const st2 = await inv.refreshOblioStatus({ db, vendorId: vendor.id, invoiceId: issued.id, oblioFactory: () => down });
  assert.deepEqual([st2.unavailable, st2.efactura.code], [true, 0]);
});

test("Oblio: rezultat incert -> ciorna blocată, reluare cu ACEEAȘI cheie -> o singură factură", { skip }, async () => {
  const { vendor, order } = await setup();
  const oblio = fakeOblio({ failWith: "unknown_after_create" });
  await connected(vendor.id, oblio);
  await draftFor(vendor.id, order);
  const first = await inv.issueWithOblio({ db, vendorId: vendor.id, order, oblioFactory: oblio.factory, resolvePlan: PAID, storage: memoryStorage() });
  assert.equal(first.status, "UNCERTAIN");
  await assert.rejects(draftFor(vendor.id, order), { code: "invoice_issue_in_progress" });
  const again = await inv.issueWithOblio({ db, vendorId: vendor.id, order, oblioFactory: oblio.factory, resolvePlan: PAID, storage: memoryStorage() });
  assert.equal(again.status, "ISSUED");
  assert.equal(oblio.issued.size, 1, "Oblio a primit aceeași cheie: o singură factură");
  assert.equal(again.invoice.number, "0053");
});

test("Oblio: refuz explicit / indisponibil -> ciorna rămâne editabilă; downgrade -> fără emitere nouă, documentele rămân", { skip }, async () => {
  const { vendor, order } = await setup();
  const oblio = fakeOblio({ failWith: "not_sent" });
  await connected(vendor.id, oblio);
  await draftFor(vendor.id, order);
  const r = await inv.issueWithOblio({ db, vendorId: vendor.id, order, oblioFactory: oblio.factory, resolvePlan: PAID, storage: memoryStorage() });
  assert.equal(r.status, "NOT_SENT");
  assert.equal((await draftFor(vendor.id, order)).invoice.status, "DRAFT", "ciorna se poate modifica");
  // după downgrade: nicio emitere prin integrare
  await assert.rejects(inv.issueWithOblio({ db, vendorId: vendor.id, order, oblioFactory: oblio.factory, resolvePlan: BASIC }), { code: "integrations_require_paid_plan" });
  // cota TVA inexistentă în Oblio: refuz clar, nimic emis
  const noVat = fakeOblio();
  noVat.client.listVatRates = async () => [{ name: "Normala", percent: 21 }];
  const r2 = await inv.issueWithOblio({ db, vendorId: vendor.id, order, oblioFactory: noVat.factory, resolvePlan: PAID, storage: memoryStorage() });
  assert.equal(r2.status, "NOT_SENT");
  assert.match(r2.message, /Cota TVA 0%/);
  assert.equal(noVat.state.calls, 0);
});
