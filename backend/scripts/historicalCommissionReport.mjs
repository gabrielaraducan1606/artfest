// backend/scripts/historicalCommissionReport.mjs
//
// RAPORT READ-ONLY: comenzi nefinalizate, plasate înainte de snapshot-ul de comision, și procentul
// care li se va aplica la livrare (regula veche, la data comenzii - niciodată noul Basic 12%).
//
// De verificat manual: `fara_abonament` = vânzătorul nu avea niciun abonament la data comenzii, deci
// procentul nu poate fi dedus; dacă nu se decide altceva, comisionul e 0%.
//
// Doar SELECT, într-o tranzacție READ ONLY. Fără nume, emailuri sau adrese în rezultat.
// Rulare (din backend/):
//   node scripts/historicalCommissionReport.mjs --print-target-only
//   node scripts/historicalCommissionReport.mjs --expect-host=<gazda> [--details]

import dotenv from "dotenv";

dotenv.config({ quiet: true });

const args = process.argv.slice(2);
const expectedHost = args.find((a) => a.startsWith("--expect-host="))?.split("=")[1];

let host = null;
try {
  host = new URL(process.env.DATABASE_URL || "").hostname;
} catch {
  console.error("DATABASE_URL lipsește sau nu e un URL valid.");
  process.exit(2);
}
console.error(`[historicalCommissionReport] țintă: ${host} (doar citire)`);
if (args.includes("--print-target-only")) process.exit(0);
if (expectedHost !== host) {
  console.error("Confirmă baza cu --expect-host=<gazda>. Nu se face nicio conexiune.");
  process.exit(2);
}

const { prisma } = await import("../src/db.js");
const { loadEffectivePlanResolver } = await import("../src/services/effectivePlan.js");

try {
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;

      const [{ exists: hasSnapshots }] = await tx.$queryRaw`
        SELECT to_regclass('"ShipmentCommissionSnapshot"') IS NOT NULL AS "exists"`;
      const snapshotIds = hasSnapshots
        ? (await tx.$queryRaw`SELECT "shipmentId" FROM "ShipmentCommissionSnapshot"`).map((r) => r.shipmentId)
        : [];

      const shipments = await tx.shipment.findMany({
        where: {
          direction: "OUTBOUND",
          vendorEarningEntry: null,
          status: { notIn: ["RETURNED", "REFUSED"] },
          order: { status: { not: "CANCELLED" } },
        },
        select: {
          id: true, vendorId: true, status: true, createdAt: true, vendorReferralCommissionOverrideBps: true,
          order: { select: { orderNumber: true, paymentMethod: true, status: true, createdAt: true } },
          items: { select: { price: true, qty: true } },
        },
        orderBy: { createdAt: "asc" },
      });

      const known = new Set(snapshotIds);
      const historical = shipments.filter((s) => !known.has(s.id));
      const planAt = await loadEffectivePlanResolver(historical.map((s) => s.vendorId), { db: tx });

      const rows = historical.map((s) => {
        const plan = planAt(s.vendorId, s.order.createdAt);
        return {
          orderNumber: s.order.orderNumber,
          shipmentId: s.id,
          vendorId: s.vendorId,
          paymentMethod: s.order.paymentMethod,
          shipmentStatus: s.status,
          placedAt: s.order.createdAt,
          productsTotal: Math.round(s.items.reduce((t, i) => t + Number(i.price) * i.qty, 0) * 100) / 100,
          situation: plan.isHistoricalWithoutPlan ? "fara_abonament" : "plan_cunoscut",
          planCode: plan.isHistoricalWithoutPlan ? null : plan.planCode,
          planPercent: plan.artfestOrdersBps / 100,
          ownSalePercent: s.vendorReferralCommissionOverrideBps == null ? null : s.vendorReferralCommissionOverrideBps / 100,
        };
      });

      const summary = {};
      for (const r of rows) {
        const key = `${r.paymentMethod} | ${r.situation} | ${r.planCode ?? "-"} ${r.planPercent}%`;
        summary[key] ??= { shipments: 0, vendors: new Set(), productsTotal: 0 };
        summary[key].shipments += 1;
        summary[key].vendors.add(r.vendorId);
        summary[key].productsTotal = Math.round((summary[key].productsTotal + r.productsTotal) * 100) / 100;
      }
      for (const s of Object.values(summary)) s.vendors = s.vendors.size;

      console.log(JSON.stringify({ host, hasSnapshots, summary, ...(args.includes("--details") ? { rows } : {}) }, null, 2));
    },
    { timeout: 60_000, maxWait: 20_000 }
  );
} finally {
  await prisma.$disconnect();
}
