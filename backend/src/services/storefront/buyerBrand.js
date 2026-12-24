// backend/src/services/storefront/buyerBrand.js
//
// Identitatea afișată cumpărătorului în emailurile despre o comandă (confirmarea plății, expirare, rambursare,
// rambursare automată). Aceeași regulă ca emailul de anulare al comenzilor fără cont (orderMessaging.js):
//  - salesChannel = OWN_STORE: numele magazinului (profilul magazinului, apoi titlul serviciului, apoi numele
//    vânzătorului), fără logo Artfest și fără linkuri spre marketplace;
//  - orice altceva (inclusiv comenzi vechi fără salesChannel): Artfest, neschimbat.
// Expeditorul tehnic rămâne adresa Artfest verificată (SPF/DKIM); se schimbă doar numele afișat. Mențiunea
// operatorului plății rămâne Artfest: plata se face pe contul Artfest.

import { prisma as defaultPrisma } from "../../db.js";
import { SALES_CHANNELS } from "../../lib/salesChannel.js";

export const ARTFEST_BRAND = Object.freeze({ ownStore: false, storeName: null });

const cleanName = (value) => String(value || "").replace(/[\r\n<>"\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);

/** @returns {Promise<{ ownStore: boolean, storeName: string|null }>} */
export async function buyerBrand(order, { db = defaultPrisma } = {}) {
  if (!order?.id) return ARTFEST_BRAND;
  try {
    const channel = order.salesChannel !== undefined
      ? order.salesChannel
      : (await db.order.findUnique({ where: { id: String(order.id) }, select: { salesChannel: true } }))?.salesChannel;
    if (channel !== SALES_CHANNELS.OWN_STORE) return ARTFEST_BRAND;

    const shipments = await db.shipment.findMany({
      where: { orderId: String(order.id) },
      select: { direction: true, service: { select: { title: true, profile: { select: { displayName: true } } } }, vendor: { select: { displayName: true } } },
    });
    const names = [
      ...new Set(
        shipments
          .filter((s) => s.direction !== "RETURN")
          .map((s) => cleanName(s.service?.profile?.displayName || s.service?.title || s.vendor?.displayName))
          .filter(Boolean)
      ),
    ];
    // comandă de pe site-ul propriu: un singur magazin; fără nume sigur -> emailul rămâne neutru (Artfest)
    return names.length === 1 ? { ownStore: true, storeName: names[0] } : ARTFEST_BRAND;
  } catch (error) {
    console.warn("[buyer brand] identitatea magazinului nu a putut fi citită:", order.id, error?.message || error);
    return ARTFEST_BRAND;
  }
}
