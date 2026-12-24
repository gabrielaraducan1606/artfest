// backend/src/lib/fairReceptionCorrections.js
//
// Corecțiile recepției (Admin): motivele, forma evenimentelor și citirea lor. Fără importuri din
// servicii (recepția, inventarul vânzătorului și serviciul de corecții îl importă toate).
//
// Fără tabele / coloane noi:
//   - stocul: mișcări ADJUSTMENT_OUT (netrimis), DAMAGED (deteriorat), ADJUSTMENT_IN (corecție anulată);
//   - istoricul: ArtfestFairInventoryEvent UPDATED cu after.kind de mai jos, before / after cu
//     cantitățile, autorul, data și observațiile. Evenimentele și mișcarea RECEIVED inițială
//     nu se modifică și nu se șterg niciodată.

export const CORRECTION_KIND = "RECEPTION_CORRECTION";
export const CORRECTION_UNDO_KIND = "RECEPTION_CORRECTION_UNDO";

export const CORRECTION_REASONS = Object.freeze({
  // nu a ajuns fizic: iese din cantitatea recepționată
  NOT_SENT: "Produs netrimis de vânzător",
  // a ajuns, dar nu se poate vinde: rămâne recepționat, iese din stocul disponibil
  DAMAGED: "Produs deteriorat",
});

export const EMPTY_CORRECTIONS = Object.freeze({ entries: [], notSentQty: 0, undoneMovementIds: new Set() });

// linie recepționată din care, după corecții, nu a ajuns nicio bucată acceptată
// (recepția cu 0 bucăți primite are statusul REJECTED, deci cazul apare doar prin corecție)
export function isFullyNotSent(item) {
  return item?.status === "RECEIVED" && item.receivedQty === 0;
}

const quantitiesOf = (json) => ({
  receivedQty: json?.receivedQty ?? null,
  damagedQty: json?.damagedQty ?? null,
  availableQty: json?.availableQty ?? null,
});

/** Evenimentele unei linii (cronologic) -> corecțiile ei, cu anularea atașată. */
export function buildCorrections(events) {
  const undoByCorrection = new Map();
  for (const e of events) if (e.after?.kind === CORRECTION_UNDO_KIND) undoByCorrection.set(e.after.correctionId, e);

  const entries = events
    .filter((e) => e.after?.kind === CORRECTION_KIND)
    .map((e) => {
      const undo = undoByCorrection.get(e.id) || null;
      return {
        id: e.id,
        reason: e.after.reason,
        reasonLabel: CORRECTION_REASONS[e.after.reason] || e.after.reason,
        quantity: e.after.quantity,
        before: quantitiesOf(e.before),
        after: quantitiesOf(e.after),
        note: e.note || null,
        // readăugate în stocul online al magazinului (doar netrimise, doar la cererea administratorului)
        onlineRestock: e.after.online || null,
        // rezervări online rămase fără acoperire, confirmate explicit de administrator
        reservationsUncoveredQty: e.after.reservations?.uncoveredQty || 0,
        movementId: e.after.movementId || null,
        actorUserId: e.actorUserId || null,
        createdAt: e.createdAt,
        undone: undo
          ? {
              at: undo.createdAt,
              actorUserId: undo.actorUserId || null,
              note: undo.note || null,
              onlineWithdrawal: undo.after.online || null,
              before: quantitiesOf(undo.before),
              after: quantitiesOf(undo.after),
            }
          : null,
      };
    });

  return {
    entries,
    notSentQty: entries.filter((c) => c.reason === "NOT_SENT" && !c.undone).reduce((sum, c) => sum + c.quantity, 0),
    undoneMovementIds: new Set(entries.filter((c) => c.undone && c.movementId).map((c) => c.movementId)),
  };
}

/** Map inventoryItemId -> corecții; liniile fără corecții lipsesc din hartă (EMPTY_CORRECTIONS). */
export async function loadCorrections(db, itemIds) {
  const map = new Map();
  if (!itemIds.length) return map;
  const events = await db.artfestFairInventoryEvent.findMany({
    where: {
      inventoryItemId: { in: itemIds },
      type: "UPDATED",
      OR: [
        { after: { path: ["kind"], equals: CORRECTION_KIND } },
        { after: { path: ["kind"], equals: CORRECTION_UNDO_KIND } },
      ],
    },
    orderBy: { createdAt: "asc" },
  });
  const byItem = new Map();
  for (const e of events) {
    if (!byItem.has(e.inventoryItemId)) byItem.set(e.inventoryItemId, []);
    byItem.get(e.inventoryItemId).push(e);
  }
  for (const [id, list] of byItem) map.set(id, buildCorrections(list));
  return map;
}
