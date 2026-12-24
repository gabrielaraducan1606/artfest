// backend/src/config/subscriptionPlans.js
//
// Definiția abonamentelor Artfest: SURSA UNICĂ pentru prețuri, comisioane și
// beneficii. Seed-ul (prisma/seed-subscription-plans.mjs) o scrie în
// SubscriptionPlan, de unde o citește aplicația.
//
// Reguli:
//  - features / entitlements / meta.capabilities = DOAR ce funcționează azi;
//  - meta.plannedBenefits = promis comercial, neimplementat (enabled: false).
//    Nicio verificare de acces nu trebuie să citească de aici;
//  - meta este public (GET /api/billing/plans): fără note interne;
//  - orice schimbare de termeni (preț, comision, beneficii) la un plan plătit cere
//    TERMS_VERSION nou: seed-ul arhivează rândul vechi și creează unul nou.

const TERMS_VERSION = "2026-12-v2";

// versiunea REGULILOR de comision (ce înseamnă comandă proprie, ordinea surselor, baza de calcul),
// salvată pe fiecare comandă; se schimbă doar odată cu regulile, nu cu prețurile planurilor
export const COMMISSION_RULES_VERSION = "2026-12";

/*
 * Comisioanele țintă (bps, 500 = 5%).
 *  - artfestOrdersBps -> SubscriptionPlan.commissionBps (folosit deja la calcul);
 *  - ownOrdersBps -> meta.commissions.ownOrdersBps; planurile fără el (Basic, cele
 *    istorice) au valoarea Basic.
 * Citite la plasarea comenzii prin services/effectivePlan.js și fixate pe comandă.
 * Târgul are comisionul lui separat (config/artfestFair.js).
 */
export const PLAN_COMMISSIONS = Object.freeze({
  basic: Object.freeze({ artfestOrdersBps: 1200, ownOrdersBps: 500 }),
  pro: Object.freeze({ artfestOrdersBps: 500, ownOrdersBps: 0 }),
  business: Object.freeze({ artfestOrdersBps: 300, ownOrdersBps: 0 }),
});

const BASIC_FEATURES = [
  "Magazine nelimitate",
  "Produse nelimitate",
  "Chat cu clienții nelimitat",
  "Atașamente nelimitate",
  "CRM complet (note interne, follow-up, atașamente)",
  "Recenzii",
  "Profil public",
  "Badge verificat",
  "Prioritate în listări",
  "Statistici complete",
  "Lead-uri nelimitate",
  "Suport prioritar",
];

const BASIC_ENTITLEMENTS = { chat: true, attachments: true, advancedChat: true };

const BASIC_LIMITS = {
  stores: -1,
  products: -1,
  leadsPerMonth: -1,
  chatMessagesPerMonth: -1,
  attachmentsPerMonth: -1,
};

const BASIC_CAPABILITIES = {
  shareLink: true,
  chat: true,
  attachments: true,
  advancedChat: true,
  serviceSalesEnabled: false,
};

const planned = (label, rules = {}) => ({ label, enabled: false, ...rules });

const PRO_PLANNED_BENEFITS = {
  domain: planned("Un domeniu standard .ro inclus", {
    quantity: 1,
    tld: ".ro",
    premiumDomainsIncluded: false,
    availableFrom: "first_paid_period", // fără perioadă de așteptare
    registrant: "vendor", // înregistrat pe numele vânzătorului, rămâne al lui
    grantLimit: "once_per_vendor", // nu se reacordă la anulare / reactivare / upgrade / downgrade
    renewal: "while_subscription_active_and_eligible",
    onCancellation: "vendor_keeps_domain_artfest_stops_hosting_and_renewals",
  }),
  connectOwnDomain: planned("Conectarea unui domeniu deja deținut"),
  hosting: planned("Găzduire inclusă"),
  ssl: planned("Certificat SSL inclus"),
  ownStorefront: planned("Magazin online propriu"),
  storeEditor: planned("Editor de magazin"),
  designTemplates: planned("Șabloane de design"),
  branding: planned("Logo, culori, fonturi și bannere personalizate"),
  customNavigation: planned("Meniu de navigare personalizabil"),
  customPages: planned("Pagini și secțiuni personalizabile"),
  seoMarketing: planned("Instrumente SEO și marketing"),
};

