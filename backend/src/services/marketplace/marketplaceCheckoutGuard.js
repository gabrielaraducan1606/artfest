// backend/src/services/marketplace/marketplaceCheckoutGuard.js
//
// Checkoutul MARKETPLACE-ului (artfest.ro) nu vinde produsele magazinelor exclusiv independente sau în
// evaluare. Verificare de intrare, ÎNAINTE de orice calcul: nu modifică logica de preț, transport,
// comision, plată sau stoc. Comenzile deja plasate nu trec pe aici (rutele de comenzi nu sunt atinse).
// Checkoutul magazinului independent (domeniul propriu) va avea propriul canal autorizat.

import { prisma as defaultPrisma } from "../../db.js";
import { marketplaceEligibleClause, marketplaceFieldsSupported } from "../../lib/marketplaceVisibility.js";

export const NOT_IN_MARKETPLACE_MESSAGE =
  "Unele produse din coș nu mai sunt disponibile în Artfest Marketplace. Elimină-le din coș pentru a continua.";

/** Id-urile (dintre cele primite) ale produselor din magazine neeligibile pentru marketplace. */
export async function findNonMarketplaceProductIds(db, productIds) {
  if (!marketplaceFieldsSupported()) return [];
  const ids = [...new Set((productIds || []).map((id) => String(id || "").trim()).filter(Boolean))];
  if (!ids.length) return [];
  const rows = await db.product.findMany({
    // neeligibil (decizia Admin) SAU furnizorul a ales să nu participe în marketplace
    where: { id: { in: ids }, service: { is: { NOT: marketplaceEligibleClause() } } },
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

const guestIds = (req) =>
  (Array.isArray(req.body?.items) ? req.body.items : []).map((item) => item?.productId);

/**
 * Middleware. source: "user" (coșul din baza de date) | "guest" (produsele trimise în body).
 * Răspuns 409 product_not_in_marketplace cu productIds, ca interfața să le poată marca în coș.
 */
export function marketplaceCheckoutGuard({ source, db = defaultPrisma } = {}) {
  return async (req, res, next) => {
    try {
      const ids =
        source === "guest"
          ? guestIds(req)
          : (await db.cartItem.findMany({ where: { userId: req.user?.sub }, select: { productId: true } })).map((r) => r.productId);
      const blocked = await findNonMarketplaceProductIds(db, ids);
      if (blocked.length) {
        return res.status(409).json({ error: "product_not_in_marketplace", message: NOT_IN_MARKETPLACE_MESSAGE, productIds: blocked });
      }
      return next();
    } catch (error) {
      return next(error);
    }
  };
}
