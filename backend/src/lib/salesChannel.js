// backend/src/lib/salesChannel.js
//
// Canalul COMERCIAL în care o comandă este FINALIZATĂ - baza politicii de comision pe canal
// (config/commissionPolicy.js). Diferit de:
//   - ShipmentCommissionSnapshot.orderChannel (ARTFEST / OWN / MIXED: cine a adus comanda, pe regulile vechi);
//   - attributionSource (sursa traficului: Artfest, influencer, link / cod propriu...).
// Ambele rămân doar pentru statistici și marketing.
//
// REGULĂ: canalul îl decide EXCLUSIV ruta serverului care creează comanda - nu se citește niciodată din
// body, query, header, cookie sau alt câmp trimis de browser:
//   - checkout-ul marketplace (chekoutRoutes) și acceptarea unei oferte (assistantQuotesRoutes): MARKETPLACE;
//   - comanda manuală introdusă de furnizor în dashboard (vendorOrdersRoutes): VENDOR_MANUAL;
//   - checkout-ul de pe domeniul propriu (încă neimplementat): OWN_STORE, DOAR prin
//     services/storefront/ownStoreCheckout.js (domeniu + magazin + drept de publicare + abonament + produse).
//
// Compatibilitate: până la migrația 20261217130000_order_sales_channel + `prisma generate`, clientul nu
// cunoaște câmpul => nu se scrie (comportamentul de azi).

import { Prisma } from "@prisma/client";

export const SALES_CHANNELS = Object.freeze({
  MARKETPLACE: "MARKETPLACE",
  OWN_STORE: "OWN_STORE",
  VENDOR_MANUAL: "VENDOR_MANUAL",
});

export const SALES_CHANNEL_LABELS = Object.freeze({
  MARKETPLACE: "Marketplace Artfest",
  OWN_STORE: "Magazinul independent (domeniul propriu)",
  VENDOR_MANUAL: "Comandă introdusă manual de furnizor",
});

export const isSalesChannel = (value) => Object.values(SALES_CHANNELS).includes(value);

let supported = null;

/** Clientul Prisma generat cunoaște Order.salesChannel și ShipmentCommissionSnapshot.salesChannel. */
export function salesChannelSupported() {
  if (supported === null) {
    try {
      const has = (model, field) =>
        Boolean(Prisma.dmmf?.datamodel?.models?.find((m) => m.name === model)?.fields?.some((f) => f.name === field));
      supported = has("Order", "salesChannel") && has("ShipmentCommissionSnapshot", "salesChannel");
    } catch {
      supported = false;
    }
  }
  return supported;
}

/** Doar pentru teste. */
export function setSalesChannelSupportedForTests(value) {
  supported = value === null ? null : Boolean(value);
}

/**
 * Câmpul de scris pe Order.create, pentru un canal stabilit de RUTĂ (constantă din cod).
 * O valoare necunoscută aruncă eroare: o comandă nu se plasează cu un canal inventat.
 */
export function orderSalesChannelData(channel) {
  if (!isSalesChannel(channel)) throw new Error(`sales_channel_invalid:${channel}`);
  return salesChannelSupported() ? { salesChannel: channel } : {};
}

/*
 * Filtrul listei de comenzi după canal (dashboardul furnizorului). "UNKNOWN" = comenzile istorice fără canal
 * salvat: rămân fără canal (nicio atribuire presupusă). Altă valoare / client fără câmp -> fără filtru.
 */
export const SALES_CHANNEL_FILTER_UNKNOWN = "UNKNOWN";

export function salesChannelListFilter(value) {
  const v = String(value || "").trim().toUpperCase();
  if (!v || !salesChannelSupported()) return null;
  if (v === SALES_CHANNEL_FILTER_UNKNOWN) return { salesChannel: null };
  return isSalesChannel(v) ? { salesChannel: v } : null;
}
