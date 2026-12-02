// Târgul Artfest - POS: căutarea manuală a produselor + reducerea procentuală la casă (bon / produs),
// suportată EXCLUSIV de Artfest (vânzătorul primește exact suma din calculul fără reducere).
// Regula financiară actuală (declarat + adaos 10% + accesorii), coș mixt (mai mulți vânzători +
// produs Artfest), rotunjiri, fără cumul, confirmarea costului Artfest, idempotență, retururi,
// anulare, decont, rapoarte și CHECK-urile din migrația 20261202120000_artfest_fair_pos_manual_discount.
//
// Rulare: node --experimental-test-module-mocks --test src/routes/artfestFairPosDiscount.routes.test.js

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:5";
process.env.JWT_SECRET = "test-secret";
process.env.APP_URL = "https://www.artfest.ro";
delete process.env.ARTFEST_FAIR_LEGACY_COMMISSION_RULE;

import { test, mock, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";

import { createFakePrisma } from "../testkit/fakePrisma.js";

let fake;

mock.module("../db.js", {
  namedExports: { prisma: new Proxy({}, { get: (_t, key) => fake[key] }) },
});
mock.module("../api/auth.js", {
  namedExports: {
    authRequired(req, res, next) {
      const sub = req.headers["x-test-user"];
      if (!sub) return res.status(401).json({ error: "unauthorized" });
      req.user = { sub };
      next();
    },
  },
});
mock.module("../services/r2Storage.js", {
  namedExports: { buildPublicUrl: (key) => `https://cdn.test/${key}`, async uploadToR2() { return { url: "https://cdn.test/x.jpg" }; } },
});
mock.module("../lib/pdfBrowser.js", {
  namedExports: { async renderPdfWithSharedBrowser() { return Buffer.from("%PDF-test"); } },
});

let server;
let base;
let ctx;
let reports;
let pos;

before(async () => {
  const adminRoutes = (await import("./adminArtfestFairRoutes.js")).default;
  const vendorRoutes = (await import("./vendorArtfestFairRoutes.js")).default;
  reports = await import("../services/artfestFairReportsService.js");
  pos = await import("../services/artfestFairPosService.js");
  const app = express();
  app.use(express.json());
  app.use("/api/admin/artfest-fair", adminRoutes);
  app.use("/api/vendor/artfest-fair", vendorRoutes);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

const yesterday = new Date(Date.now() - 86400000);

beforeEach(() => {
  fake = createFakePrisma();
  const [admin, u1, u2] = fake.seed("user", [{ email: "adm@t.ro", role: "ADMIN" }, { email: "v1@t.ro", role: "VENDOR" }, { email: "v2@t.ro", role: "VENDOR" }]);
  const [v1, v2] = fake.seed("vendor", [
    { userId: u1.id, displayName: "Atelierul Anei", isActive: true },
    { userId: u2.id, displayName: "Ceramica Ion", isActive: true },
  ]);
  const [fair] = fake.seed("artfestFair", [
    { key: "CHRISTMAS_FAIR_BUZAU_2026", title: "Târg", registrationOpen: true, salesOpen: true, commissionBps: 1000, nextSaleNumber: 1, nextReturnNumber: 1 },
  ]);
  const reg = (vendorId, userId) => ({ fairId: fair.id, vendorId, submittedByUserId: userId, status: "APPROVED", participationType: "PARTICIPARE_FIZICA" });
  const [r1, r2] = fake.seed("artfestFairRegistration", [reg(v1.id, u1.id), reg(v2.id, u2.id)]);
  const line = (o) => ({
    fairId: fair.id, currency: "RON", status: "RECEIVED", receivedAt: new Date(), productId: null, storeNameSnapshot: "Magazin",
    receivedQty: o.qty, availableQty: o.qty, declaredQty: o.qty, soldQty: 0, damagedQty: 0, lostQty: 0, returnedQty: 0,
    onlineReservationMode: "NONE", accessoriesUnitCents: 0, labelGeneratedAt: yesterday, ...o,
  });
  const cutie = [{ name: "Cutie", quantity: 1, unitPriceCents: 300, totalCents: 300 }];
  const [a, b, c, d, e, f, g, h] = fake.seed("artfestFairInventoryItem", [
    // Ana: declarat 50 + adaos 5 + cutie 3 = 58 lei (DECLARED_PLUS_MARKUP)
    line({ registrationId: r1.id, vendorId: v1.id, variantKey: "manual:inger-rosu", titleSnapshot: "Înger pictat", variantLabel: "Roșu",
      priceSnapshotCents: 5000, accessories: cutie, accessoriesUnitCents: 300, labelPriceCents: 5800, barcode: "AF23456789", qty: 20,
      imageUrlSnapshot: "https://cdn.test/inger-rosu.jpg" }),
    // Ion: declarat 20 + adaos 2 = 22 lei
    line({ registrationId: r2.id, vendorId: v2.id, variantKey: "manual:cana", titleSnapshot: "Cană ceramică", priceSnapshotCents: 2000,
      labelPriceCents: 2200, barcode: "AF34567892", qty: 10 }),
    // Artfest - stoc propriu, 10 lei
    line({ registrationId: null, vendorId: null, variantKey: "manual:punga", titleSnapshot: "Pungă de cadou", storeNameSnapshot: null,
      priceSnapshotCents: 1000, labelPriceCents: 1000, barcode: "AF45678923", qty: 30 }),
    // Ion: declarat 33,33; preț final 36 (< propus 36,66) => DISCOUNTED_COMMISSION la prețul etichetei
    line({ registrationId: r2.id, vendorId: v2.id, variantKey: "manual:vas", titleSnapshot: "Vas lut", priceSnapshotCents: 3333,
      finalPriceCents: 3600, labelPriceCents: 3600, barcode: "AF56789234", qty: 10 }),
    // Ion: tot „Înger pictat” (nume identic, alt vânzător / variantă / preț)
    line({ registrationId: r2.id, vendorId: v2.id, variantKey: "manual:inger-alb", titleSnapshot: "Înger pictat", variantLabel: "Alb",
      priceSnapshotCents: 3000, labelPriceCents: 3300, barcode: "AF67892345", qty: 2 }),
    // Ana: trimis, NErecepționat
    line({ registrationId: r1.id, vendorId: v1.id, variantKey: "manual:glob", titleSnapshot: "Glob ornament", status: "SUBMITTED", receivedAt: null,
      receivedQty: 0, availableQty: 0, priceSnapshotCents: 1500, labelPriceCents: null, labelGeneratedAt: null, barcode: "AF78923456", qty: 5 }),
    // Ana: 3 bucăți de 11,11 lei finale (rotunjiri)
    line({ registrationId: r1.id, vendorId: v1.id, variantKey: "manual:stea", titleSnapshot: "Steluță", priceSnapshotCents: 1000,
      finalPriceCents: 1111, labelPriceCents: 1111, barcode: "AF89234567", qty: 10 }),
    // Ion: blocat la vânzare
    line({ registrationId: r2.id, vendorId: v2.id, variantKey: "manual:farfurie", titleSnapshot: "Farfurie", priceSnapshotCents: 4000,
      labelPriceCents: 4400, barcode: "AF92345678", qty: 3, saleBlockedAt: new Date() }),
  ]);
  ctx = { admin, u1, u2, v1, v2, fair, a, b, c, d, e, f, g, h };
});

let keySeq = 0;
const newKey = () => `disc-${Date.now()}-${++keySeq}`;

async function call(method, path, { as, body, key } = {}) {
  const headers = { "content-type": "application/json" };
  if (as) headers["x-test-user"] = as.id;
  if (key) headers["Idempotency-Key"] = key;
  const res = await fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, body: json, text };
}

const ADM = "/api/admin/artfest-fair";
const VND = "/api/vendor/artfest-fair";
const POS = `${ADM}/pos`;
const inv = (id) => fake.tables.artfestFairInventoryItem.find((l) => l.id === id);
const search = (q, as = ctx.admin) => call("GET", `${POS}/search?q=${encodeURIComponent(q)}`, { as });
const preview = (body) => call("POST", `${POS}/preview`, { as: ctx.admin, body });
const sell = (body, key = newKey()) => call("POST", `${POS}/sales`, { as: ctx.admin, key, body: { paymentMethod: "CASH", ...body } });
const one = (item, qty = 1, extra = {}) => ({ inventoryItemId: item.id, quantity: qty, ...extra });
const saleLines = (saleId) => fake.tables.artfestFairSaleLine.filter((l) => l.saleId === saleId);
const day = (offset = 0) => reports.todayLocal(new Date(Date.now() + offset * 86400000));
const snapshotStock = () => fake.tables.artfestFairInventoryItem.map((l) => [l.id, l.availableQty, l.soldQty]);

// CHECK-urile din DB (inclusiv 20261202120000_artfest_fair_pos_manual_discount), replicate exact
function assertDbChecks() {
  for (const s of fake.tables.artfestFairSale) {
    assert.equal(s.totalPaidCents, s.listCents - s.discountCents, "AFS_total_chk");
    assert.ok(s.discountCents >= 0 && s.discountCents <= s.listCents && s.commissionCents >= 0 && s.vendorNetCents >= 0, "AFS_amounts");
    const m = s.manualDiscountCents || 0;
    assert.ok(m >= 0 && m <= s.discountCents, "AFS_manual_discount_chk");
    assert.ok(s.saleDiscountBps == null || (s.saleDiscountBps >= 1 && s.saleDiscountBps <= 10000), "AFS_manual_discount_chk (bps)");
    const lines = saleLines(s.id);
    for (const k of [["listCents", "lineListCents"], ["discountCents", "lineDiscountCents"], ["totalPaidCents", "lineGrossCents"], ["commissionCents", "commissionCents"], ["vendorNetCents", "vendorNetCents"], ["accessoriesCents", "accessoriesCents"], ["manualDiscountCents", "manualDiscountCents"]]) {
      assert.equal(s[k[0]] || 0, lines.reduce((sum, l) => sum + (l[k[1]] || 0), 0), `antet = suma liniilor (${k[0]})`);
    }
  }
  for (const l of fake.tables.artfestFairSaleLine) {
    const acc = l.accessoriesCents || 0;
    const funded = l.artfestFundedDiscountCents || 0;
    const manual = l.manualDiscountCents || 0;
    assert.equal(l.lineListCents, l.listUnitPriceCents * l.quantity, "AFSL_lineList_chk");
    assert.ok(l.lineDiscountCents >= 0 && l.lineDiscountCents <= l.lineListCents, "AFSL_discount_chk");
    assert.equal(l.lineGrossCents, l.lineListCents - l.lineDiscountCents, "AFSL_lineGross_chk");
    assert.ok(l.effectiveUnitPriceCents >= 0 && l.effectiveUnitPriceCents <= l.listUnitPriceCents, "AFSL_effectiveUnit_chk");
    assert.equal(l.vendorNetCents, l.lineGrossCents - l.commissionCents - acc + funded, "AFSL_vendorNet_chk");
    assert.ok(l.commissionCents >= 0 && l.commissionCents <= l.lineGrossCents, "AFSL_commission_chk");
    assert.ok(l.commissionOnListCents >= 0 && l.commissionOnListCents <= l.lineListCents && l.commissionCents <= l.commissionOnListCents, "AFSL_commissionOnList_chk");
    assert.ok(funded >= 0 && funded <= l.lineDiscountCents, "AFSL_artfestFunded_chk");
    assert.ok(l.vendorNetCents <= l.lineListCents - l.commissionOnListCents, "AFSL_vendorNet_cap_chk");
    assert.ok(l.vendorNetCents >= 0 && acc === (l.accessoriesUnitCents || 0) * l.quantity, "AFSL_accessories_chk");
    if (manual === 0) {
      assert.ok(l.manualDiscountScope == null && l.manualDiscountBps == null, "AFSL_manual_discount_chk (fără)");
    } else {
      assert.ok(["SALE", "LINE"].includes(l.manualDiscountScope) && l.manualDiscountBps >= 1 && l.manualDiscountBps <= 10000, "AFSL_manual_discount_chk");
      assert.equal(l.lineDiscountCents, manual, "AFSL_manual_discount_chk (fără cumul)");
      assert.ok(funded <= manual && (l.commissionCents === 0 || funded === 0), "AFSL_manual_discount_chk (cost Artfest)");
    }
    if (!l.vendorId) {
      assert.deepEqual([l.commissionBps, l.commissionCents, l.vendorNetCents, funded, acc], [10000, l.lineGrossCents, 0, 0, 0], "AFSL_artfest_owned_chk");
    }
    const rule = l.financeRule || "COMMISSION_PERCENT";
    if (rule === "DECLARED_PLUS_MARKUP" || rule === "DISCOUNTED_COMMISSION") {
      assert.ok(l.vendorId && l.declaredUnitPriceCents > 0 && l.markupBps >= 0 && l.markupBps <= 9999 && l.markupUnitCents >= 0, "AFSL_finance_rule_chk");
      assert.equal(l.proposedUnitPriceCents, l.declaredUnitPriceCents + l.markupUnitCents + (l.accessoriesUnitCents || 0), "AFSL_finance_rule_chk (propus)");
      assert.ok(funded <= manual, "AFSL_finance_rule_chk (cost Artfest doar din reducerea manuală)");
      const baseGross = l.lineGrossCents + manual;
      if (rule === "DECLARED_PLUS_MARKUP") {
        assert.equal(l.vendorNetCents, l.declaredUnitPriceCents * l.quantity, "AFSL_finance_rule_chk (declarat integral)");
      } else {
        assert.ok(baseGross < l.proposedUnitPriceCents * l.quantity && baseGross >= acc, "AFSL_finance_rule_chk (bază < propus, ≥ accesorii)");
        assert.equal(l.vendorNetCents, baseGross - acc - Math.floor((2 * (baseGross - acc) * l.markupBps + 10000) / 20000), "AFSL_finance_rule_chk (90% din bază)");
      }
    } else {
      assert.ok(l.declaredUnitPriceCents == null && l.markupUnitCents == null && l.proposedUnitPriceCents == null, "AFSL_finance_rule_chk (fără valori noi)");
    }
  }
  for (const rl of fake.tables.artfestFairSaleReturnLine || []) {
    assert.equal(rl.vendorNetReversedCents, rl.refundCents - rl.commissionReversedCents - (rl.accessoriesReversedCents || 0) + (rl.artfestFundedReversedCents || 0), "AFSRL_vendorNet_chk");
    assert.ok(rl.vendorNetReversedCents >= 0, "AFSRL: fără sumă negativă pentru vânzător");
  }
}

/* ============================== căutarea manuală ============================== */

test("căutare: doar ADMIN; sub 2 caractere fără rezultate; nu modifică nimic", async () => {
  assert.equal((await call("GET", `${POS}/search?q=inger`)).status, 401);
  assert.equal((await search("inger", ctx.u1)).status, 403);
  const before = JSON.stringify(fake.tables);
  const short = await search(" i ");
  assert.equal(short.status, 200);
  assert.deepEqual(short.body.items, []);
  await search("inger");
  await search("AF-2345");
  assert.equal(JSON.stringify(fake.tables), before, "căutarea nu scrie nimic");
});

test("căutare fără diacritice: nume identice deosebite prin vânzător, variantă, cod, preț, stoc, fotografie", async () => {
  const res = await search("INGER pictat");
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.total, 2);
  const byCode = Object.fromEntries(res.body.items.map((i) => [i.barcode, i]));
  const ana = byCode.AF23456789;
  const ion = byCode.AF67892345;
  assert.deepEqual([ana.title, ana.variantLabel, ana.vendor.name, ana.salePriceCents, ana.availableQty, ana.sellable, ana.imageUrl, ana.barcodeDisplay],
    ["Înger pictat", "Roșu", "Atelierul Anei", 5800, 20, true, "https://cdn.test/inger-rosu.jpg", "AF-2345-6789"]);
  assert.deepEqual([ion.variantLabel, ion.vendor.name, ion.salePriceCents, ion.availableQty, ion.sellable], ["Alb", "Ceramica Ion", 3300, 2, true]);
  // „ă” / „â” / „ș” nu sunt obligatorii
  assert.deepEqual((await search("cana ceramica")).body.items.map((i) => i.barcode), ["AF34567892"]);
  assert.deepEqual((await search("punga")).body.items.map((i) => i.vendor.name), ["Artfest (stoc propriu)"]);
});

test("căutare după cod AF (cu / fără cratime, parțial) și după vânzător; codul identic primul", async () => {
  assert.deepEqual((await search("af-5678-9234")).body.items.map((i) => i.barcode), ["AF56789234"]);
  assert.deepEqual((await search("af56789234")).body.items.map((i) => i.barcode), ["AF56789234"]);
  const partial = (await search("8923")).body.items.map((i) => i.barcode);
  assert.ok(partial.includes("AF45678923") && partial.includes("AF78923456"), partial.join(","));
  const ion = (await search("ceramica ion")).body.items.map((i) => i.title);
  assert.deepEqual(new Set(ion), new Set(["Cană ceramică", "Vas lut", "Înger pictat", "Farfurie"]));
  // mai multe cuvinte: toate trebuie să apară
  assert.deepEqual((await search("ion vas")).body.items.map((i) => i.barcode), ["AF56789234"]);
  assert.equal((await search("ion steluta")).body.total, 0);
});

test("căutare: nerecepționat / blocat apar, dar nu se pot vinde (același motiv ca la scanare); vandabilele întâi", async () => {
  const glob = (await search("glob")).body.items[0];
  assert.deepEqual([glob.sellable, glob.notReceived, glob.reasons.includes("not_received")], [false, true, true]);
  const farfurie = (await search("farfurie")).body.items[0];
  assert.deepEqual([farfurie.sellable, farfurie.reasons.includes("sale_blocked")], [false, true]);
  // aceeași stare ca la scanare
  const scanned = (await call("GET", `${POS}/scan?barcode=AF92345678`, { as: ctx.admin })).body.item;
  assert.deepEqual([scanned.sellable, scanned.reasons], [farfurie.sellable, farfurie.reasons]);
  const ion = (await search("ceramica ion")).body.items;
  assert.equal(ion.at(-1).barcode, "AF92345678", "produsul blocat după cele vandabile");
  // încasarea refuză produsul blocat, chiar dacă e trimis direct
  const blocked = await sell({ lines: [one(ctx.h)] });
  assert.equal(blocked.status, 409);
  assert.equal(fake.tables.artfestFairSale.length, 0);
});

test("rezultatul selectat intră în coș prin același flux ca scanarea (scan -> preview -> vânzare), stocul scade o singură dată", async () => {
  const hit = (await search("inger alb")).body.items[0];
  const scanned = (await call("GET", `${POS}/scan?barcode=${encodeURIComponent(hit.barcode)}`, { as: ctx.admin })).body.item;
  assert.equal(scanned.inventoryItemId, ctx.e.id);
  const sale = await sell({ lines: [one(ctx.e, 2)] });
  assert.equal(sale.status, 201, sale.text);
  assert.deepEqual([inv(ctx.e.id).availableQty, inv(ctx.e.id).soldQty], [0, 2]);
  assert.equal(fake.tables.artfestFairStockMovement.filter((m) => m.inventoryItemId === ctx.e.id).length, 1);
  const again = await sell({ lines: [one(ctx.e, 1)] });
  assert.equal(again.status, 409, "stoc insuficient după vânzare");
  assertDbChecks();
});

/* ============================== căutare -> recepție -> coș (fără etichetă) ============================== */

const receive = (item, body, key = newKey()) =>
  call("POST", `${ADM}/inventory/${item.id}/receive`, { as: ctx.admin, key, body: { rejectedQty: 0, ...body } });
const movements = (item, type) => fake.tables.artfestFairStockMovement.filter((m) => m.inventoryItemId === item.id && (!type || m.type === type));

test("căutare: nerecepționatul eligibil are canReceive; după recepția completă se vinde fără etichetă și fără o nouă căutare", async () => {
  const before = (await search("glob")).body.items[0];
  assert.deepEqual(
    [before.notReceived, before.canReceive, before.returnOnly, before.labelMissing, before.sellable, before.declaredQty],
    [true, true, false, true, false, 5]
  );
  // scanarea întoarce aceeași stare (aceeași fereastră de recepție în POS)
  const scannedBefore = (await call("GET", `${POS}/scan?barcode=${before.barcode}`, { as: ctx.admin })).body.item;
  assert.deepEqual(
    [scannedBefore.notReceived, scannedBefore.canReceive, scannedBefore.returnOnly, scannedBefore.sellable],
    [before.notReceived, before.canReceive, before.returnOnly, before.sellable]
  );
  // aceeași rută și validări ca panoul Recepție; apăsări repetate = aceeași cheie => o singură recepție
  const key = newKey();
  const first = await receive(ctx.f, { receivedQty: 5 }, key);
  assert.equal(first.status, 200, first.text);
  const repeated = await receive(ctx.f, { receivedQty: 5 }, key);
  assert.deepEqual([repeated.status, repeated.body.replayed], [200, true]);
  assert.equal(movements(ctx.f, "RECEIVED").length, 1);
  // altă operație pe același produs: refuzată (deja recepționat)
  const twice = await receive(ctx.f, { receivedQty: 5 });
  assert.deepEqual([twice.status, twice.body.error || twice.body.code], [409, "already_received"]);
  assert.deepEqual([inv(ctx.f.id).status, inv(ctx.f.id).receivedQty, inv(ctx.f.id).availableQty], ["RECEIVED", 5, 5]);
  // aceeași căutare, reîncărcată: vandabil, stoc 5, fără buton de recepție; eticheta tot negenerată
  const afterHit = (await search("glob")).body.items[0];
  assert.deepEqual([afterHit.sellable, afterHit.canReceive, afterHit.availableQty, afterHit.labelMissing], [true, false, 5, true]);
  assert.equal(inv(ctx.f.id).labelGeneratedAt, null, "nicio etichetă generată automat");
  // coș: scanarea codului găsit (fluxul existent) -> vânzare la prețul din sistem; stocul scade
  const scanned = (await call("GET", `${POS}/scan?barcode=${afterHit.barcode}`, { as: ctx.admin })).body.item;
  assert.equal(scanned.sellable, true);
  const sale = await sell({ lines: [one(ctx.f, 2)] });
  assert.equal(sale.status, 201, sale.text);
  assert.equal(fake.tables.artfestFairSale.at(-1).totalPaidCents, 2 * afterHit.salePriceCents);
  assert.deepEqual([inv(ctx.f.id).availableQty, inv(ctx.f.id).soldQty], [3, 2]);
  assert.equal((await search("glob")).body.items[0].availableQty, 3);
  assertDbChecks();
});

test("recepție parțială din căutare: stocul = bucățile primite, diferența înregistrată; nu se vinde peste", async () => {
  const res = await receive(ctx.f, { receivedQty: 3 });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual([res.body.item.receivedQty, res.body.item.difference.delta], [3, -2]);
  const hit = (await search("glob")).body.items[0];
  assert.deepEqual([hit.sellable, hit.availableQty], [true, 3]);
  assert.equal((await sell({ lines: [one(ctx.f, 4)] })).status, 409, "peste stocul primit");
  assert.equal((await sell({ lines: [one(ctx.f, 3)] })).status, 201);
  assert.equal(inv(ctx.f.id).availableQty, 0);
  assert.equal((await search("glob")).body.items[0].sellable, false);
});

test("participare în așteptare: fără recepție (canReceive false, serverul refuză); anulată: doar pentru retur, nu se vinde", async () => {
  const reg = fake.tables.artfestFairRegistration.find((r) => r.id === ctx.f.registrationId);
  reg.status = "PENDING";
  const pending = (await search("glob")).body.items[0];
  assert.deepEqual([pending.canReceive, pending.sellable], [false, false]);
  const refused = await receive(ctx.f, { receivedQty: 5 });
  assert.equal(refused.status, 409);
  assert.deepEqual([inv(ctx.f.id).status, movements(ctx.f).length], ["SUBMITTED", 0]);

  // fakePrisma reface tabelele după tranzacția refuzată: înscrierea se recitește
  fake.tables.artfestFairRegistration.find((r) => r.id === ctx.f.registrationId).status = "CANCELLED";
  const cancelled = (await search("glob")).body.items[0];
  assert.deepEqual([cancelled.canReceive, cancelled.returnOnly], [true, true]);
  const res = await receive(ctx.f, { receivedQty: 5 });
  assert.deepEqual([res.status, res.body.returnOnly], [200, true]);
  const after = (await search("glob")).body.items[0];
  assert.deepEqual([after.sellable, after.canReceive], [false, false]);
  assert.equal((await sell({ lines: [one(ctx.f, 1)] })).status, 409, "produsul primit pentru retur nu se vinde");
  assert.equal(fake.tables.artfestFairSale.length, 0);
});

/* ============================== reduceri: calcul ============================== */

test("0% = fără reducere: aceleași sume și același hash ca înainte", async () => {
  const lines = [one(ctx.a), one(ctx.b)];
  const plain = (await preview({ lines })).body;
  const zero = (await preview({ lines: lines.map((l) => ({ ...l, discountBps: 0 })), discountBps: 0 })).body;
  assert.deepEqual(zero.totals, plain.totals);
  assert.equal(zero.totals.manualDiscountCents, 0);
  const cart = [{ inventoryItemId: "x", quantity: 1, effectiveUnitPriceCents: null, discountBps: null }];
  assert.equal(pos.requestHashFor(cart, "CASH", null), pos.requestHashFor(cart, "CASH", null, { saleDiscountBps: null }));
  assert.notEqual(pos.requestHashFor(cart, "CASH", null), pos.requestHashFor(cart, "CASH", null, { saleDiscountBps: 1000 }));
  const sale = await sell({ lines, discountBps: 0 });
  assert.equal(sale.status, 201, sale.text);
  assert.deepEqual([sale.body.sale.discountCents, sale.body.sale.manualDiscountCents, sale.body.sale.saleDiscountBps], [0, 0, null]);
  assertDbChecks();
});

test("bon 10% mixt (2 vânzători + produs Artfest): vânzătorii neutri, Artfest suportă integral; costul Artfest cere confirmare", async () => {
  const lines = [one(ctx.a), one(ctx.b), one(ctx.c)];
  const p = (await preview({ lines, discountBps: 1000 })).body;
  assert.equal(p.canConfirm, true);
  assert.deepEqual([p.totals.listCents, p.totals.discountCents, p.totals.totalPaidCents, p.totals.vendorNetCents], [9000, 900, 8100, 7000]);
  assert.deepEqual([p.discount.eligibleSubtotalCents, p.discount.saleDiscountCents], [9000, 900]);
  const by = Object.fromEntries(p.lines.map((l) => [l.inventoryItemId, l]));
  // Ana 58 lei: reducere 5,80; vânzătorul 50 (declarat); cutie 3; Artfest pune 0,80
  assert.deepEqual([by[ctx.a.id].lineDiscountCents, by[ctx.a.id].lineGrossCents, by[ctx.a.id].vendorNetCents, by[ctx.a.id].accessoriesCents, by[ctx.a.id].commissionCents, by[ctx.a.id].artfestFundedDiscountCents],
    [580, 5220, 5000, 300, 0, 80]);
  assert.deepEqual([by[ctx.b.id].lineDiscountCents, by[ctx.b.id].vendorNetCents, by[ctx.b.id].commissionCents, by[ctx.b.id].artfestFundedDiscountCents], [220, 2000, 0, 20]);
  assert.deepEqual([by[ctx.c.id].lineDiscountCents, by[ctx.c.id].commissionCents, by[ctx.c.id].vendorNetCents], [100, 900, 0]);
  // vânzătorii primesc exact cât fără reducere
  const plain = (await preview({ lines })).body;
  assert.deepEqual(p.vendors.map((v) => [v.vendorId, v.vendorNetCents]), plain.vendors.map((v) => [v.vendorId, v.vendorNetCents]));
  // partea Artfest: 0 + 3 + 9 − 1 = 11 lei; încasat = vânzători + Artfest
  assert.deepEqual([p.totals.artfestCostCents, p.totals.artfest.totalCents], [100, 1100]);
  assert.equal(p.totals.totalPaidCents, p.totals.vendorNetCents + p.totals.artfest.totalCents);
  assert.equal(plain.totals.artfest.totalCents - p.totals.artfest.totalCents, 900, "Artfest suportă exact reducerea");
  assert.deepEqual([p.artfestCost.cents, p.artfestCost.requiresConfirmation], [100, true]);

  // fără confirmare: refuzat, nimic scris
  const stock = snapshotStock();
  const refused = await sell({ lines, discountBps: 1000 });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error || refused.body.code, "artfest_cost_unconfirmed", refused.text);
  assert.equal(fake.tables.artfestFairSale.length, 0);
  assert.deepEqual(snapshotStock(), stock);

  const ok = await sell({ lines, discountBps: 1000, artfestCostConfirmed: true });
  assert.equal(ok.status, 201, ok.text);
  const s = ok.body.sale;
  assert.deepEqual([s.totalPaidCents, s.discountCents, s.manualDiscountCents, s.saleDiscountBps, s.artfestCostConfirmed, s.artfestCostCents, s.vendorNetCents], [8100, 900, 900, 1000, true, 100, 7000]);
  const la = s.lines.find((l) => l.inventoryItemId === ctx.a.id);
  assert.deepEqual([la.financeRule, la.manualDiscount.scope, la.manualDiscount.bps, la.discount.name, la.discount.fundingSource], ["DECLARED_PLUS_MARKUP", "SALE", 1000, "Reducere bon 10%", "ARTFEST"]);
  assert.equal(fake.tables.artfestFairSaleLineDiscount?.length || 0, 0, "reducerea manuală nu creează alocări de reguli");
  assertDbChecks();
});

