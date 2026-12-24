// src/pages/Vendor/Subscription/subscriptionPlansContent.js
import { STORE_BUILDER_ENABLED, STORE_CUSTOMER_ACCOUNTS_ENABLED } from "../../../config/features.js";

/*
 * Conținutul paginii de abonamente BASIC / PRO / BUSINESS - DOAR prezentare.
 * Fără JSX, fără apeluri API - testabil cu node --test.
 *
 * - Prețurile și comisioanele corespund config-ului din backend
 *   (backend/src/config/subscriptionPlans.js); subscriptionView.test.js le compară.
 * - Dacă un plan se poate cumpăra decide serverul (GET /api/billing/plans -> purchasable).
 * - Creditele AI lunare sunt beneficii normale ale planului (valorile efective din Admin, usePlanAiCredits).
 * - Cardurile grupează beneficiile după stare (disponibile / limite în analiză / în pregătire): PlanCard.jsx.
 * - Beneficiile au stare (BENEFIT_STATUS_LABELS); cele neimplementate apar „În pregătire”.
 * - Personalizarea magazinului NU face parte din niciun abonament: e un serviciu separat, doar prezentat.
 */

/*
 * Starea fiecărui beneficiu afișat (sursa: verificarea codului din 2026-12-09):
 *  - "available": funcționează azi pentru vânzători;
 *  - "preparing": promis comercial, încă neimplementat sau neactivat;
 *  - "soon": beneficiu anunțat („În curând”), încă neimplementat și nevalidat;
 *  - "analysis": limită propusă, NU se aplică (limitele efective rămân cele din baza de date).
 * Ce poate folosi efectiv un cont decid serverul și planul efectiv, nu aceste texte.
 */
export const BENEFIT_STATUS_LABELS = {
  preparing: "În pregătire",
  soon: "În curând",
  analysis: "În analiză",
};

const ok = (label) => ({ label, status: "available" });
const preparing = (label) => ({ label, status: "preparing" });
const analysis = (label) => ({ label, status: "analysis" });
const soon = (label) => ({ label, status: "soon" });

/*
 * Funcțiile implementate și pregătite de lansare: „disponibile” DOAR cât timp sunt activate în build-ul curent
 * (aceleași comutatoare care pornesc paginile lor), altfel „În pregătire” / „În curând”. Disponibilitatea comercială
 * afișată urmează astfel activarea efectivă; ce poate folosi un cont decide tot serverul (planul efectiv).
 *  - magazine independente, domenii, găzduire, Store Builder, personalizare, categorii și meniuri:
 *    STORE_BUILDER_ENABLED (VITE_STORE_BUILDER_ENABLED);
 *  - conturile clienților (Business): STORE_CUSTOMER_ACCOUNTS_ENABLED (VITE_STOREFRONT_CUSTOMER_ACCOUNTS_ENABLED).
 */
export const INDEPENDENT_STORES_LAUNCHED = STORE_BUILDER_ENABLED;
export const CUSTOMER_ACCOUNTS_LAUNCHED = STORE_CUSTOMER_ACCOUNTS_ENABLED;
export const launchStatus = (launched, pending = "preparing") => (launched ? "available" : pending);
const launch = (label) => ({ label, status: launchStatus(INDEPENDENT_STORES_LAUNCHED) });

/* Conturile clienților magazinelor independente (doar Business) - „În curând” până la validare și lansare. */
export const CUSTOMER_ACCOUNTS_BENEFITS = [
  "Conturi proprii pentru clienți",
  "Bază proprie de clienți, separată pentru fiecare magazin",
  "Istoricul comenzilor în contul clientului",
  "Administrarea clienților din dashboardul Artfest",
];

/*
 * Creditele AI lunare pe plan - valorile IMPLICITE (aceleași ca DEFAULT_PLAN_MONTHLY_CREDITS din backend).
 * Paginile afișează valorile efective din Admin prin usePlanAiCredits (features/aiCredits); acestea de aici
 * apar doar până la răspunsul serverului sau dacă cererea eșuează.
 */
export const PROPOSED_AI_CREDITS = {
  basic: 20,
  pro: 100,
  business: 300,
};

/*
 * Beneficiile comune Basic / Pro / Business, afișate în fiecare card și în tabelul de comparație.
 *  - curierat: integrarea Sameday există în cod, dar emiterea AWB reală e oprită (COURIER_AWB_LIVE_ENABLED);
 *  - facturare: azi vânzătorul își emite factura din comandă (date precompletate, numerotare automată);
 *  - comenzi și stocuri: funcționează (stoc pe produs și pe variante);
 *  - asistentul AI: funcționează azi și rămâne gratuit în toate planurile, DOAR pentru întrebări și
 *    ajutor de utilizare; generarea, analiza și acțiunile în cont consumă credite AI (backend: config/aiFeatures.js).
 */
