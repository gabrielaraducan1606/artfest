// backend/src/config/aiFeatures.js
//
// Registrul CENTRAL al funcționalităților AI (decizia din 2026-12-09, docs/credite-ai-analiza.md).
//
// Fiecare apel către OpenAI are o funcționalitate (feature), stabilită DOAR pe server
// (middleware pe rută sau withAiFeature în serviciu - services/ai/aiUsageContext.js),
// niciodată din corpul cererii. Categoria funcționalității decide dacă apelul ar consuma
// credite AI ale furnizorului:
//
//  - ASSISTANT_INFO: asistentul AI gratuit (întrebări, explicații, ajutor de utilizare) - NU consumă;
//  - VENDOR_ACTION: generare / analiză / configurare / automatizare cerute de furnizor - consumă;
//  - BUYER_ACTION: acțiuni ale cumpărătorilor și vizitatorilor - NU consumă credite de furnizor;
//  - INFLUENCER_ACTION: acțiuni ale influencerilor - NU consumă credite de furnizor;
//  - PLATFORM_INTERNAL: moderare, verificări, procesare automată Artfest - NU consumă NICIODATĂ.
//
// Prețul în credite e fix pe acțiune (nu pe tokeni) și NU depinde de model.
// Creditele NU se aplică încă: registrul e folosit doar pentru monitorizare și consum „în umbră”.

export const AI_CATEGORIES = Object.freeze({
  ASSISTANT_INFO: "assistant_info",
  VENDOR_ACTION: "vendor_action",
  BUYER_ACTION: "buyer_action",
  INFLUENCER_ACTION: "influencer_action",
  PLATFORM_INTERNAL: "platform_internal",
});

const C = AI_CATEGORIES;

/* Credite pentru gruparea fotografiilor: 1 credit la fiecare 4 fotografii (minimum 1). */
function batchGroupCredits({ imageCount = 1 } = {}) {
  return Math.max(1, Math.ceil(Math.max(1, Number(imageCount) || 1) / 4));
}

export const AI_FEATURES = Object.freeze({
  /* ---------- asistentul gratuit (întrebări și utilizarea platformei) ---------- */
  assistant_classify: { category: C.ASSISTANT_INFO, label: "Asistent: înțelegerea întrebării" },
  assistant_knowledge: { category: C.ASSISTANT_INFO, label: "Asistent: răspuns din ghidul platformei" },
  assistant_chat: { category: C.ASSISTANT_INFO, label: "Asistent: conversație generală" },
  assistant_vendor_platform: { category: C.ASSISTANT_INFO, label: "Asistent: ajutor pentru platforma vânzătorului" },

  /* ---------- acțiuni ale furnizorului (consumă credite după activare) ---------- */
  assistant_platform_action: {
    category: C.VENDOR_ACTION,
    credits: 1,
    label: "Asistent: execută o acțiune în cont (produs, costuri, profil, comandă)",
  },
  assistant_command: { category: C.VENDOR_ACTION, credits: 1, label: "Comandă rapidă în Costuri și profit" },
  product_analyze: { category: C.VENDOR_ACTION, credits: 2, label: "Analiză produs din fotografii" },
  product_batch_group: { category: C.VENDOR_ACTION, credits: batchGroupCredits, label: "Grupare fotografii în produse" },
  product_order_assistant: { category: C.VENDOR_ACTION, credits: 1, label: "Completare produs cu AI" },
  product_image_enhance: { category: C.VENDOR_ACTION, credits: 5, label: "Îmbunătățire imagine produs" },
  price_calculator_turn: { category: C.VENDOR_ACTION, credits: 1, label: "Calculator de preț" },
  costing_analyze_image: { category: C.VENDOR_ACTION, credits: 2, label: "Costuri din fotografie" },
  vendor_collections_ai: { category: C.VENDOR_ACTION, credits: 1, label: "Găsește produse cu AI (colecții)" },

  /* ---------- cumpărători și vizitatori ---------- */
  buyer_product_search: { category: C.BUYER_ACTION, label: "Căutare AI produse (text, cadouri, buget)" },
  buyer_image_search: { category: C.BUYER_ACTION, label: "Căutare după fotografie" },
  customer_request_analyze: { category: C.BUYER_ACTION, label: "Cerere client: analiză" },
  customization_quantity_check: { category: C.BUYER_ACTION, label: "Verificare fotografii vs cantitate" },

  /* ---------- influenceri ---------- */
  influencer_recommend: { category: C.INFLUENCER_ACTION, label: "Recomandări AI pentru colecții" },

  /* ---------- operațiuni interne Artfest (nu consumă niciodată credite) ---------- */
  product_moderation: { category: C.PLATFORM_INTERNAL, label: "Moderare produs" },
  product_publish_check: { category: C.PLATFORM_INTERNAL, label: "Verificare la publicare" },
  message_moderation: { category: C.PLATFORM_INTERNAL, label: "Moderare mesaje" },
  image_moderation: { category: C.PLATFORM_INTERNAL, label: "Moderare imagini (mesaje, cereri)" },
  feed_title: { category: C.PLATFORM_INTERNAL, label: "Titluri pentru feed" },
  support_escalation: { category: C.PLATFORM_INTERNAL, label: "Escaladare către suport" },
  homepage_feature_image: { category: C.PLATFORM_INTERNAL, label: "Imagine Produsul zilei (Admin)" },
  // pornită doar din Admin (catalogul public /cadou al Târgului): procesare internă, fără credite de furnizor
  fair_catalog_classify: { category: C.PLATFORM_INTERNAL, label: "Clasificare catalog Târg (Admin)" },

  /* apel fără funcționalitate atribuită: apare în monitorizare ca problemă de rezolvat */
  unattributed: { category: C.PLATFORM_INTERNAL, label: "Neatribuit" },
});