test("reducere fără cost Artfest (în limita părții Artfest): fără confirmare", async () => {
  const p = (await preview({ lines: [one(ctx.a)], discountBps: 500 })).body;
  // 5% din 58 = 2,90 <= adaosul de 5 lei
  assert.deepEqual([p.totals.discountCents, p.totals.artfestCostCents, p.artfestCost.requiresConfirmation], [290, 0, false]);
  const s = await sell({ lines: [one(ctx.a)], discountBps: 500 });
  assert.equal(s.status, 201, s.text);
  const l = saleLines(s.body.sale.id)[0];
  assert.deepEqual([l.vendorNetCents, l.commissionCents, l.artfestFundedDiscountCents, l.lineGrossCents], [5000, 210, 0, 5510]);
  assertDbChecks();
});

test("reducere pe un produs + bon pe restul; fără cumul pe aceeași linie", async () => {
  const lines = [one(ctx.a, 1, { discountBps: 5000 }), one(ctx.b), one(ctx.c)];
  const p = (await preview({ lines, discountBps: 1000 })).body;
  const by = Object.fromEntries(p.lines.map((l) => [l.inventoryItemId, l]));
  // Ana 50% pe produs (doar ea), bonul 10% pe Ion + Artfest: 10% din 32 = 3,20 => 2,20 + 1,00
  assert.deepEqual([by[ctx.a.id].manualDiscount.scope, by[ctx.a.id].lineDiscountCents, by[ctx.a.id].vendorNetCents, by[ctx.a.id].artfestFundedDiscountCents], ["LINE", 2900, 5000, 2400]);
  assert.deepEqual([by[ctx.b.id].manualDiscount.scope, by[ctx.b.id].lineDiscountCents], ["SALE", 220]);
  assert.deepEqual([by[ctx.c.id].manualDiscount.scope, by[ctx.c.id].lineDiscountCents], ["SALE", 100]);
  assert.equal(p.discount.eligibleSubtotalCents, 3200);
  const s = await sell({ lines, discountBps: 1000, artfestCostConfirmed: true });
  assert.equal(s.status, 201, s.text);
  assert.equal(s.body.sale.vendorNetCents, 7000);
  assertDbChecks();
});

