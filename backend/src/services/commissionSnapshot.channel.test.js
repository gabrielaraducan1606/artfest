// src/services/commissionSnapshot.channel.test.js
//
// Canalul de vânzare (Order.salesChannel / ShipmentCommissionSnapshot.salesChannel) și politica pe canal:
//   - canalul îl stabilește RUTA care creează comanda (constante în cod), nu clientul;
//   - procentul vine din politica în vigoare LA PLASARE; lipsa canalului nu dă niciodată 0%;
//   - politicile existente (actuală / unică) calculează EXACT ca înainte, cu sau fără canal;
//   - fără migrație (client vechi) câmpul nu se scrie: comanda se salvează ca azi.
//
// Rulare: npm run -s test:backend:file -- src/services/commissionSnapshot.channel.test.js

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://test:test@127.0.0.1:5/blocat";

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildCommissionSnapshot, saveCommissionSnapshots } from "./commissionSnapshot.js";
import { SALES_CHANNELS, orderSalesChannelData, setSalesChannelSupportedForTests } from "../lib/salesChannel.js";
import {
  CHANNEL_COMMISSION_POLICY_VERSION as CHANNEL,
  FLAT_COMMISSION_POLICY_VERSION as FLAT,
  COMMISSION_POLICIES,
} from "../config/commissionPolicy.js";
import { ratesUnderPolicy } from "./commissionPolicy.js";
import { PLAN_COMMISSIONS } from "../config/subscriptionPlans.js";

afterEach(() => setSalesChannelSupportedForTests(null));

const shipment = { id: "sh1", orderId: "o1", vendorId: "v1", serviceId: "s1" };
const items = [{ productId: "p1", price: 100, qty: 2, platformDiscountAmount: 0, vendorDiscountAmount: 0 }];

function terms(version, planCode) {
  const policy = { ...COMMISSION_POLICIES[version], version };
  return {
    planId: `plan-${planCode}`,
    planCode,
    planName: planCode,
    vatStatus: null,
    vatRate: 0,
    commissionPolicyVersion: version,
    commissionFlat: policy.flat === true,
    ...ratesUnderPolicy(policy, planCode, PLAN_COMMISSIONS[planCode]),
  };
}

test("politica pe canal: Pro pe domeniul propriu 0%, în marketplace 5%; comenzile manuale 0%", () => {
  const t = terms(CHANNEL, "pro");
  const own = buildCommissionSnapshot({ shipment, items, terms: t, salesChannel: SALES_CHANNELS.OWN_STORE });
  const mkt = buildCommissionSnapshot({ shipment, items, terms: t, salesChannel: SALES_CHANNELS.MARKETPLACE });
  const manual = buildCommissionSnapshot({ shipment, items, terms: t, salesChannel: SALES_CHANNELS.VENDOR_MANUAL, isManualOrder: true });
  assert.deepEqual([own.commissionBps, own.commissionAmount, own.salesChannel, own.rulesVersion], [0, 0, "OWN_STORE", CHANNEL]);
  assert.deepEqual([mkt.commissionBps, mkt.commissionAmount, mkt.salesChannel], [500, 10, "MARKETPLACE"]);
  assert.deepEqual([manual.commissionBps, manual.commissionAmount, manual.salesChannel, manual.attributionSource], [0, 0, "VENDOR_MANUAL", "VENDOR_MANUAL"]);
  // Basic: tot 0% pentru comenzile manuale, 5% în marketplace
  const basic = terms(CHANNEL, "basic");
  assert.equal(buildCommissionSnapshot({ shipment, items, terms: basic, salesChannel: SALES_CHANNELS.VENDOR_MANUAL, isManualOrder: true }).commissionAmount, 0);
  assert.equal(buildCommissionSnapshot({ shipment, items, terms: basic, salesChannel: SALES_CHANNELS.MARKETPLACE }).commissionAmount, 10);
  assert.equal(own.earning.commissionPolicyVersion, CHANNEL);
  assert.equal(own.earning.salesChannel, "OWN_STORE");
});

test("canal lipsă sau invalid la o comandă nouă: plasarea e refuzată, niciun procent arbitrar", () => {
  const t = terms(CHANNEL, "business");
  for (const salesChannel of [undefined, null]) {
    assert.throws(() => buildCommissionSnapshot({ shipment, items, terms: t, salesChannel }), /commission_sales_channel_required/, String(salesChannel));
  }
  for (const salesChannel of ["own_store", "ALTCEVA", ""]) {
    assert.throws(() => buildCommissionSnapshot({ shipment, items, terms: t, salesChannel }), /commission_sales_channel_invalid/, salesChannel);
    // și sub politicile existente: un canal trimis trebuie să fie valid
    assert.throws(() => buildCommissionSnapshot({ shipment, items, terms: terms(FLAT, "pro"), salesChannel }), /commission_sales_channel_invalid/);
  }
});

test("transportul și procesarea plăților nu intră în baza comisionului (nici pe canal)", () => {
  const t = terms(CHANNEL, "basic");
  const cheap = buildCommissionSnapshot({ shipment: { ...shipment, price: 0 }, items, terms: t, salesChannel: "MARKETPLACE" });
  const shipped = buildCommissionSnapshot({ shipment: { ...shipment, price: 35, stripeFeeAllocated: 4.2 }, items, terms: t, salesChannel: "MARKETPLACE" });
  assert.deepEqual([shipped.commissionBase, shipped.commissionAmount], [cheap.commissionBase, cheap.commissionAmount]);
  assert.equal(shipped.commissionAmount, 10);
});

