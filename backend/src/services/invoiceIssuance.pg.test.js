// src/services/invoiceIssuance.pg.test.js
//
// Protecția emiterii facturilor (2026-12-21), pe PostgreSQL REAL, fără SmartBill (emiterea e simulată):
//  - factura de comision Artfest -> furnizor: rezervare înainte de SmartBill, fără duplicate la cereri simultane,
//    reîncercare doar când factura sigur nu există, verificare Admin la rezultat incert, județ + localitate;
//  - factura furnizor -> client: ciornă editabilă, factură emisă nerescriibilă, numerotare fără conflicte.
//
// OPT-IN: INVOICE_PG_URL spre o bază LOCALĂ de test (127.0.0.1 / localhost, numele conține „test”), cu schema
// curentă aplicată. Altfel se sare.
//
//   INVOICE_PG_URL=postgresql://postgres@127.0.0.1:55433/cod_test \
//   npm run test:backend:file -- src/services/invoiceIssuance.pg.test.js

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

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
  SMARTBILL_SERIES: "TST",
});
const skip = safe ? false : "INVOICE_PG_URL lipsește sau nu e o bază locală de test";

let db, svc, smartbill, vci;
const FROM = new Date("2027-01-01T00:00:00Z");
const TO = new Date("2027-02-01T00:00:00Z");

before(async () => {
  if (skip) return;
  const { PrismaClient } = await import("@prisma/client");
  db = new PrismaClient({ datasources: { db: { url: URL_ } } });
  svc = await import("./vendorCommissionInvoiceService.js");
  smartbill = await import("../lib/smartbill.js");
  vci = await import("./vendorClientInvoices.js");
  await db.platformBilling.upsert({
    where: { id: "platform" },
    update: {},
    create: { id: "platform", companyName: "Artfest Test", cui: "RO1", address: "Str. Test 1", updatedAt: new Date() },
  });
});
after(async () => {
  if (skip) return;
  await Promise.all([db.$disconnect(), (await import("../db.js")).prisma.$disconnect()]);
});

async function vendorWithCommission({ county = "Cluj", city = "Cluj-Napoca", commission = 12.5 } = {}) {
  const user = await db.user.create({ data: { email: `inv-${randomUUID()}@example.com`, passwordHash: "x", firstName: "T", lastName: "T" } });
  const vendor = await db.vendor.create({
    data: {
      userId: user.id,
      displayName: `Atelier ${randomUUID().slice(0, 6)}`,
      billing: {
        create: { vendorName: "Atelier SRL", companyName: "Atelier SRL", cui: "RO123", address: "Str. Mare 1", county, city, email: "f@example.com", contactPerson: "T", phone: "07" },
      },
    },
  });
  for (const amount of [commission, commission]) {
    await db.vendorEarningEntry.create({
      data: { vendorId: vendor.id, type: "SALE", itemsNet: 100, commissionNet: amount, vendorNet: 100 - amount, occurredAt: new Date("2027-01-15T10:00:00Z") },
    });
  }
  return vendor;
}

const run = (vendorId, issue, extra = {}) => svc.generateVendorCommissionInvoice({ vendorId, periodFrom: FROM, periodTo: TO, vatRate: 0, issue, ...extra });
const periodInvoices = (vendorId) => db.invoice.findMany({ where: { vendorId, type: "COMMISSION" }, include: { lines: true } });

test("comision: cereri simultane -> o singură emitere în SmartBill, o singură factură", { skip }, async () => {
  const vendor = await vendorWithCommission();
  let calls = 0;
  let payload = null;
  const issue = async (p) => {
    calls += 1;
    payload = p;
    await new Promise((r) => setTimeout(r, 300));
    return { series: "TST", number: `00${calls}`, documentId: null };
  };
  const results = await Promise.all([run(vendor.id, issue), run(vendor.id, issue), run(vendor.id, issue)]);
  assert.equal(calls, 1);
  assert.deepEqual(results.map((r) => r.status).sort(), ["CREATED", "IN_PROGRESS", "IN_PROGRESS"]);
  // județul și localitatea din VendorBilling; TVA-ul ca până acum (vatRate 0 -> Scutit)
  assert.deepEqual([payload.client.county, payload.client.city, payload.products[0].taxName, payload.products[0].price], ["Cluj", "Cluj-Napoca", "Scutit", 25]);
  assert.match(payload.observations, /^Comision perioada 2027-01-01 - 2027-01-31\. Ref\. /);
  const rows = await periodInvoices(vendor.id);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].status, rows[0].providerStatus, rows[0].number, rows[0].lines.length, Number(rows[0].totalNet)], ["UNPAID", "ISSUED", "001", 1, 25]);
  const linked = await db.vendorEarningEntry.count({ where: { vendorId: vendor.id, payoutId: { not: null } } });
  assert.equal(linked, 2);
  // a doua cerere după emitere: nimic nou
  assert.equal((await run(vendor.id, issue)).status, "SKIPPED_NO_COMMISSION", "entry-urile sunt deja legate de payout");
  assert.equal(calls, 1);
});

