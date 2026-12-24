// backend/src/lib/creatorPricing.js
//
// Artfest Creators - prețul unei colaborări, așa cum îl vede vânzătorul. Modul pur
// (folosit de backend și de frontend).
//
// Etapa 1b: tariful introdus de influencer (indicativeFeeCents / creatorFeeCents) este
// suma CERUTĂ de el, ORIENTATIVĂ. Nu e prețul final plătit de vânzător și nu e o ofertă
// contractuală. Adaosul Artfest (propus 10%) e doar pregătit: cu `applied: false` nu se
// calculează niciun total pentru vânzător.

/**
 * @param {number|null} creatorFeeCents  suma cerută de influencer (bani, RON)
 * @param {{ proposedBps: number, applied: boolean }} markup
 */
export function creatorPriceView(creatorFeeCents, markup = { proposedBps: 1000, applied: false }) {
  const fee = Number.isInteger(creatorFeeCents) && creatorFeeCents > 0 ? creatorFeeCents : null;
  const bps = Number.isInteger(markup?.proposedBps) && markup.proposedBps >= 0 ? markup.proposedBps : 0;
  const applied = Boolean(markup?.applied) && fee != null;
  const markupCents = applied ? Math.round((fee * bps) / 10_000) : null;
  return {
    creatorFeeCents: fee,
    currency: "RON",
    indicative: true,
    final: false,
    markupApplied: applied,
    markupBps: applied ? bps : null,
    markupCents,
    // totalul estimat pentru vânzător există doar când adaosul e activ (etapa 2)
    estimatedVendorTotalCents: applied ? fee + markupCents : null,
  };
}