test("reducerile existente sunt respectate: bonul sare linia cu reducere / preț redus; reducerea pe produs e refuzată", async () => {
  fake.seed("artfestFairDiscount", [{
    fairId: ctx.fair.id, name: "Reducere Ion", type: "PERCENT", percentBps: 1000, amountCents: null, scope: "INVENTORY_ITEM",
    inventoryItemId: ctx.b.id, vendorId: null, fundingSource: "VENDOR", status: "ACTIVE", approvedAt: new Date(), approvedById: ctx.admin.id,
  }]);
  const p = (await preview({ lines: [one(ctx.a), one(ctx.b)], discountBps: 1000 })).body;
  const by = Object.fromEntries(p.lines.map((l) => [l.inventoryItemId, l]));
  assert.deepEqual([by[ctx.b.id].saleDiscountSkipped, by[ctx.b.id].manualDiscount ?? null, by[ctx.b.id].discount.name, by[ctx.b.id].lineDiscountCents], [true, null, "Reducere Ion", 220]);
  assert.equal(p.discount.eligibleSubtotalCents, 5800, "doar Ana");
  assert.equal(p.discount.skippedLines, 1);
  // pe produs: refuzat (fără cumul)
  const line = (await preview({ lines: [one(ctx.b, 1, { discountBps: 1000 })] })).body;
  assert.equal(line.canConfirm, false);
  assert.ok(line.problems[0].reasons.includes("discount_not_cumulative"));
  const refused = await sell({ lines: [one(ctx.b, 1, { discountBps: 1000 })] });
  assert.equal(refused.status, 409);
  // prețul introdus sub etichetă = reducere existentă (pe vânzător): același refuz
  const manual = (await preview({ lines: [one(ctx.a, 1, { effectiveUnitPriceCents: 5500, discountBps: 1000 })] })).body;
  assert.ok(manual.problems[0].reasons.includes("discount_not_cumulative"));
  // prețul peste etichetă (confirmat) nu e reducere: reducerea procentuală se aplică pe el
  const above = (await preview({ lines: [one(ctx.a, 1, { effectiveUnitPriceCents: 6000, aboveLabelConfirmed: true, discountBps: 1000 })] })).body;
  assert.equal(above.canConfirm, true, JSON.stringify(above.problems));
  assert.deepEqual([above.lines[0].lineDiscountCents, above.lines[0].vendorNetCents], [600, 5000]);
  assert.equal(fake.tables.artfestFairSale.length, 0);
});

