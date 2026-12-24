// src/pages/Admin/AdminDesktop/tabs/posReservedOnline.js
//
// Funcții pure pentru panoul POS „Rezervat online” (testate separat).

export const reservationAdminLink = (id) => `/admin?tab=artfestFair&section=reservations&reservation=${encodeURIComponent(id)}`;

/** Informația „rezervat online” dintr-un rezultat de scanare / căutare sau dintr-o problemă de preview. */
export function reservedInfoOf(source) {
  const reservations = Array.isArray(source?.reservations) ? source.reservations.filter((r) => r && r.id) : [];
  const reservedQty = Number(source?.reservedQty) || reservations.reduce((s, r) => s + (Number(r.quantity) || 0), 0);
  if (!reservedQty || !reservations.length || !source?.inventoryItemId) return null;
  const free = source?.freeQty === null || source?.freeQty === undefined ? NaN : Number(source.freeQty);
  return {
    inventoryItemId: source.inventoryItemId,
    title: source.title || "Produs",
    reservedQty,
    freeQty: Number.isFinite(free) ? free : null,
    reservations,
  };
}