test("comision: SmartBill indisponibil (sigur netrimis) -> reîncercare pe aceeași rezervare", { skip }, async () => {
  const vendor = await vendorWithCommission();
  const down = async () => {
    throw new smartbill.SmartBillIssueError("not_sent", "Fără răspuns de la SmartBill (ECONNREFUSED)");
  };
  const first = await run(vendor.id, down);
  assert.deepEqual([first.status, first.reason], ["ERROR", "smartbill_create_failed"]);
  let [row] = await periodInvoices(vendor.id);
  assert.deepEqual([row.status, row.providerStatus], ["DRAFT", "NOT_SENT"]);
  const ok = await run(vendor.id, async () => ({ series: "TST", number: "777", documentId: "d1" }));
  assert.equal(ok.status, "CREATED");
  const rows = await periodInvoices(vendor.id);
  assert.equal(rows.length, 1, "aceeași rezervare, nu o factură nouă");
  assert.deepEqual([rows[0].id, rows[0].number, rows[0].providerStatus], [row.id, "777", "ISSUED"]);
});

test("comision: rezultat incert -> fără reîncercare până la confirmarea Admin; confirmarea se verifică în SmartBill", { skip }, async () => {
  const vendor = await vendorWithCommission();
  const timeout = async () => {
    throw new smartbill.SmartBillIssueError("unknown", "Fără răspuns de la SmartBill (TimeoutError)");
  };
  const first = await run(vendor.id, timeout);
  assert.equal(first.status, "NEEDS_REVIEW");
  let calls = 0;
  const second = await run(vendor.id, async () => {
    calls += 1;
    return { series: "TST", number: "x" };
  });
  assert.equal(second.status, "NEEDS_REVIEW");
  assert.equal(calls, 0, "nu se emite din nou cât timp nu știm dacă factura există");
  const [claim] = await periodInvoices(vendor.id);
  // ce s-a cerut la emitere: seria, clientul, perioada (+ referința trimisă în Observații)
  assert.deepEqual(
    [claim.meta.issuance.expected.series, claim.meta.issuance.expected.clientVatCode, claim.meta.issuance.expected.periodFrom, claim.meta.issuance.expected.periodTo],
    ["TST", "RO123", "2027-01-01", "2027-01-31"]
  );
  const proof = { invoiceId: claim.id, outcome: "issued", series: "TST", number: "55", clientVatCode: "RO 123", reference: `Comision perioada 2027-01-01 - 2027-01-31. Ref. ${claim.id}` };

  // SmartBill indisponibil la verificare: nu se schimbă nimic
  await assert.rejects(
    svc.resolveCommissionInvoiceReview({ ...proof, getTotal: async () => { throw new Error("down"); } }),
    { code: "smartbill_unavailable" }
  );
  // factura indicată nu există / alt total: refuz
  await assert.rejects(svc.resolveCommissionInvoiceReview({ ...proof, getTotal: async () => null }), { code: "smartbill_invoice_not_found" });
  await assert.rejects(svc.resolveCommissionInvoiceReview({ ...proof, getTotal: async () => 99 }), { code: "smartbill_total_mismatch" });
  assert.equal((await db.invoice.findUnique({ where: { id: claim.id } })).providerStatus, "NEEDS_REVIEW");

  // emitent / beneficiar / perioadă / identificatori: fiecare abatere e refuzată
  const total = async () => 25;
  await assert.rejects(svc.resolveCommissionInvoiceReview({ ...proof, series: "ALTA", getTotal: total }), { code: "smartbill_series_mismatch" });
  await assert.rejects(svc.resolveCommissionInvoiceReview({ ...proof, clientVatCode: "RO999", getTotal: total }), { code: "client_vat_code_mismatch" });
  await assert.rejects(svc.resolveCommissionInvoiceReview({ ...proof, reference: "Comision ianuarie", getTotal: total }), { code: "reference_mismatch" });
  const other = await db.invoice.create({
    data: { vendorId: vendor.id, direction: "PLATFORM_TO_VENDOR", type: "OTHER", number: `X-${randomUUID()}`, issueDate: new Date(), totalNet: 1, totalVat: 0, totalGross: 1, provider: "SMARTBILL", providerSeries: "TST", providerNumber: "77" },
  });
  await assert.rejects(svc.resolveCommissionInvoiceReview({ ...proof, number: "77", getTotal: total }), { code: "smartbill_invoice_already_linked" });
  await db.invoice.delete({ where: { id: other.id } });

  const done = await svc.resolveCommissionInvoiceReview({ ...proof, clientVatCode: "123", getTotal: total, adminId: "admin-1" });
  assert.deepEqual([done.status, done.number, done.providerStatus, done.lines.length], ["UNPAID", "55", "ISSUED", 1]);
  assert.equal(await db.vendorEarningEntry.count({ where: { vendorId: vendor.id, payoutId: null } }), 0);
  await assert.rejects(svc.resolveCommissionInvoiceReview({ invoiceId: claim.id, outcome: "not_issued" }), { code: "not_in_review" });
});

