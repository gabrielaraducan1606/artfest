// src/features/aiCredits/aiCreditsView.js
//
// Textele și calculele de afișare pentru „Creditele tale AI” (dashboard, asistent, alegerea pachetului).
// Backend: /api/vendor/ai-credits (backend/src/routes/vendorAiCreditsRoutes.js). Soldul nu e niciodată negativ.

export const AI_CREDITS_BASE = "/api/vendor/ai-credits";

export const FREE_ASSISTANT_NOTE = "Întrebările către asistentul AI sunt gratuite și nu consumă credite.";

export const PLAN_LABELS = { basic: "Basic", pro: "Pro", business: "Business" };

/** Acțiunile AI ale furnizorului (aceleași chei ca registrul din backend, config/aiFeatures.js). */
export const FEATURE_LABELS = {
  product_analyze: "Analiză produs din fotografii",
  product_batch_group: "Grupare fotografii în produse",
  product_order_assistant: "Completare produs cu AI",
  product_image_enhance: "Îmbunătățire imagine produs",
  price_calculator_turn: "Calculator de preț",
  costing_analyze_image: "Costuri din fotografie",
  vendor_collections_ai: "Găsește produse cu AI (colecții)",
  assistant_platform_action: "Acțiune făcută de asistent în cont",
  assistant_command: "Comandă rapidă în Costuri și profit",
};

const nf = new Intl.NumberFormat("ro-RO");
const atLeastZero = (n) => Math.max(0, Math.trunc(Number(n) || 0));

export function formatCredits(n) {
  const v = atLeastZero(n);
  return v === 1 ? "1 credit" : `${nf.format(v)} credite`;
}

export function formatDate(iso, withTime = false) {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleString("ro-RO", {
    timeZone: "Europe/Bucharest",
    day: "numeric",
    month: "long",
    year: "numeric",
    ...(withTime ? { hour: "2-digit", minute: "2-digit" } : {}),
  });
}

export function formatPrice(priceCents, currency = "RON") {
  const lei = (Number(priceCents) || 0) / 100;
  const text = new Intl.NumberFormat("ro-RO", { minimumFractionDigits: lei % 1 ? 2 : 0, maximumFractionDigits: 2 }).format(lei);
  return currency === "RON" ? `${text} lei` : `${text} ${currency}`;
}

/** Rândurile soldului din dashboard. Toate >= 0. */
export function walletRows(wallet) {
  if (!wallet) return [];
  return [
    { key: "monthly", label: "Credite lunare rămase", value: atLeastZero(wallet.monthly), hint: `din ${formatCredits(wallet.monthlyAllowance)} pe lună` },
    { key: "purchased", label: "Credite cumpărate", value: atLeastZero(wallet.purchased), hint: "nu expiră" },
    { key: "bonus", label: "Credite bonus", value: atLeastZero(wallet.bonus), hint: "nu expiră" },
  ];
}

/** Textul pentru următoarea alocare lunară. */
export function nextGrantText(wallet) {
  if (!wallet?.nextGrantAt) return "";
  const plan = PLAN_LABELS[wallet.planCode] || wallet.planCode || "";
  return `${formatDate(wallet.nextGrantAt)}: primești ${formatCredits(wallet.monthlyAllowance)}${plan ? ` (abonament ${plan})` : ""}. Creditele lunare nefolosite nu se reportează.`;
}

/** O intrare din istoric: { title, amount, sign: "minus" | "plus" }. */
export function historyItem(h) {
  const credits = formatCredits(h?.credits);
  switch (h?.kind) {
    case "usage":
      return { title: FEATURE_LABELS[h.feature] || "Acțiune AI", amount: `${credits} folosite`, sign: "minus" };
    case "monthly_grant":
      return { title: "Alocare lunară", amount: `+${credits}`, sign: "plus" };
    case "monthly_topup":
      return { title: "Diferență după schimbarea abonamentului", amount: `+${credits}`, sign: "plus" };
    case "bonus":
      return { title: "Credite bonus de la Artfest", amount: `+${credits}`, sign: "plus" };
    case "purchase":
      return { title: "Pachet de credite cumpărat", amount: `+${credits}`, sign: "plus" };
    case "released":
      return { title: `${FEATURE_LABELS[h.feature] || "Acțiune AI"} - nereușită`, amount: "credite restituite", sign: "plus" };
    case "monthly_expired":
      return { title: "Credite lunare expirate la sfârșitul lunii", amount: `-${credits}`, sign: "minus" };
    case "purchase_refund":
      return { title: "Rambursare pachet (credite neconsumate)", amount: `-${credits}`, sign: "minus" };
    case "purchase_refund_reverted":
      return { title: "Rambursare anulată: credite restituite", amount: `+${credits}`, sign: "plus" };
    default:
      return { title: "Credite AI", amount: credits, sign: "plus" };
  }
}