export const AI_ASSISTANT_BENEFIT = "Asistent AI gratuit pentru întrebări și utilizarea platformei.";

export const COMMON_BENEFITS = [
  { ...ok("Gestionarea comenzilor și stocurilor") },
  { ...ok(AI_ASSISTANT_BENEFIT) },
  { ...preparing("Curierat integrat"), note: "Transportul se plătește separat." },
  { ...preparing("Facturare automată") },
];

/*
 * Limitele PROPUSE pe plan („În analiză”, neaplicate: limitele efective rămân cele din baza de date).
 * Se numără produsele (Product), nu variantele lor (ProductVariant).
 */
export const PROPOSED_LIMITS = {
  basic: { products: 50, stores: 1 },
  pro: { products: 150, stores: 1 },
  business: { products: null, stores: 3 }, // null = nelimitate
};

export const LIMITS_TITLE = "Limite propuse";
export const LIMITS_NOTE = "Variantele unui produs nu se numără ca produse separate.";

/* Creditele AI suplimentare (pachete cumpărate): disponibile doar când serverul are cumpărarea pornită. */
export const AI_CREDITS_EXTRA = "Credite AI suplimentare, la cerere";

const planPrice = (lei, suffix) => ({ cents: lei * 100, label: `${lei.toLocaleString("ro-RO", { useGrouping: "always" })} lei`, suffix });

function planPrices(monthLei, yearLei) {
  const month = planPrice(monthLei, "/lună");
  if (!yearLei) return { month, year: month };
  const year = planPrice(yearLei, "/an");
  return {
    month: { ...month, alternative: `sau ${year.label}${year.suffix}` },
    year: { ...year, alternative: `sau ${month.label}${month.suffix}` },
  };
}

/*
 * Oferta de lansare Pro (backend/src/config/subscriptionPlans.js -> LAUNCH_OFFER; testul compară).
 * Doar text: dacă vânzătorul o primește decide serverul (eligibilitate, locuri, perioadă). Caseta apare
 * doar cât timp serverul spune că oferta e pornită și mai are locuri (launchPromoForPlans); numărul de
 * locuri din text = cel setat în Admin.
 */
export const PRO_LAUNCH_PROMO = {
  priceCents: 9900,
  regularPriceCents: 14900,
  months: 12,
  title: "Ofertă de lansare",
  headline: "99 lei/lună în primul an",
  after: "apoi 149 lei/lună",
  conditions: "Disponibilă primilor 20 de abonați Pro eligibili.",
  text: "Ofertă de lansare – 99 lei/lună în primul an, apoi 149 lei/lună. Disponibilă primilor 20 de abonați Pro eligibili.",
};

/* Descrierile planurilor. Cea Pro „fără comisioane din vânzări” e adevărată doar sub politica unică de comision. */
export const PLAN_TAGLINES = {
  basic: "Pentru cei care vor să înceapă să vândă online, fără costuri lunare.",
  pro: "Pentru afacerile care își doresc propriul magazin online, fără comisioane din vânzări.",
  business: "Pentru afacerile care vor să se dezvolte și să administreze mai multe magazine online.",
};

/*
 * Domeniile incluse (decizia din 2026-12-09, docs/abonamente-domenii.md): Pro 1, Business 3 (unul pe magazin),
 * Basic niciunul. Înregistrare de la prima lună achitată; reînnoire după minimum 6 luni consecutive achitate.
 */
export const DOMAIN_BENEFIT = "Domeniu propriu .ro, găzduire, mentenanță și reînnoire anuală incluse în abonament, conform condițiilor planului.";

export const DOMAIN_TERMS_TITLE = "Condițiile domeniilor";

/* Condițiile domeniilor, pe puncte scurte (Setări și pasul 3, prin DomainTermsNote.jsx). */
export const DOMAIN_TERMS = [
  "Domeniul .ro se înregistrează pe numele tău; costul înregistrării e suportat de Artfest de la prima lună achitată.",
  "Reînnoirea anuală e inclusă dacă abonamentul a fost activ și achitat cel puțin 6 luni consecutive înainte de scadență (la plata anuală, dacă abonamentul e activ la scadență). Plățile recuperate în perioada de grație nu întrerup continuitatea.",
  "La anulare sau la trecerea pe un plan inferior, magazinele independente care nu mai sunt incluse se suspendă, cu designul, configurația, datele și domeniul păstrate.",
  "Un domeniu nou (alt nume, schimbarea denumirii sau reactivarea abonamentului) nu se acordă automat și se achită separat.",
];