test("comision: Adminul confirmă că factura nu există -> se poate reîncerca", { skip }, async () => {
  const vendor = await vendorWithCommission();
  await run(vendor.id, async () => {
    throw new smartbill.SmartBillIssueError("unknown", "SmartBill a răspuns 502");
  });
  const [claim] = await periodInvoices(vendor.id);
  await svc.resolveCommissionInvoiceReview({ invoiceId: claim.id, outcome: "not_issued", adminId: "admin-1" });
  const again = await run(vendor.id, async () => ({ series: "TST", number: "900" }));
  assert.equal(again.status, "CREATED");
  assert.equal((await periodInvoices(vendor.id)).length, 1);
});

test("comision: fără județ / localitate -> nicio emitere, nicio rezervare; fără sume datorate -> nimic", { skip }, async () => {
  const noLocality = await vendorWithCommission({ county: null, city: null });
  let calls = 0;
  const issue = async () => {
    calls += 1;
    return { series: "TST", number: "1" };
  };
  assert.equal((await run(noLocality.id, issue)).reason, "billing_locality_missing");
  const zero = await vendorWithCommission({ commission: 0 });
  assert.equal((await run(zero.id, issue)).status, "SKIPPED_NO_COMMISSION");
  assert.equal(calls, 0);
  assert.equal((await periodInvoices(noLocality.id)).length + (await periodInvoices(zero.id)).length, 0);
});

test("comision: emitere întreruptă (proces oprit) -> NEEDS_REVIEW, nu emitere nouă", { skip }, async () => {
  const vendor = await vendorWithCommission();
  const old = new Date(Date.now() - svc.COMMISSION_ISSUING_TIMEOUT_MS - 1000);
  await db.invoice.create({
    data: {
      vendorId: vendor.id, direction: "PLATFORM_TO_VENDOR", type: "COMMISSION", periodFrom: FROM, periodTo: TO, number: `PENDING-${randomUUID()}`,
      status: "DRAFT", provider: "SMARTBILL", providerStatus: "ISSUING", issueDate: old, totalNet: 25, totalVat: 0, totalGross: 25,
      meta: { issuance: { startedAt: old.toISOString() } },
    },
  });
  let calls = 0;
  const r = await run(vendor.id, async () => {
    calls += 1;
    return { series: "TST", number: "1" };
  });
  assert.deepEqual([r.status, r.reason, calls], ["NEEDS_REVIEW", "issuing_interrupted", 0]);
});

/* ---------------- furnizor -> client ---------------- */

async function vendorOrder() {
  const user = await db.user.create({ data: { email: `vc-${randomUUID()}@example.com`, passwordHash: "x", firstName: "T", lastName: "T" } });
  const vendor = await db.vendor.create({ data: { userId: user.id, displayName: `Atelier ${randomUUID().slice(0, 6)}` } });
  const order = () =>
    db.order.create({ data: { orderNumber: `T-${randomUUID()}`, paymentMethod: "COD", status: "PENDING", subtotal: 100, shippingTotal: 0, total: 100, shippingAddress: {} } });
  return { vendor, order };
}
const input = (over = {}) => ({ issueDate: "2027-01-10", lines: [{ description: "Cană", qty: 2, unitPrice: 50, vatRate: 0 }], ...over });