test("politicile existente calculează identic cu sau fără canal (regresie)", () => {
  for (const [version, plan] of [[FLAT, "pro"], [FLAT, "basic"], ["2026-12", "pro"], ["2026-12", "basic"]]) {
    const t = terms(version, plan);
    const without = buildCommissionSnapshot({ shipment, items, terms: t });
    const withChannel = buildCommissionSnapshot({ shipment, items, terms: t, salesChannel: SALES_CHANNELS.MARKETPLACE });
    const strip = ({ salesChannel, earning, ...rest }) => ({ ...rest, earning: { ...earning, salesChannel: undefined } });
    assert.deepEqual(strip(withChannel), strip(without), `${version}/${plan}`);
    assert.equal(without.salesChannel, null);
  }
  // politica unică: versiunea fixată rămâne cea de azi
  assert.equal(buildCommissionSnapshot({ shipment, items, terms: terms(FLAT, "pro") }).rulesVersion, FLAT);
});

test("salvarea: fără migrație câmpul salesChannel nu se trimite; după migrație se scrie", async () => {
  const row = buildCommissionSnapshot({ shipment, items, terms: terms(FLAT, "pro"), salesChannel: SALES_CHANNELS.MARKETPLACE });
  const writes = [];
  const tx = { shipmentCommissionSnapshot: { createMany: async ({ data }) => writes.push(data) } };

  setSalesChannelSupportedForTests(false);
  await saveCommissionSnapshots(tx, [row]);
  assert.equal("salesChannel" in writes[0][0], false);
  assert.deepEqual(orderSalesChannelData(SALES_CHANNELS.MARKETPLACE), {});

  setSalesChannelSupportedForTests(true);
  await saveCommissionSnapshots(tx, [row]);
  assert.equal(writes[1][0].salesChannel, "MARKETPLACE");
  assert.deepEqual(orderSalesChannelData(SALES_CHANNELS.OWN_STORE), { salesChannel: "OWN_STORE" });
  assert.throws(() => orderSalesChannelData("ALTCEVA"), /sales_channel_invalid/);
});

test("rutele care creează comenzi stabilesc canalul din cod; OWN_STORE apare doar în checkout-ul domeniului propriu", () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
  const checkout = read("../routes/chekoutRoutes.js");
  assert.equal((checkout.match(/orderSalesChannelData\(SALES_CHANNELS\.MARKETPLACE\)/g) || []).length, 2, "checkout cont + fără cont");
  assert.equal((checkout.match(/salesChannel: SALES_CHANNELS\.MARKETPLACE/g) || []).length, 2, "snapshot cont + fără cont");
  const quotes = read("../routes/assistantRoutes/assistant/assistantQuotesRoutes.js");
  assert.match(quotes, /orderSalesChannelData\(SALES_CHANNELS\.MARKETPLACE\)/);
  assert.match(quotes, /salesChannel: SALES_CHANNELS\.MARKETPLACE/);
  const manual = read("../routes/vendorOrdersRoutes.js");
  assert.match(manual, /orderSalesChannelData\(SALES_CHANNELS\.VENDOR_MANUAL\)/);
  assert.match(manual, /salesChannel: SALES_CHANNELS\.VENDOR_MANUAL/);
  // nicio rută nu citește canalul din cerere
  for (const source of [checkout, quotes, manual]) {
    assert.doesNotMatch(source, /req\.(body|query|params)\??\.salesChannel/);
    assert.doesNotMatch(source, /SALES_CHANNELS\.OWN_STORE/);
  }
});

test("canalul nu se schimbă după plasare: nicio actualizare de comandă / snapshot nu scrie salesChannel sau procentul", async () => {
  const { readdirSync, statSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = fileURLToPath(new URL("../", import.meta.url));
  const writers = [];
  const snapshotWriters = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".js") && !p.endsWith(".test.js")) {
        const src = readFileSync(p, "utf8");
        // orice update / upsert de comandă care menționează salesChannel în blocul lui
        for (const m of src.matchAll(/\.order\.(update|updateMany|upsert)\(\{[\s\S]{0,600}?\}\);/g)) {
          if (/salesChannel/.test(m[0])) writers.push(p);
        }
        if (/shipmentCommissionSnapshot\.(update|updateMany|upsert|delete|deleteMany)\(/.test(src)) snapshotWriters.push(p);
      }
    }
  };
  walk(root);
  assert.deepEqual(writers, [], "salesChannel se scrie doar la crearea comenzii");
  assert.deepEqual(snapshotWriters, [], "comisionul fixat la plasare nu se modifică");

  // comanda manuală: corpul cererii e validat de zod (câmpurile necunoscute, ex. salesChannel, sunt eliminate),
  // iar canalul e constanta VENDOR_MANUAL; ruta nu creează și nu modifică alte comenzi
  const manual = readFileSync(new URL("../routes/vendorOrdersRoutes.js", import.meta.url), "utf8");
  assert.match(manual, /ManualOrderInput\.parse\(req\.body/);
  assert.doesNotMatch(manual.slice(manual.indexOf("const ManualOrderInput"), manual.indexOf("const ManualOrderInput") + 4000), /passthrough\(\)/);
  // oferta acceptată în marketplace: canalul MARKETPLACE, constant (nu manual)
  const quotes = readFileSync(new URL("../routes/assistantRoutes/assistant/assistantQuotesRoutes.js", import.meta.url), "utf8");
  assert.doesNotMatch(quotes, /SALES_CHANNELS\.VENDOR_MANUAL/);
  const checkout = readFileSync(new URL("../routes/chekoutRoutes.js", import.meta.url), "utf8");
  assert.doesNotMatch(checkout, /SALES_CHANNELS\.VENDOR_MANUAL/);
});