test("rotunjiri: bon 15% pe 3 × 11,11 = 5,00 lei, împărțit 1,67 + 1,67 + 1,66; linia cu cantitate: 12,5%", async () => {
  // aceeași valoare pe trei linii (produse diferite cu același preț) => banii rămași în ordinea coșului
  inv(ctx.e.id).finalPriceCents = 1111;
  inv(ctx.e.id).labelPriceCents = 1111;
  inv(ctx.d.id).finalPriceCents = 1111;
  inv(ctx.d.id).labelPriceCents = 1111;
  const p = (await preview({ lines: [one(ctx.g), one(ctx.e), one(ctx.d)], discountBps: 1500 })).body;
  assert.equal(p.discount.saleDiscountCents, 500, "round_half_up(33,33 × 15%) = 5,00");
  assert.deepEqual(p.lines.map((l) => l.lineDiscountCents).sort((x, y) => y - x), [167, 167, 166]);
  assert.equal(p.lines.reduce((s, l) => s + l.lineDiscountCents, 0), 500);
  assert.equal(p.totals.totalPaidCents, 3333 - 500);
  // alocarea proporțională exactă și deterministă
  assert.deepEqual(pos.allocateProportional(500, [1111, 1111, 1111]), [167, 167, 166]);
  assert.deepEqual(pos.allocateProportional(1, [1, 1]), [1, 0]);
  assert.deepEqual(pos.allocateProportional(7, [3, 0, 4]), [3, 0, 4]);
  // pe produs, cantitate 3: 12,5% din 33,33 = 4,16625 => 4,17
  const q = (await preview({ lines: [one(ctx.g, 3, { discountBps: 1250 })] })).body;
  assert.deepEqual([q.lines[0].lineDiscountCents, q.lines[0].lineGrossCents, q.lines[0].effectiveUnitPriceCents], [417, 2916, 972]);
  const s = await sell({ lines: [one(ctx.g, 3, { discountBps: 1250 })], artfestCostConfirmed: true });
  assert.equal(s.status, 201, s.text);
  assertDbChecks();
});

