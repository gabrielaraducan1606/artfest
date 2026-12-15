// Admin -> Rezervări online -> „Modifică rezervarea”: textele previzualizării (funcții pure, testate).
// Prețurile promise se păstrează pentru cantitățile deja rezervate; produsele noi au prețul curent.
import { lei } from "./adminFairCatalog.js";

const pct = (bps) => `${(Number(bps) / 100).toLocaleString("ro-RO", { maximumFractionDigits: 2 })}%`;

export const UPDATE_STATUS_LABEL = {
  kept: "neschimbat",
  reduced: "cantitate redusă",
  increased: "cantitate mărită",
  new: "adăugat acum",
  repriced: "preț recalculat",
};

/** Nota liniei: ce preț se aplică și de ce. */
export function updateLineNote(l) {
  const notes = [];
  if (l.status === "new") notes.push(`preț curent${l.promoBps ? ` (reducere ${pct(l.promoBps)})` : ""}`);
  else if (l.keptPromise) {
    const promo = l.promoBps ? `reducerea promisă ${pct(l.promoBps)}` : "prețul confirmat";
    const now = l.currentPromoBps ? `acum ${pct(l.currentPromoBps)}` : "fără reducere acum";
    notes.push(`se păstrează ${promo} (${now}: ${lei(l.currentLineTotalCents)})`);
  } else if (l.status === "repriced") notes.push(`recalculat la prețul curent (era ${lei(l.savedLineTotalCents)})`);
  if (l.posPriceDiffers) notes.push("atenție: prețul curent din POS diferă - la finalizare se va cere confirmarea diferenței");
  return notes.join(" · ");
}

/** Motivul blocării unei cantități mărite (preț promis ≠ preț curent). */
export function blockedText(b) {
  const saved = `${b.savedQuantity} buc. la ${lei(b.savedUnitCents)}/bucată${b.savedPromoBps ? ` (reducere ${pct(b.savedPromoBps)})` : ""}`;
  const current = `${lei(b.currentUnitCents)}/bucată${b.currentPromoBps ? ` (reducere ${pct(b.currentPromoBps)})` : ""}`;
  return (
    `„${b.title}”: rezervarea are ${saved}, iar prețul curent este ${current}. ` +
    `Bucățile suplimentare nu pot fi adăugate în aceeași linie fără să schimbe prețul promis: păstrează ${b.savedQuantity} buc. ` +
    "sau fă o rezervare separată pentru restul."
  );
}

/** Corpul cererii: liniile existente (cantitățile din formular) + accesoriile adăugate. */
export function updateBody(lines, qty, added) {
  const items = lines.filter((l) => l.kind === "PRODUCT" && l.inventoryItemId && qty[l.id] > 0).map((l) => ({ id: l.inventoryItemId, quantity: qty[l.id] }));
  const existing = new Set(lines.filter((l) => l.kind === "PACKAGING").map((l) => l.packagingId));
  const packaging = [
    ...lines.filter((l) => l.kind === "PACKAGING" && l.packagingId && qty[l.id] > 0).map((l) => ({ id: l.packagingId, quantity: qty[l.id] })),
    ...Object.entries(added || {})
      .filter(([id, q]) => q > 0 && !existing.has(id))
      .map(([id, q]) => ({ id, quantity: q })),
  ];
  return { items, packaging };
}