/** Ce se afișează la un pachet înainte de confirmare (numărul EFECTIV de credite disponibile după cumpărare). */
export function packSummary(item) {
  if (!item?.pack) return null;
  const q = item.quote || {};
  return {
    id: item.pack.id,
    name: item.pack.name,
    price: formatPrice(item.pack.priceCents, item.pack.currency),
    packCredits: formatCredits(q.packCredits ?? item.pack.credits),
    willBecomeAvailable: formatCredits(q.willBecomeAvailable ?? item.pack.credits),
    availableAfter: formatCredits(q.availableAfter),
    compensates: atLeastZero(q.compensated) > 0,
    text: item.text || "",
  };
}

/** Mesajul de stare când portofelul nu e gata (migrații neaplicate / baza indisponibilă). */
export function unavailableText(data) {
  if (!data || data.available !== false) return "";
  return data.reason === "wallet_not_ready"
    ? "Creditele AI vor apărea aici în curând."
    : "Soldul creditelor AI nu poate fi afișat momentan. Încearcă din nou mai târziu.";
}

/** Ordinea de consum (backend: aiCreditWalletRules.applyCharge): lunare, apoi bonus, apoi cumpărate. */
export const CONSUMPTION_ORDER_NOTE = "Se folosesc întâi creditele lunare, apoi cele bonus, apoi cele cumpărate.";
export const PURCHASE_TERMS = [
  "Plată unică, fără abonament și fără plăți automate.",
  "Creditele cumpărate nu expiră și se adaugă după confirmarea plății.",
  CONSUMPTION_ORDER_NOTE,
];

/** Rezumatul din panoul asistentului. Toate valorile >= 0. */
export function assistantSummary(wallet) {
  if (!wallet) return null;
  const included = atLeastZero(wallet.monthlyAllowance);
  const monthlyLeft = atLeastZero(wallet.monthly);
  return {
    total: atLeastZero(wallet.available),
    included,
    monthlyLeft,
    monthlyUsed: Math.max(0, included - monthlyLeft),
    extra: atLeastZero(wallet.purchased) + atLeastZero(wallet.bonus),
    purchased: atLeastZero(wallet.purchased),
    bonus: atLeastZero(wallet.bonus),
    nextGrant: wallet.nextGrantAt ? formatDate(wallet.nextGrantAt) : "",
    expiry: monthlyLeft > 0 && wallet.nextGrantAt ? `${formatCredits(monthlyLeft)} lunare expiră pe ${formatDate(wallet.nextGrantAt)}.` : "",
  };
}

/** Tariful unei acțiuni, din lista /api/vendor/ai-credits (prices). */
export function priceText(prices, feature) {
  const p = (prices || []).find((x) => x.feature === feature);
  if (!p) return "";
  if (p.perPhotos) return `${formatCredits(p.credits)} la fiecare ${p.perPhotos} fotografii`;
  return p.credits > 0 ? formatCredits(p.credits) : "gratuit";
}

/** Revenirea din Stripe: ?aiCredits=success|cancelled&purchase=<id>. */
export function purchaseReturn(search) {
  const q = new URLSearchParams(search || "");
  const state = q.get("aiCredits");
  const purchaseId = q.get("purchase");
  if (!purchaseId || (state !== "success" && state !== "cancelled")) return null;
  return { state, purchaseId };
}

/** Calea curentă fără parametrii revenirii din Stripe (pentru returnPath). */
export function cleanReturnPath(pathname, search) {
  const q = new URLSearchParams(search || "");
  q.delete("aiCredits");
  q.delete("purchase");
  const rest = q.toString();
  return `${pathname || "/desktop"}${rest ? `?${rest}` : ""}`;
}