export const DOMAIN_TERMS_NOTE = DOMAIN_TERMS.join(" ");

export const SUBSCRIPTION_PLANS = [
  {
    code: "basic",
    name: "BASIC",
    tagline: PLAN_TAGLINES.basic,
    prices: planPrices(0),
    commissions: [
      {
        value: "12%",
        label: "comision standard pentru comenzile generate de Artfest",
      },
      {
        value: "5%",
        label: "comision pentru comenzile proprii eligibile, conform regulilor actuale",
      },
    ],
    features: [
      ok("Gratuit, fără abonament lunar"),
      ok("Magazin standard în marketplace-ul Artfest"),
      ok("Toate funcționalitățile gratuite existente"),
      ...COMMON_BENEFITS,
      { ...ok("50 de produse"), note: LIMITS_NOTE },
      analysis("Un magazin"),
    ],
    aiCredits: PROPOSED_AI_CREDITS.basic,
  },
  {
    code: "pro",
    name: "PRO",
    tagline: "Pentru vânzătorii care își aduc singuri clienții",
    prices: planPrices(149, 1490),
    promo: PRO_LAUNCH_PROMO,
    highlighted: true,
    commissions: [
      {
        value: "0%",
        label: "comision Artfest pentru comenzile proprii eligibile",
      },
      {
        value: "5%",
        label: "comision Artfest pentru comenzile aduse de platformă",
      },
    ],
    features: [
      ok("Toate beneficiile Basic"),
      ...COMMON_BENEFITS,
      { ...ok("150 de produse"), note: LIMITS_NOTE },
      analysis("Un magazin"),
      launch("Magazin online pe domeniu propriu"),
      launch(DOMAIN_BENEFIT),
      launch("Conectarea și administrarea domeniului din Setări"),
      launch("Store Builder: șabloane standard personalizabile"),
      launch("Personalizarea culorilor, fonturilor, imaginilor și secțiunilor"),
      launch("Categorii și meniuri proprii"),
    ],
    aiCredits: PROPOSED_AI_CREDITS.pro,
  },
  {
    code: "business",
    name: "BUSINESS",
    tagline: PLAN_TAGLINES.business,
    prices: planPrices(299, 2990),
    commissions: [
      {
        value: "0%",
        label: "comision Artfest pentru comenzile proprii eligibile",
      },
      {
        value: "3%",
        label: "comision Artfest pentru comenzile aduse de platformă",
      },
    ],
    features: [
      ok("Toate beneficiile Pro"),
      ...COMMON_BENEFITS,
      ok("Produse nelimitate"),
      analysis("Maximum trei magazine"),
      launch("Trei domenii standard .ro, câte unul pentru fiecare magazin"),
      preparing("Opțiuni avansate de personalizare"),
      preparing("White-label pentru magazinele independente"),
      ...CUSTOMER_ACCOUNTS_BENEFITS.map((label) => ({ label, status: launchStatus(CUSTOMER_ACCOUNTS_LAUNCHED, "soon") })),
      preparing("Două transporturi pe lună suportate de Artfest"),
      preparing("Două videoclipuri de promovare pe lună, realizate de Artfest"),
      preparing("Promovarea organică a videoclipurilor"),
    ],
    aiCredits: PROPOSED_AI_CREDITS.business,
  },
];

/** Beneficiile unui plan grupate după stare (ordinea din card): disponibile, limite în analiză, în pregătire. */
export function groupPlanFeatures(features) {
  return {
    available: features.filter((f) => f.status === "available"),
    analysis: features.filter((f) => f.status === "analysis"),
    // „În curând” stă în grupul „În pregătire”, cu eticheta lui proprie
    preparing: features.filter((f) => f.status === "preparing" || f.status === "soon"),
  };
}

export const AI_CREDITS_NOTE = "sistemul de credite AI este în pregătire";

/*
 * Notă afișată sub carduri: ce înseamnă stările, comisioanele și personalizarea separată.
 */