test("50% și 100%: vânzătorul neutru; la 100% clientul plătește 0 și Artfest suportă tot", async () => {
  const lines = [one(ctx.a), one(ctx.c)];
  const half = (await preview({ lines, discountBps: 5000 })).body;
  assert.deepEqual([half.totals.totalPaidCents, half.totals.vendorNetCents, half.totals.discountCents], [3400, 5000, 3400]);
  const full = (await preview({ lines, discountBps: 10000 })).body;
  assert.deepEqual([full.totals.totalPaidCents, full.totals.vendorNetCents, full.totals.discountCents], [0, 5000, 6800]);
  // Artfest: cutie 3 + adaos 5 + pungă 10 pierdute; costul Artfest = 50 + 3 (vânzătorul + cutia)
  assert.deepEqual([full.totals.artfestCostCents, full.totals.artfest.totalCents], [5300, -5000]);
  assert.equal(full.totals.totalPaidCents, full.totals.vendorNetCents + full.totals.artfest.totalCents);
  const s = await sell({ lines, discountBps: 10000, artfestCostConfirmed: true }, "full-100");
  assert.equal(s.status, 201, s.text);
  assert.deepEqual([s.body.sale.totalPaidCents, s.body.sale.cashCents, s.body.sale.vendorNetCents], [0, 0, 5000]);
  const own = saleLines(s.body.sale.id).find((l) => !l.vendorId);
  assert.deepEqual([own.lineGrossCents, own.commissionCents, own.effectiveUnitPriceCents], [0, 0, 0]);
  assertDbChecks();
});

