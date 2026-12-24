// backend/src/services/storefront/ownStoreCheckout.js
//
// ARHITECTURA checkout-ului de pe domeniul propriu (PREGĂTITĂ, încă nelegată de nicio rută): singurul loc
// care poate stabili salesChannel = OWN_STORE (lib/salesChannel.js). Viitorul checkout independent
// (coș + plasare comandă, pe domeniul magazinului, cu infrastructura Artfest de comenzi / plăți / curierat)
// o apelează pe SERVER, înainte de tranzacția comenzii; nimic din cerere nu poate cere alt canal.
//
// Verifică, în ordine:
//   1. domeniul cererii (hostul, nu un parametru): conectat + aprobat + neexpirat; simularea refuzată în
//      producție - domainService.resolveStoreByHost;
//   2. magazinul publicat + dreptul de publicare + abonamentul plătit activ / în grație - resolvePublicStore
//      (un magazin suspendat nu vinde);
//   3. coșul: DOAR produse ale ACESTUI magazin (nu alți furnizori, nu alte magazine ale aceluiași
//      furnizor), active, neascunse, aprobate; niciun produs lipsă.
// Prețul: regula canalului OWN_STORE (storefrontPricing.applyOwnStorePricing), aceeași ca la afișare.
// Nu scrie nimic.

import { prisma as defaultPrisma } from "../../db.js";
// adresa Artfest Studio + domeniile proprii: aceeași regulă de publicare
import { resolveStorefrontHost } from "./artfestStoreAddress.js";
import { SALES_CHANNELS } from "../../lib/salesChannel.js";
import { storefrontProductWhere } from "./storefrontCatalog.js";

export class OwnStoreCheckoutError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const MAX_OWN_STORE_CART_LINES = 100;

/**
 * Validarea unui coș pe domeniul propriu.
 * @param {{ host: string, productIds: string[] }} input  hostul CERERII (req.hostname / Host), id-urile din coș
 * @returns {Promise<{ salesChannel: "OWN_STORE", serviceId: string, vendorId: string, canonicalHost: string, productIds: string[] }>}
 */
export async function resolveOwnStoreCheckout({
  host,
  productIds,
  db = defaultPrisma,
  env = process.env,
  now = new Date(),
  resolve = resolveStorefrontHost,
}) {
  const site = await resolve({ db, host, env, now });
  if (site.state === "suspended") {
    throw new OwnStoreCheckoutError(410, "store_suspended", "Magazinul nu acceptă comenzi momentan.");
  }
  if (site.state !== "live" || !site.store?.serviceId) {
    throw new OwnStoreCheckoutError(404, "store_unknown", "Magazinul nu este disponibil.");
  }
  const serviceId = String(site.store.serviceId);

  const ids = [...new Set((Array.isArray(productIds) ? productIds : []).filter(Boolean).map(String))];
  if (!ids.length) throw new OwnStoreCheckoutError(400, "cart_empty", "Coșul este gol.");
  if (ids.length > MAX_OWN_STORE_CART_LINES) {
    throw new OwnStoreCheckoutError(400, "cart_too_large", "Coșul are prea multe produse.");
  }

  const [service, products] = await Promise.all([
    db.vendorService.findUnique({ where: { id: serviceId }, select: { id: true, vendorId: true } }),
    db.product.findMany({ where: { ...storefrontProductWhere(serviceId), id: { in: ids } }, select: { id: true, serviceId: true } }),
  ]);
  if (!service) throw new OwnStoreCheckoutError(404, "store_unknown", "Magazinul nu este disponibil.");

  // orice produs care nu e public în ACEST magazin (alt furnizor, alt magazin, ascuns, neaprobat, inexistent)
  const found = new Set(products.filter((p) => String(p.serviceId) === serviceId).map((p) => String(p.id)));
  const foreign = ids.filter((id) => !found.has(id));
  if (foreign.length) {
    throw new OwnStoreCheckoutError(
      409,
      "cart_foreign_products",
      "Pe acest site poți comanda doar produsele acestui magazin.",
      { productIds: foreign }
    );
  }

  return {
    salesChannel: SALES_CHANNELS.OWN_STORE,
    serviceId,
    vendorId: String(service.vendorId),
    canonicalHost: site.canonicalHost,
    productIds: ids,
  };
}