export const PLANS_FOOTNOTE =
  "Beneficiile marcate „În pregătire” sau „În curând” nu sunt încă disponibile. Limitele marcate „În analiză” sunt doar propuneri: " +
  "nu se aplică, iar produsele și magazinele existente nu sunt afectate. " +
  "Curieratul integrat nu înseamnă transport gratuit. " +
  "Comisioanele PRO și BUSINESS se aplică doar comenzilor plasate cât timp planul este activ; " +
  "comenzile anterioare își păstrează comisionul. " +
  "Comisioanele de recomandare ale terților (ex. influenceri) se tratează separat. " +
  "Personalizarea magazinului nu este inclusă în abonamente - este un serviciu separat.";

/*
 * Tabelul „Compară toate beneficiile”. Valori: true (inclus), false (neinclus) sau un text scurt.
 * `status` pe rând = eticheta „În pregătire” / „În analiză” lângă denumire.
 */
export const COMPARISON_GROUPS = [
  {
    title: "Preț și comisioane",
    rows: [
      { label: "Preț lunar", values: ["0 lei", "149 lei", "299 lei"] },
      { label: "Preț anual", values: ["0 lei", "1.490 lei", "2.990 lei"] },
      { label: "Ofertă de lansare", values: [false, "99 lei/lună în primul an, apoi 149 lei", false] },
      // politica de comision actuală; sub politica unică devin un singur rând (features/commissionPolicy)
      {
        key: "commissionOwn",
        label: "Comenzi proprii eligibile",
        values: ["5% comision", "0% comision", "0% comision"],
      },
      {
        key: "commissionArtfest",
        label: "Comenzi aduse de platformă",
        values: ["12% comision", "5% comision", "3% comision"],
      },
    ],
  },
  {
    title: "Incluse în toate abonamentele",
    rows: COMMON_BENEFITS.map(({ label, status }) => ({ label, status, values: [true, true, true] })),
  },
  {
    title: "Magazin pe Artfest",
    rows: [
      { label: "Magazin standard în marketplace-ul Artfest", values: [true, true, true] },
      { label: "Funcționalitățile gratuite existente", values: [true, true, true] },
      { label: "Limite aplicate azi", values: ["Nelimitat", "Nelimitat", "Nelimitat"] },
      { label: "Magazine (propunere)", status: "analysis", values: ["1", "1", "Maximum 3"] },
      { label: "Produse (variantele nu se numără separat)", values: ["50", "150", "Nelimitate"] },
    ],
  },
  {
    title: "Magazin independent",
    rows: [
      { label: "Magazin online pe domeniu propriu", status: launchStatus(INDEPENDENT_STORES_LAUNCHED), values: [false, true, true] },
      { label: "Domenii standard .ro incluse", status: launchStatus(INDEPENDENT_STORES_LAUNCHED), values: [false, "1", "3, câte unul pe magazin"] },
      { label: "Înregistrare și reînnoire anuală a domeniului, suportate de Artfest", status: launchStatus(INDEPENDENT_STORES_LAUNCHED), values: [false, true, true] },
      { label: "Conectarea și administrarea domeniilor", status: launchStatus(INDEPENDENT_STORES_LAUNCHED), values: [false, true, true] },
      { label: "Store Builder: șabloane standard personalizabile", status: launchStatus(INDEPENDENT_STORES_LAUNCHED), values: [false, true, true] },
      { label: "Culori, fonturi, imagini și secțiuni personalizate", status: launchStatus(INDEPENDENT_STORES_LAUNCHED), values: [false, true, true] },
      { label: "Categorii și meniuri proprii", status: launchStatus(INDEPENDENT_STORES_LAUNCHED), values: [false, true, true] },
      { label: "Găzduire și mentenanță", status: launchStatus(INDEPENDENT_STORES_LAUNCHED), values: [false, true, true] },
      { label: "Opțiuni avansate de personalizare", status: "preparing", values: [false, false, true] },
      { label: "White-label", status: "preparing", values: [false, false, true] },
      ...CUSTOMER_ACCOUNTS_BENEFITS.map((label) => ({ label, status: launchStatus(CUSTOMER_ACCOUNTS_LAUNCHED, "soon"), values: [false, false, true] })),
    ],
  },
  {
    title: "Livrare și promovare",
    rows: [
      { label: "Transporturi suportate de Artfest", status: "preparing", values: [false, false, "2 pe lună"] },
      { label: "Videoclipuri de promovare realizate de Artfest", status: "preparing", values: [false, false, "2 pe lună"] },
      { label: "Promovarea organică a videoclipurilor", status: "preparing", values: [false, false, true] },
    ],
  },
  {
    title: "Credite AI",
    rows: [
      {
        key: "aiMonthlyCredits", // completat cu valorile din Admin (comparisonGroupsWithAiCredits)
        label: "Credite AI gratuite lunar",
        values: [
          `${PROPOSED_AI_CREDITS.basic} credite`,
          `${PROPOSED_AI_CREDITS.pro} credite`,
          `${PROPOSED_AI_CREDITS.business} credite`,
        ],
      },
      // „În pregătire” până când cumpărarea e efectiv pornită pe server (completat de comparisonGroupsWithAiCredits)
      { key: "aiExtraCredits", label: AI_CREDITS_EXTRA, status: "preparing", values: [true, true, true] },
    ],
  },
  {
    title: "Personalizare magazin",
    rows: [
      {
        label: "Serviciu separat, cu plată unică",
        values: ["Disponibil separat", "Disponibil separat", "Disponibil separat"],
      },
    ],
  },
];

