// scripts/salesChannelHistoricalReport.mjs
//
// DOAR CITIRE. Clasificarea comenzilor existente (anterioare câmpului Order.salesChannel), ca decizia
// privind o eventuală completare să se ia pe date verificate, nu presupuse. Nu scrie nimic.
//
//   node scripts/salesChannelHistoricalReport.mjs            -> sumar
//   node scripts/salesChannelHistoricalReport.mjs --list     -> + id-urile comenzilor neclasificabile
//
// Reguli (din codul care a creat comenzile; nu a existat NICIODATĂ un checkout pe domeniul propriu, deci
// nicio comandă istorică nu poate fi OWN_STORE):
//   - MARKETPLACE sigur: comanda are client (userId) sau e comandă fără cont (isGuestOrder) - doar
//     checkout-ul marketplace și acceptarea ofertelor creează astfel de comenzi - ȘI niciun shipment al ei
//     nu e marcat VENDOR_MANUAL în comisionul fixat;
//   - NECLASIFICAT: fără client și fără isGuestOrder (forma comenzilor manuale ale furnizorului, dar și a
//     unor eventuale date vechi / de test) sau cu semnale contradictorii. Rămân separate, fără atribuire.

import "dotenv/config";
import { pathToFileURL } from "node:url";

/** Clasificarea unei comenzi (pur). */
export function classifyHistoricalOrder(order, { manualSnapshotOrderIds = new Set() } = {}) {
  if (order.salesChannel) return { kind: "already_set", channel: order.salesChannel };
  const marketplaceShape = Boolean(order.userId) || order.isGuestOrder === true;
  const manualSignal = manualSnapshotOrderIds.has(String(order.id));
  if (marketplaceShape && !manualSignal) return { kind: "marketplace_confirmed", channel: "MARKETPLACE" };
  if (!marketplaceShape && manualSignal) return { kind: "unclassified", reason: "manual_snapshot" };
  if (marketplaceShape && manualSignal) return { kind: "unclassified", reason: "contradictory" };
  return { kind: "unclassified", reason: "no_customer_no_guest" };
}

async function main() {
  const list = process.argv.includes("--list");
  const { PrismaClient, Prisma } = await import("@prisma/client");
  const hasField = Prisma.dmmf?.datamodel?.models?.find((m) => m.name === "Order")?.fields?.some((f) => f.name === "salesChannel");
  const prisma = new PrismaClient();
  try {
    const orders = await prisma.order.findMany({
      select: { id: true, orderNumber: true, userId: true, isGuestOrder: true, createdAt: true, ...(hasField ? { salesChannel: true } : {}) },
      orderBy: { createdAt: "asc" },
    });
    const manual = await prisma.shipmentCommissionSnapshot
      .findMany({ where: { attributionSource: "VENDOR_MANUAL" }, select: { orderId: true } })
      .catch(() => []);
    const manualSnapshotOrderIds = new Set(manual.map((m) => String(m.orderId)));

    const counts = {};
    const unclassified = [];
    for (const o of orders) {
      const c = classifyHistoricalOrder(o, { manualSnapshotOrderIds });
      const key = c.kind === "unclassified" ? `unclassified:${c.reason}` : c.kind;
      counts[key] = (counts[key] || 0) + 1;
      if (c.kind === "unclassified") unclassified.push(`${o.orderNumber} (${o.id}) ${o.createdAt.toISOString()} ${c.reason}`);
    }
    console.log(`Comenzi: ${orders.length}${hasField ? "" : " (clientul Prisma nu cunoaște încă salesChannel)"}`);
    console.log(JSON.stringify(counts, null, 2));
    if (list && unclassified.length) console.log(unclassified.join("\n"));
    console.log("Doar citire: nu s-a scris nimic.");
  } finally {
    await prisma.$disconnect();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}