export function getAiFeature(key) {
  return Object.prototype.hasOwnProperty.call(AI_FEATURES, key) ? AI_FEATURES[key] : null;
}

/** Consumă credite de furnizor? Doar VENDOR_ACTION. */
export function isMeteredFeature(key) {
  return getAiFeature(key)?.category === C.VENDOR_ACTION;
}

/**
 * Costul în credite al unei acțiuni, calculat ÎNAINTE de execuție.
 * 0 pentru tot ce nu e VENDOR_ACTION (asistent gratuit, cumpărători, operațiuni interne).
 * overrides: prețurile setate din Admin (services/ai/aiSettings.js), { feature: credite }.
 * Pentru gruparea fotografiilor valoarea din Admin înseamnă „credite la fiecare 4 fotografii”.
 */
export function creditCostFor(key, input = {}, overrides = null) {
  const feature = getAiFeature(key);
  if (!feature || feature.category !== C.VENDOR_ACTION) return 0;
  const override = overrides && Object.prototype.hasOwnProperty.call(overrides, key) ? Number(overrides[key]) : NaN;
  let credits;
  if (Number.isFinite(override)) {
    credits = typeof feature.credits === "function" ? override * batchGroupCredits(input) : override;
  } else {
    credits = typeof feature.credits === "function" ? feature.credits(input) : feature.credits;
  }
  return Math.max(0, Math.trunc(Number(credits) || 0));
}

/** Prețul de bază (fără Admin) afișabil: pentru grupare, creditele la fiecare 4 fotografii. */
export function defaultFeatureCredits() {
  return Object.fromEntries(
    Object.entries(AI_FEATURES)
      .filter(([, f]) => f.category === C.VENDOR_ACTION)
      .map(([key, f]) => [key, typeof f.credits === "function" ? 1 : f.credits])
  );
}

/** Creditele lunare incluse în abonamente (decizia 2026-12-09; se pot ajusta din Admin). */
export const DEFAULT_PLAN_MONTHLY_CREDITS = Object.freeze({ basic: 20, pro: 100, business: 300 });

/**
 * Funcționalitățile pe care Admin le poate opri individual. Operațiunile interne (moderare,
 * verificări) NU: oprirea lor ar lăsa produse și mesaje neverificate.
 */
export function isAdminToggleableFeature(key) {
  const feature = getAiFeature(key);
  return Boolean(feature) && key !== "unattributed" && feature.category !== C.PLATFORM_INTERNAL;
}

/** Tabelul de prețuri afișabil (fără funcții). */
export function creditPriceTable() {
  return Object.entries(AI_FEATURES)
    .filter(([, f]) => f.category === C.VENDOR_ACTION)
    .map(([key, f]) => ({
      feature: key,
      label: f.label,
      credits: typeof f.credits === "function" ? null : f.credits,
      rule: key === "product_batch_group" ? "1 credit la fiecare 4 fotografii" : null,
    }));
}

/*
 * Moduri (variabile de mediu, citite la fiecare apel):
 *  - AI_CREDITS_MODE: off (implicit) | observe | shadow.
 *    „enforce” NU e disponibil încă: e tratat ca „shadow” (nu blochează pe nimeni).
 *  - AI_USAGE_MONITOR: auto (implicit) | db | memory | log | off.
 *    „auto” / „db” scriu agregatele zilnice în tabelul AiUsageStat (services/ai/aiUsageStore.js),
 *    în bloc, fără să întârzie apelul AI; fără tabel (migrația neaplicată) rămân doar în memorie
 *    („db” doar avertizează în plus). „memory” = doar în proces, „log” = memorie + jurnal.
 */
export function resolveAiCreditsMode(env = process.env) {
  const raw = String(env.AI_CREDITS_MODE ?? "").trim().toLowerCase();
  if (raw === "observe" || raw === "shadow") return raw;
  if (raw === "enforce") return "shadow";
  return "off";
}

export function resolveAiUsageMonitorMode(env = process.env) {
  const raw = String(env.AI_USAGE_MONITOR ?? "").trim().toLowerCase();
  return ["off", "log", "db", "memory"].includes(raw) ? raw : "auto";
}