test("furnizor -> client: ciorna se modifică, factura emisă nu se mai rescrie", { skip }, async () => {
  const { vendor, order } = await vendorOrder();
  const o = await order();
  const d1 = await vci.saveVendorClientInvoice({ db, vendorId: vendor.id, order: o, input: input({ number: "MEU-1" }), action: "draft" });
  assert.deepEqual([d1.issued, d1.invoice.status, d1.invoice.number, d1.invoice.meta.requestedNumber], [false, "DRAFT", `CIORNA-${o.id}`, "MEU-1"]);
  const d2 = await vci.saveVendorClientInvoice({ db, vendorId: vendor.id, order: o, input: input({ lines: [{ description: "Cană mare", qty: 1, unitPrice: 80, vatRate: 0 }] }), action: "draft" });
  assert.deepEqual([d2.invoice.id, Number(d2.invoice.totalGross), d2.invoice.lines.length], [d1.invoice.id, 80, 1]);

  const issued = await vci.saveVendorClientInvoice({ db, vendorId: vendor.id, order: o, input: input(), action: "issue", now: new Date("2027-01-10") });
  assert.deepEqual([issued.issued, issued.invoice.id, issued.invoice.status, issued.invoice.number], [true, d1.invoice.id, "UNPAID", "AF-2027-00001"]);
  for (const action of ["draft", "issue"]) {
    await assert.rejects(vci.saveVendorClientInvoice({ db, vendorId: vendor.id, order: o, input: input(), action }), { code: "invoice_already_issued" });
  }
  const after = await db.invoice.findUnique({ where: { id: d1.invoice.id }, include: { lines: true } });
  assert.deepEqual([after.number, Number(after.totalGross), after.lines.length], ["AF-2027-00001", 100, 1]);
});

test("furnizor -> client: emiteri simultane primesc numere distincte; continuă de la cel mai mare număr existent", { skip }, async () => {
  const { vendor, order } = await vendorOrder();
  // un document istoric, creat ultimul, dar cu număr mai mic: nu se renumerotează și nu încurcă secvența
  const big = await order();
  await db.invoice.create({ data: { vendorId: vendor.id, orderId: big.id, direction: "VENDOR_TO_CLIENT", number: "AF-2027-00007", issueDate: new Date(), totalNet: 1, totalVat: 0, totalGross: 1, status: "PAID" } });
  const small = await order();
  await db.invoice.create({ data: { vendorId: vendor.id, orderId: small.id, direction: "VENDOR_TO_CLIENT", number: "AF-2027-00003", issueDate: new Date(), totalNet: 1, totalVat: 0, totalGross: 1, status: "PAID" } });

  const orders = await Promise.all([order(), order(), order(), order()]);
  const now = new Date("2027-03-01");
  const saved = await Promise.all(orders.map((o) => vci.saveVendorClientInvoice({ db, vendorId: vendor.id, order: o, input: input(), action: "issue", now })));
  assert.deepEqual(saved.map((s) => s.invoice.number).sort(), ["AF-2027-00008", "AF-2027-00009", "AF-2027-00010", "AF-2027-00011"]);
  // număr introdus manual care există deja: refuz
  await assert.rejects(vci.saveVendorClientInvoice({ db, vendorId: vendor.id, order: await order(), input: input({ number: "AF-2027-00003" }), action: "issue" }), { code: "invoice_number_taken" });
});

test("client: doar facturile emise ale comenzii lui", { skip }, async () => {
  const a = await vendorOrder();
  const oa = await a.order();
  const ob = await a.order();
  const draft = await vci.saveVendorClientInvoice({ db, vendorId: a.vendor.id, order: oa, input: input(), action: "draft" });
  assert.equal(await vci.findClientInvoice({ db, invoiceId: draft.invoice.id, orderId: oa.id }), null, "ciorna nu e vizibilă");
  const issued = await vci.saveVendorClientInvoice({ db, vendorId: a.vendor.id, order: oa, input: input(), action: "issue" });
  assert.ok(await vci.findClientInvoice({ db, invoiceId: issued.invoice.id, orderId: oa.id }));
  assert.equal(await vci.findClientInvoice({ db, invoiceId: issued.invoice.id, orderId: ob.id }), null, "altă comandă: nimic");
  assert.equal((await vci.listClientInvoicesForOrder({ db, orderId: ob.id })).length, 0);
});