/*
 * Servicii de personalizare - SEPARATE de abonamente, cu plată unică. Doar prezentate: fără
 * comandă, formular sau plată. Nu țin loc de abonament: publicarea magazinului independent cere plan activ.
 */
const ACTIVE_PLAN_NOTE = "Plată unică, distinctă de abonament. Publicarea magazinului independent necesită un abonament activ.";

export const CUSTOMIZATION_SERVICES = [
  {
    code: "store",
    name: "Personalizare profesională",
    priceLabel: "599 lei",
    priceNote: "plată unică",
    includes: [
      "Personalizarea meniului",
      "Organizarea paginilor",
      "Bannere personalizate",
      "Adaptarea șablonului standard la brand",
      "Optimizare pentru desktop și mobil",
      "O rundă de modificări",
    ],
    note: ACTIVE_PLAN_NOTE,
  },
  {
    code: "signature",
    name: "Signature",
    priceLabel: "de la 1.499 lei",
    priceNote: "plată unică",
    includes: [
      "Șablon exclusiv",
      "Concept vizual individual",
      "Pagini personalizate",
      "Design realizat după preferințele clientului",
      "Optimizare pentru desktop și mobil",
      "Două runde de modificări",
    ],
    note: ACTIVE_PLAN_NOTE,
  },
];

export const CUSTOMIZATION_AVAILABILITY_NOTE =
  "Serviciile de personalizare sunt opționale și separate de abonamente. Nu pot fi comandate încă.";

/*
 * Cum va decurge serviciul (pagina „Design magazin”) - realizat de echipa
 * Artfest, NU de vânzător într-un editor (editorul nu există).
 */
export const CUSTOMIZATION_STEPS = [
  { title: "Discuție inițială", text: "Ne spui ce vinzi, cui te adresezi și cum vrei să arate magazinul." },
  { title: "Propunere vizuală", text: "Echipa Artfest pregătește aspectul pornind de la un șablon sau de la zero (Signature)." },
  { title: "Revizuire", text: "Verifici rezultatul și ceri ajustări, în limita rundelor incluse." },
  { title: "Publicare", text: "Echipa Artfest publică varianta aprobată de tine." },
];

/*
 * Transformă răspunsul real de la GET /api/vendors/me/subscription/status
 * într-o vedere pentru UI. Nu inventează nimic: dacă răspunsul lipsește
 * sau nu are plan, întoarce state "none"/"unknown".
 *
 * planCode: codul REAL din DB (basic / pro / business / planuri istorice).
 */
export function resolveCurrentPlanView(status) {
  if (!status || typeof status !== "object") {
    return { state: "unknown" };
  }

  if (status.ok === false || !status.plan) {
    return { state: "none" };
  }

  const plan = status.plan;
  const planCode = String(plan.code || "").toLowerCase();
  const commissionBps = Number.isFinite(Number(plan.commissionBps))
    ? Number(plan.commissionBps)
    : null;

  return {
    state: "active",
    planCode,
    planName: plan.name || planCode.toUpperCase(),
    priceCents: Number.isFinite(Number(plan.priceCents)) ? Number(plan.priceCents) : null,
    commissionBps,
    status: status.status || null,
    endAt: status.endAt || null,
    isFree: planCode === "basic" || Number(plan.priceCents) === 0,
  };
}

export function formatBpsPercent(bps) {
  if (bps === null || bps === undefined || !Number.isFinite(Number(bps))) return "";
  const pct = Number(bps) / 100;
  return `${Number.isInteger(pct) ? pct : pct.toFixed(1).replace(".", ",")}%`;
}
