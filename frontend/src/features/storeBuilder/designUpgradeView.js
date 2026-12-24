// Conținutul modalului „Salvează designul cu Pro sau Business” (Basic, la „Salvează ciorna”). Pur, testabil.
// Prețurile vin din GET /api/billing/plans (configurația existentă); oferta de lansare apare DOAR dacă serverul
// o declară disponibilă acestui furnizor (GET /api/billing/subscription -> availableOffer).

import { formatLei, launchPromoView } from "../../pages/Vendor/Subscription/subscriptionView.js";
import { DOMAIN_BENEFIT } from "../../pages/Vendor/Subscription/subscriptionPlansContent.js";

export const DESIGN_UPGRADE_URL = "/setari?tab=subscription&plan=pro";

const PAID = [
  ["pro", "Pro"],
  ["business", "Business"],
];

/**
 * @param {{ plansResponse?: object, subscription?: object, publishLaunched?: boolean }} input
 * @returns {{ benefits: string[], prices: {code: string, name: string, label: string}[], offer: null | {headline, after, conditions} }}
 */
export function designUpgradeView({ plansResponse = null, subscription = null, publishLaunched = false } = {}) {
  const items = Array.isArray(plansResponse?.items) ? plansResponse.items : [];
  const priceOf = (code) => {
    const plan = items.find((p) => p.code === code && p.interval === "month");
    return Number.isInteger(plan?.priceCents) && plan.priceCents > 0 ? plan.priceCents : null;
  };

  const benefits = [
    "Salvezi designul personalizat: șablon, culori, fonturi, imagini și secțiuni.",
    "Categorii individuale și meniu personalizat pentru magazinul tău.",
    publishLaunched
      ? "Publici magazinul pe domeniul tău propriu."
      : "Publicarea magazinului pe domeniul propriu (în curând).",
    DOMAIN_BENEFIT,
    "Business: aceleași beneficii pentru până la trei magazine.",
  ];

  const prices = PAID.map(([code, name]) => ({ code, name, cents: priceOf(code) }))
    .filter((p) => p.cents !== null)
    .map((p) => ({ code: p.code, name: p.name, label: `${formatLei(p.cents)}/lună` }));

  // oferta: doar cea declarată de server pentru ACEST furnizor (eligibil), pe Pro lunar, cu prețul întreg cunoscut
  const offer = subscription?.availableOffer;
  const regular = priceOf("pro");
  const offerView =
    offer && offer.planCode === "pro" && offer.period === "month" && Number.isInteger(offer.priceCents) && Number.isInteger(offer.months) && regular
      ? launchPromoView(offer, regular)
      : null;

  return { benefits, prices, offer: offerView };
}