test("DISCOUNTED_COMMISSION la baza (36 < 36,66): vânzătorul 32,40 rămâne și cu reducerea", async () => {
  const p = (await preview({ lines: [one(ctx.d, 1, { discountBps: 2000 })] })).body;
  const l = p.lines[0];
  assert.deepEqual([l.financeRule, l.lineDiscountCents, l.lineGrossCents, l.vendorNetCents, l.commissionCents, l.artfestFundedDiscountCents], ["DISCOUNTED_COMMISSION", 720, 2880, 3240, 0, 360]);
  const s = await sell({ lines: [one(ctx.d, 1, { discountBps: 2000 })], artfestCostConfirmed: true });
  assert.equal(s.status, 201, s.text);
  assertDbChecks();
});

test("procent invalid => 400 (peste 100%, negativ, zecimale peste 2, text)", async () => {
  for (const bad of [10001, -1, 12.5, "10%", "abc", true]) {
    const r = await preview({ lines: [one(ctx.a)], discountBps: bad });
    assert.equal(r.status, 400, `bon ${JSON.stringify(bad)}`);
    const rl = await preview({ lines: [one(ctx.a, 1, { discountBps: bad })] });
    assert.equal(rl.status, 400, `linie ${JSON.stringify(bad)}`);
  }
  assert.equal((await sell({ lines: [one(ctx.a)], discountBps: 10001 })).status, 400);
  assert.equal(fake.tables.artfestFairSale.length, 0);
});