const BUSINESS_PLANNED_BENEFITS = {
  // include beneficiile Pro; domeniul rămâne UNUL singur
  ...PRO_PLANNED_BENEFITS,
  whiteLabel: planned("Magazin propriu fără brandingul vizual Artfest", { mandatoryLegalInfoKept: true }),
  advancedEditor: planned("Editor vizual avansat"),
  premiumTemplates: planned("Șabloane premium"),
  advancedStats: planned("Statistici avansate"),
  advancedMarketing: planned("Instrumente avansate de marketing"),
  includedShipments: planned("Două transporturi standard pe lună, suportate de Artfest", {
    quantity: 2,
    period: "month", // lunar și pentru plata anuală
    rollover: false,
    carrier: "artfest_contract",
    channels: ["marketplace", "own_domain"],
    excludes: ["returns", "international", "oversized", "surcharges"],
  }),
  productVideos: planned("Două videoclipuri de produs pe lună, realizate de Artfest", {
    quantity: 2,
    period: "month",
    rollover: false,
    format: "vertical",
    durationSeconds: { min: 15, max: 30 },
    organicPublishing: true,
    vendorMayReuse: true,
    paidAdsIncluded: false,
    productShippingPaidBy: "vendor",
  }),
  mediaServicesDiscount: planned("Reducere 10% la serviciile foto-video suplimentare", { discountPercent: 10 }),
  dedicatedSupport: planned("Asistență dedicată"),
};

function paidPlan({ code, name, tagline, priceCents, yearPriceCents, plannedBenefits }) {
  const commissions = PLAN_COMMISSIONS[code];
  return {
    code,
    name,
    priceCents,
    currency: "RON",
    interval: "month",
    // Limita de produse (decizie 2026-12-24: Basic 50, Pro 150, Business nelimitat) se activează DOAR cu
    // scripts/productLimitsActivation.sql. Rămâne null aici: seed-ul sincronizează maxProducts și nu trebuie
    // să activeze limitele (nici să le anuleze după activare: seed-ul se rulează doar cu acord).
    maxProducts: null,
    maxStores: null,
    commissionBps: commissions.artfestOrdersBps,
    features: [...BASIC_FEATURES],
    entitlements: { ...BASIC_ENTITLEMENTS },
    meta: {
      termsVersion: TERMS_VERSION,
      tagline,
      pricing: { monthPriceCents: priceCents, yearPriceCents },
      limits: { ...BASIC_LIMITS },
      commissions: {
        productsBps: commissions.artfestOrdersBps,
        ownOrdersBps: commissions.ownOrdersBps,
        minFeeCentsPerOrder: 0,
      },
      capabilities: { ...BASIC_CAPABILITIES },
      plannedBenefits,
    },
    // doar la creare; seed-ul nu activează și nu dezactivează un plan plătit existent
    isActive: false,
    popular: false,
    trialDays: null, // fără lună gratuită
  };
}

export const SUBSCRIPTION_PLAN_DEFINITIONS = [
  {
    code: "basic",
    name: "Basic",
    priceCents: 0,
    currency: "RON",
    interval: "month",
    // limita de produse: doar prin scripts/productLimitsActivation.sql (vezi paidPlan)
    maxProducts: null,
    commissionBps: PLAN_COMMISSIONS.basic.artfestOrdersBps,
    features: [...BASIC_FEATURES],
    entitlements: { ...BASIC_ENTITLEMENTS },
    meta: {
      limits: { ...BASIC_LIMITS },
      commissions: { productsBps: PLAN_COMMISSIONS.basic.artfestOrdersBps, minFeeCentsPerOrder: 0 },
      capabilities: { ...BASIC_CAPABILITIES },
    },
    isActive: true,
    popular: true,
    trialDays: null,
  },
  paidPlan({
    code: "pro",
    name: "Pro",
    tagline: "Construiește-ți propriul brand",
    priceCents: 14900,
    yearPriceCents: 149000,
    plannedBenefits: PRO_PLANNED_BENEFITS,
  }),
  paidPlan({
    code: "business",
    name: "Business",
    tagline: "Creștem împreună",
    priceCents: 29900,
    yearPriceCents: 299000,
    plannedBenefits: BUSINESS_PLANNED_BENEFITS,
  }),
];

/** Produsul Stripe al unei perioade: plata anuală are produsul ei, ca oferta lunară să nu i se poată aplica. */
export const stripeProductFor = (monthlyProductId, period) =>
  monthlyProductId && period === "year" ? `${monthlyProductId}_anual` : monthlyProductId;

/*
 * Oferta de lansare: primii vânzători Pro plătesc 99 lei/lună timp de 12 luni, apoi prețul întreg.
 * Termenii sunt ficși aici și în cuponul Stripe (scripts/stripeSubscriptionSetup.mjs); din Admin se
 * pornește / oprește și se poate micșora numărul de locuri. Vezi services/launchOffer.js.
 * Alți termeni = cod nou.
 */
export const LAUNCH_OFFER = Object.freeze({
  code: "pro_launch_2026",
  name: "Ofertă de lansare Pro",
  planCode: "pro",
  period: "month",
  priceCents: 9900,
  months: 12,
  maxVendors: 20,
  stripeCouponId: "artfest_pro_launch_2026",
});

/** Limita de magazine a planului; null = nelimitat (-1 în meta.limits.stores). */
export function storeLimitForPlan(plan) {
  const limit = plan?.meta?.limits?.stores ?? plan?.maxStores ?? 1;
  return limit < 0 ? null : limit;
}