/*
 * Tarifele IMPLICITE ale celor 9 acțiuni taxabile (aceleași ca backend/src/config/aiFeatures.js). Folosite doar dacă
 * serverul nu trimite tarifele efective (cu modificările din Admin) - secțiunea nu rămâne niciodată goală.
 */
export const DEFAULT_FEATURE_PRICES = Object.freeze([
  { feature: "assistant_platform_action", credits: 1 },
  { feature: "assistant_command", credits: 1 },
  { feature: "product_analyze", credits: 2 },
  { feature: "product_batch_group", credits: 1, perPhotos: 4 },
  { feature: "product_order_assistant", credits: 1 },
  { feature: "product_image_enhance", credits: 5 },
  { feature: "price_calculator_turn", credits: 1 },
  { feature: "costing_analyze_image", credits: 2 },
  { feature: "vendor_collections_ai", credits: 1 },
]);

/** Rândurile tabelului de tarife: cele de la server sau, în lipsă, cele implicite. */
export function priceRows(prices) {
  const fromServer = Array.isArray(prices) && prices.length > 0;
  const list = fromServer ? prices : DEFAULT_FEATURE_PRICES;
  return {
    source: fromServer ? "server" : "default",
    rows: list.map((p) => ({ feature: p.feature, label: FEATURE_LABELS[p.feature] || p.label || p.feature, text: priceText(list, p.feature) })),
  };
}

/**
 * UN singur mesaj pentru furnizor când nu se poate cumpăra (motivele tehnice exacte le vede Adminul).
 * Ordinea: lipsa pachetelor, apoi restul (configurare / mediu).
 */
export function purchaseBlockedText(blockers = []) {
  const list = Array.isArray(blockers) ? blockers : [];
  if (!list.length) return "";
  if (list.length === 1 && list[0] === "no_active_packs") return "Nu există încă pachete de credite disponibile. Revino în curând.";
  if (["deployed_server", "debit_off", "stripe_not_live", "invoicing_not_live"].some((r) => list.includes(r))) return "Cumpărarea creditelor AI nu este încă disponibilă.";
  return "Cumpărarea creditelor AI nu este disponibilă momentan în acest mediu.";
}

/** Descrierea tehnică a motivelor (Admin și verificare locală). */
export const PURCHASE_BLOCKER_LABELS = {
  deployed_server: "Server publicat: cumpărarea e oprită până la aprobarea explicită AI_CREDIT_PRODUCTION_PURCHASE=approved.",
  debit_off: "Debitarea creditelor nu e activă pe acest server (AI_CREDIT_DEBIT=on + AI_CREDIT_PRODUCTION_DEBIT=approved).",
  stripe_not_live: "Producție fără cheie Stripe LIVE (sk_live_).",
  invoicing_not_live: "Facturarea reală nu e aprobată și configurată (AI_CREDIT_INVOICING_MODE=live, regimul fiscal, AI_CREDIT_LIVE_INVOICING=approved).",
  switch_off: "AI_CREDIT_PURCHASE_ENABLED nu este „true”.",
  wallet_hidden: "Portofelul nu e afișat (AI_CREDIT_WALLET_UI=off).",
  stripe_not_test: "Mediul nu e Stripe TEST local verificat (cheie sk_test_, bază DEV, APP_URL pe localhost, NODE_ENV=development).",
  webhook_secret_missing: "Lipsește secretul webhook (STRIPE_WEBHOOK_SECRET sau „npm run stripe:listen”).",
  invoicing_off: "AI_CREDIT_INVOICING_MODE este „off” (fără evidența facturii).",
  no_active_packs: "Niciun pachet activ în Admin → Consum AI → Pachete.",
};

/** Cardul unui pachet în „Adaugă credite AI”: credite, preț, preț pe credit. */
export function packCard(item) {
  const s = packSummary(item);
  if (!s) return null;
  const credits = atLeastZero(item.pack.credits);
  const unit = credits > 0 ? formatPrice(Math.round(Number(item.pack.priceCents) / credits), item.pack.currency) : "";
  return { ...s, credits, unitText: unit ? `${unit} / credit` : "", priceCents: atLeastZero(item.pack.priceCents), currency: item.pack.currency || "RON" };
}