test("modificare / eliminare înainte de încasare: încasarea folosește exact cererea finală", async () => {
  // preview cu 20%, apoi 10%, apoi fără: serverul recalculează la încasare
  assert.equal((await preview({ lines: [one(ctx.a)], discountBps: 2000 })).body.totals.discountCents, 1160);
  assert.equal((await preview({ lines: [one(ctx.a)], discountBps: 1000 })).body.totals.discountCents, 580);
  const s = await sell({ lines: [one(ctx.a)] });
  assert.equal(s.status, 201);
  assert.deepEqual([s.body.sale.discountCents, s.body.sale.totalPaidCents], [0, 5800]);
});

test("idempotență: aceeași cheie + aceeași reducere => aceeași vânzare; altă reducere => 409", async () => {
  const body = { lines: [one(ctx.a), one(ctx.c)], discountBps: 1000, artfestCostConfirmed: true };
  const first = await sell(body, "idem-key-0001");
  assert.equal(first.status, 201, first.text);
  const replay = await sell(body, "idem-key-0001");
  assert.equal(replay.status, 200, replay.text);
  assert.equal(replay.body.sale.id, first.body.sale.id);
  assert.equal(fake.tables.artfestFairSale.length, 1);
  assert.equal((await sell({ ...body, discountBps: 2000 }, "idem-key-0001")).status, 409);
  assert.equal((await sell({ ...body, discountBps: undefined }, "idem-key-0001")).status, 409);
  assert.deepEqual([inv(ctx.a.id).soldQty, inv(ctx.c.id).soldQty], [1, 1]);
});

/* ============================== retururi, decont, rapoarte ============================== */

