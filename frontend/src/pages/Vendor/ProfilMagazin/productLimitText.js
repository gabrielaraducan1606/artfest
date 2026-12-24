// Textele limitei de produse (răspunsul GET /api/vendors/store/:slug/products/limits). Regula e în backend
// (services/productLimits.js); aici doar afișarea discretă.

// „50 de produse”, „3 produse”: în română, „de” apare de la 20 în sus (și la 0)
const de = (n) => (Number(n) === 0 || Number(n) % 100 >= 20 ? "de " : "");

/** „32 din 50 de produse” sau null când planul nu are limită. */
export function productLimitCounter(limits) {
  const max = limits?.maxProducts;
  if (typeof max !== "number") return null;
  const current = Number(limits?.currentProducts) || 0;
  return `${current} din ${max} ${max === 1 ? "produs" : `${de(max)}produse`}`;
}

/** Mesajul afișat când nu se mai pot adăuga produse (la limită sau peste ea). */
export function productLimitMessage(limits) {
  if (!limits || limits.canAdd !== false || typeof limits.maxProducts !== "number") return null;
  const { currentProducts: current, maxProducts: max } = limits;
  const over = Number(current) > max;
  return over
    ? `Magazinul are ${current} ${de(current)}produse, peste limita de ${max} a planului. Produsele existente rămân disponibile și le poți edita. Pentru a adăuga altele, eliberează locuri sau treci la un abonament superior.`
    : `Ai folosit toate cele ${max} ${de(max)}locuri pentru produse. Produsele existente rămân disponibile. Pentru a adăuga altele, eliberează un loc sau treci la un abonament superior.`;
}
