// src/pages/Cadou/cadouExtras.js
//
// Funcții pure pentru accesoriile și totalurile coșului /cadou (testate separat). Fără prețuri sau
// accesorii fixe: totul vine din catalogul public (configurat în Admin, legat de inventarul târgului).

/** Accesoriile propuse înainte de rezervare: pungi + accesorii (scrisori, felicitări, seturi), disponibile. */
export function accessoryOptions(options) {
  return (Array.isArray(options) ? options : []).filter((p) => p && p.kind !== "WRAP" && (Number(p.maxQty) || 0) > 0);
}

/** Serviciul de împachetare (existent), afișat separat. */
export function wrapOptions(options) {
  return (Array.isArray(options) ? options : []).filter((p) => p && p.kind === "WRAP");
}

/** Totalurile afișate: subtotal cadouri, subtotal accesorii (pungi + accesorii + împachetare), reducere, total. */
export function cartTotalsView(totals) {
  const n = (v) => Number(v) || 0;
  return {
    giftsCents: n(totals?.productsListCents),
    extrasCents: n(totals?.bagsCents) + n(totals?.wrapCents),
    discountCents: n(totals?.productsDiscountCents),
    totalCents: n(totals?.totalCents),
  };
}