test("retur parțial și anulare: clientul primește cât a plătit; vânzătorul inversat = declarat; stocul revine", async () => {
  const s = await sell({ lines: [one(ctx.a, 2), one(ctx.c)], discountBps: 1000, artfestCostConfirmed: true });
  assert.equal(s.status, 201, s.text);
  const la = s.body.sale.lines.find((l) => l.inventoryItemId === ctx.a.id);
  // 10% din 126 = 12,60: Ana 11,60, pungă 1,00
  assert.deepEqual([la.lineDiscountCents, la.lineGrossCents, la.vendorNetCents, la.artfestFundedDiscountCents], [1160, 10440, 10000, 160]);
  const r = await call("POST", `${POS}/sales/${s.body.sale.id}/returns`, {
    as: ctx.admin, key: "return-key-0001", body: { reason: "client", refundMethod: "CASH", lines: [{ saleLineId: la.id, quantity: 1, disposition: "RESTOCKED" }] },
  });
  assert.equal(r.status, 201, r.text);
  const rl = fake.tables.artfestFairSaleReturnLine[0];
  assert.deepEqual([rl.refundCents, rl.commissionReversedCents, rl.accessoriesReversedCents, rl.artfestFundedReversedCents, rl.vendorNetReversedCents], [5220, 0, 300, 80, 5000]);
  assert.equal(inv(ctx.a.id).availableQty, 19);

  // a doua vânzare, anulată integral
  const s2 = await sell({ lines: [one(ctx.b), one(ctx.c)], discountBps: 5000, artfestCostConfirmed: true });
  assert.equal(s2.status, 201, s2.text);
  const v = await call("POST", `${POS}/sales/${s2.body.sale.id}/void`, { as: ctx.admin, key: "void-key-0001", body: { reason: "greșeală casier" } });
  assert.equal(v.status, 201, v.text);
  const voidLines = fake.tables.artfestFairSaleReturnLine.filter((x) => x.returnId === fake.tables.artfestFairSaleReturn.at(-1).id);
  assert.equal(voidLines.reduce((t, x) => t + x.refundCents, 0), s2.body.sale.totalPaidCents);
  assert.equal(voidLines.reduce((t, x) => t + x.vendorNetReversedCents, 0), s2.body.sale.vendorNetCents);
  assert.deepEqual([inv(ctx.b.id).availableQty, inv(ctx.c.id).availableQty], [10, 29]);
  assertDbChecks();
});

test("decont + rapoarte: vânzătorul primește suma de bază; costul Artfest separat; raportul zilei consistent", async () => {
  const s = await sell({ lines: [one(ctx.a), one(ctx.b), one(ctx.c)], discountBps: 1000, artfestCostConfirmed: true });
  assert.equal(s.status, 201, s.text);

  const rep = (await call("GET", `${POS}/reports/daily`, { as: ctx.admin })).body;
  assert.equal(rep.consistent, true, JSON.stringify(rep.consistency || rep));
  assert.equal(rep.artfest.day.totalCents, rep.netCollectedCents - rep.dayVendorNetCents);
  assert.equal(rep.artfestFundedDiscountCents, 100);

  // vânzătorul vede reducerea marcată „Artfest” și suma lui neschimbată
  const mine = (await call("GET", `${VND}/sales`, { as: ctx.u1 })).body.items;
  assert.equal(mine.length, 1);
  assert.deepEqual([mine[0].vendorNetCents, mine[0].lineDiscountCents, mine[0].discount.fundingSource, mine[0].discount.name], [5000, 580, "ARTFEST", "Reducere bon 10%"]);

  const st = await call("POST", `${ADM}/settlements`, { as: ctx.admin, body: { vendorId: ctx.v1.id, periodFrom: day(-1), periodTo: day(1) } });
  assert.equal(st.status, 201, st.text);
  assert.deepEqual([st.body.item.vendorNetCents, st.body.item.finalDueCents, st.body.item.accessoriesCents], [5000, 5000, 300]);
  // intrarea decontului: suma vânzătorului = suma de bază
  const entries = (fake.tables.artfestFairSettlementEntry || []).filter((e) => e.settlementId === st.body.item.id);
  assert.equal(entries.length, 1);
  assert.deepEqual([entries[0].grossCents, entries[0].commissionCents, entries[0].accessoriesCents, entries[0].vendorNetCents], [5220, 0, 300, 5000]);
  // detaliul decontului arată costul Artfest pe linie
  const detail = await call("GET", `${ADM}/settlements/${st.body.item.id}`, { as: ctx.admin });
  assert.equal(detail.status, 200, detail.text);
  const dl = JSON.stringify(detail.body);
  assert.ok(dl.includes('"artfestFundedDiscountCents":80'), "costul Artfest vizibil în decont");
  const st2 = await call("POST", `${ADM}/settlements`, { as: ctx.admin, body: { vendorId: ctx.v2.id, periodFrom: day(-1), periodTo: day(1) } });
  assert.equal(st2.status, 201, st2.text);
  assert.deepEqual([st2.body.item.vendorNetCents, st2.body.item.finalDueCents], [2000, 2000]);
  assertDbChecks();
});

/* ============================== funcții pure ============================== */

test("applyArtfestDiscount: vânzătorul neutru și identitatea sumelor pentru orice reducere", async () => {
  const { computeLine } = pos;
  for (const [declared, acc, q, list] of [[5000, 300, 1, 5800], [2000, 0, 3, 2200], [3333, 0, 2, 3600], [1000, 250, 7, 1350]]) {
    const c0 = computeLine({ listUnitPriceCents: list, quantity: q, commissionBps: 1000, accessoriesUnitCents: acc, declaredUnitPriceCents: declared, markupBps: 1000 });
    for (const bps of [1, 1000, 3333, 5000, 9999, 10000]) {
      const d = pos.percentOfCents(c0.lineGrossCents, bps);
      const c = pos.applyArtfestDiscount(c0, d, "LINE", bps);
      if (d === 0) continue;
      assert.equal(c.vendorNetCents, c0.vendorNetCents);
      assert.equal(c.lineGrossCents + d, c0.lineGrossCents);
      assert.equal(c.vendorNetCents, c.lineGrossCents - c.commissionCents - c.accessoriesCents + c.artfestFundedDiscountCents);
      assert.ok(c.commissionCents >= 0 && c.artfestFundedDiscountCents >= 0 && (c.commissionCents === 0 || c.artfestFundedDiscountCents === 0));
      assert.ok(c.artfestFundedDiscountCents <= d);
      assert.equal(c.commissionCents - c.artfestFundedDiscountCents, c0.commissionCents - d, "Artfest suportă exact reducerea");
    }
  }
});
