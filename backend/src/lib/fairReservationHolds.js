// backend/src/lib/fairReservationHolds.js
//
// Regula UNICĂ a cantităților rezervate online (catalogul /cadou), folosită de catalog, de rezervări
// și de POS. O rezervare ține stocul:
//   - CONFIRMED / READY_FOR_PICKUP: până la termenul de ridicare (inclusiv);
//   - PENDING (neconfirmată): cel mult PENDING_HOLD_MS de la trimitere.
// Expirarea se calculează LA CITIRE (fără joburi): o rezervare cu termenul depășit nu mai ține stocul,
// chiar dacă trecerea ei în EXPIRED nu a rulat încă. Anularea / respingerea / finalizarea => imediat.
// Rezervarea NU scade stocul fizic și NU generează vânzări / deconturi: doar disponibilul pentru vânzare.
//
// Fără importuri din servicii (POS-ul și catalogul îl importă amândouă).

import { PENDING_HOLD_MS, RESERVATION_HOLD_STATUSES } from "../config/artfestFairCatalog.js";

/** Condiția Prisma pentru rezervările care țin stocul ACUM. */
export function holdingReservationWhere({ fairId, now = new Date(), excludeReservationId = null }) {
  return {
    fairId,
    OR: [
      { status: { in: [...RESERVATION_HOLD_STATUSES] }, OR: [{ pickupDeadlineAt: null }, { pickupDeadlineAt: { gte: now } }] },
      { status: "PENDING", createdAt: { gte: new Date(now.getTime() - PENDING_HOLD_MS) } },
    ],
    ...(excludeReservationId ? { id: { not: excludeReservationId } } : {}),
  };
}

/** Până când ține stocul rezervarea (null = nu mai ține / nu a ținut). */
export function holdUntil(r, now = new Date()) {
  if (!r) return null;
  if (RESERVATION_HOLD_STATUSES.includes(r.status)) {
    if (!r.pickupDeadlineAt) return null;
    const d = new Date(r.pickupDeadlineAt);
    return d >= now ? d : null;
  }
  if (r.status === "PENDING" && r.createdAt) {
    const d = new Date(new Date(r.createdAt).getTime() + PENDING_HOLD_MS);
    return d >= now ? d : null;
  }
  return null;
}

/**
 * Cantitățile rezervate pe linie de inventar + rezervările care le țin (pentru POS / Admin).
 * Map inventoryItemId -> { qty, reservations: [{ id, reference, status, quantity, holdUntil }] }
 */
export async function loadReservationHolds(db, { fairId, itemIds = null, now = new Date(), excludeReservationId = null }) {
  const map = new Map();
  // testele POS rulează pe un DB în memorie fără tabelele catalogului: fără model => fără rezervări
  if (!fairId || typeof db?.artfestFairReservationLine?.findMany !== "function") return map;
  if (Array.isArray(itemIds) && !itemIds.length) return map;
  const lines = await db.artfestFairReservationLine.findMany({
    where: {
      inventoryItemId: itemIds ? { in: itemIds } : { not: null },
      reservation: holdingReservationWhere({ fairId, now, excludeReservationId }),
    },
    select: {
      inventoryItemId: true,
      quantity: true,
      reservation: { select: { id: true, reference: true, status: true, pickupDeadlineAt: true, createdAt: true } },
    },
  });
  for (const l of lines) {
    const cur = map.get(l.inventoryItemId) || { qty: 0, reservations: [] };
    cur.qty += l.quantity;
    cur.reservations.push({
      id: l.reservation.id,
      reference: l.reservation.reference,
      status: l.reservation.status,
      quantity: l.quantity,
      holdUntil: holdUntil(l.reservation, now),
    });
    map.set(l.inventoryItemId, cur);
  }
  return map;
}

/** Map inventoryItemId -> cantitate rezervată (forma folosită de catalog). */
export function holdQtyMap(holds) {
  const out = new Map();
  for (const [id, h] of holds) out.set(id, h.qty);
  return out;
}
