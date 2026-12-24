// backend/src/services/productLimits.js
//
// REGULA UNICĂ a limitei de produse (SubscriptionPlan.maxProducts), aplicată în backend pe TOATE căile de
// creare: formularul individual, Admin, duplicarea, importul în masă (CSV), importul din magazine externe.
//
//  - limita e PER MAGAZIN (serviceId), ca până acum; se numără toate produsele magazinului (nu variantele);
//  - derogarea individuală (Vendor.productLimitOverride) are prioritate: -1 = nelimitat, număr = limita lui;
//  - fără derogare: maxProducts al planului efectiv (services/effectivePlan.js); null = nelimitat;
//  - se restricționează DOAR crearea: produsele existente peste limită rămân vizibile, editabile și
//    comandabile (nimic nu se ascunde, suspendă sau șterge);
//  - cereri simultane: verificarea + crearea rulează în aceeași tranzacție, serializate pe magazin cu un
//    advisory lock (două creări paralele nu pot trece amândouă de ultimul loc liber).

import { prisma as defaultPrisma } from "../db.js";
import { getActivePlanForVendor, getEffectivePlan } from "./effectivePlan.js";

export const PRODUCT_LIMIT_ERROR = "products_limit_reached";

// „50 de produse”, „3 produse”: „de” de la 20 în sus (și la 0)
const de = (n) => (Number(n) === 0 || Number(n) % 100 >= 20 ? "de " : "");

export class ProductLimitError extends Error {
  constructor(info) {
    super(PRODUCT_LIMIT_ERROR);
    this.name = "ProductLimitError";
    this.status = 402;
    this.info = info;
  }
}

/** Limita efectivă: derogarea individuală, altfel planul efectiv. */
export function effectiveProductLimit({ planMaxProducts = null, override = null }) {
  if (override === -1) return null;
  if (typeof override === "number" && Number.isFinite(override) && override >= 0) return override;
  return typeof planMaxProducts === "number" ? planMaxProducts : null;
}

/** Starea limitei pentru afișare și pentru decizie (pur; fără bază). */
export function productLimitState({ limit, current, adding = 1 }) {
  if (limit == null) return { ok: true, limit: null, current, remaining: null, overLimit: false };
  const remaining = Math.max(0, limit - current);
  return { ok: current + adding <= limit, limit, current, remaining, overLimit: current > limit };
}

export async function resolveProductLimit({ vendorId, db = defaultPrisma, loadPlan = getActivePlanForVendor }) {
  const [plan, vendor] = await Promise.all([
    loadPlan(vendorId),
    db.vendor.findUnique({ where: { id: vendorId }, select: { productLimitOverride: true } }),
  ]);
  const override = vendor?.productLimitOverride ?? null;
  return { plan, override, limit: effectiveProductLimit({ planMaxProducts: plan?.maxProducts ?? null, override }) };
}

/** Răspunsul 402 (în română), comun tuturor căilor de creare. */
export function productLimitErrorBody(info) {
  const { limit, current } = info;
  const over = typeof limit === "number" && current > limit;
  return {
    ok: false,
    error: "upgrade_required",
    reason: PRODUCT_LIMIT_ERROR,
    plan: info.plan ? { code: info.plan.code, name: info.plan.name } : null,
    limit,
    current,
    override: info.override ?? null,
    title: "Ai atins limita de produse",
    message: over
      ? `Planul tău permite ${limit} ${de(limit)}produse, iar magazinul are ${current}. Produsele existente rămân disponibile și le poți edita în continuare. Pentru a adăuga altele, eliberează locuri (ștergi produse) sau treci la un abonament superior.`
      : `Planul tău permite maximum ${limit} ${de(limit)}produse și le folosești pe toate. Produsele existente rămân disponibile. Pentru a adăuga altele, eliberează un loc sau treci la un abonament superior.`,
    cta: { label: "Modifică abonamentul", url: "/setari?tab=subscription" },
  };
}

/**
 * În tranzacția creării: blochează magazinul, numără și aruncă ProductLimitError dacă `adding` produse nu mai
 * încap. Fără limită: doar blocarea (ieftină), ca regula să rămână aceeași dacă limita apare între timp.
 */
export async function assertProductCreationAllowed(tx, { serviceId, vendorId, adding = 1, loadPlan } = {}) {
  if (!serviceId) return { ok: true, limit: null };
  let owner = vendorId;
  if (!owner) {
    const service = await tx.vendorService.findUnique({ where: { id: serviceId }, select: { vendorId: true } });
    owner = service?.vendorId;
  }
  if (!owner) return { ok: true, limit: null };
  // planul efectiv se citește PE TRANZACȚIE (aceeași conexiune): o citire pe conexiunea comună, din interiorul
  // tranzacției, poate rămâne fără conexiune sub încărcare (cererile care așteaptă blocarea le țin pe toate)
  const plan = loadPlan ? await loadPlan(owner) : (await getEffectivePlan(owner, { db: tx })).plan;
  if (typeof tx.$executeRaw === "function") {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`product-limit:${serviceId}`}))`;
  }
  const resolved = await resolveProductLimit({ vendorId: owner, db: tx, loadPlan: async () => plan });
  if (resolved.limit == null) return { ok: true, limit: null };
  const current = await tx.product.count({ where: { serviceId } });
  const state = productLimitState({ limit: resolved.limit, current, adding });
  if (!state.ok) throw new ProductLimitError({ ...state, plan: resolved.plan, override: resolved.override });
  return state;
}

/** Creează în tranzacție, după verificarea limitei (pentru căile care nu au deja o tranzacție). */
export async function createProductWithinLimit({ db = defaultPrisma, serviceId, vendorId, create }) {
  return db.$transaction(async (tx) => {
    await assertProductCreationAllowed(tx, { serviceId, vendorId });
    return create(tx);
  });
}
