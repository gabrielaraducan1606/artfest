// src/pages/Vendor/Subscription/subscriptionView.js
//
// Textele stării abonamentului, din răspunsul GET /api/billing/subscription.
// Fără JSX și fără apeluri API. Nu decide nimic: starea și acțiunile vin de la server.

import { subscriptionCommissionFacts } from "../../../features/commissionPolicy/commissionPolicyView.js";

export function formatLei(cents) {
  const value = Number(cents || 0) / 100;
  return `${value.toLocaleString("ro-RO", { minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2 })} lei`;
}

export const formatDate = (value) =>
  value ? new Date(value).toLocaleDateString("ro-RO", { day: "numeric", month: "long", year: "numeric" }) : "";

const formatDateTime = (value) =>
  new Date(value).toLocaleString("ro-RO", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });

export const periodLabel = (period) => (period === "year" ? "/an" : "/lună");

export const paymentStatusLabel = (status) => ({ paid: "Plătită", open: "Neplătită", uncollectible: "Neîncasată" })[status] || status;

const STATUS_LABELS = {
  free: "Activ",
  active: "Activ",
  renewing: "Reînnoire în curs",
  grace: "Plată eșuată",
  canceling: "Anulat, activ până la expirare",
};

function noticeOf(sub) {
  if (sub.state === "grace") {
    return `Reînnoirea nu a putut fi încasată. Păstrezi beneficiile ${sub.plan.name} până la ${formatDateTime(sub.graceEndsAt)}. Dacă plata nu reușește până atunci, treci automat pe Basic, iar magazinul tău rămâne activ.`;
  }
  if (sub.state === "renewing") return "Reînnoirea este în curs de încasare. Beneficiile rămân active.";
  if (sub.state === "canceling") {
    return `Nu se mai face nicio plată. Beneficiile rămân până la ${formatDate(sub.paidThrough)}, apoi treci pe Basic. Poți reactiva abonamentul până la această dată.`;
  }
  if (sub.pendingChange) {
    return `Trecerea pe ${sub.pendingChange.planName} așteaptă plata diferenței. Până atunci rămâi pe ${sub.plan.name}.`;
  }
  if (sub.scheduledChange) {
    const { planName, period, priceCents, effectiveAt } = sub.scheduledChange;
    return `Din ${formatDate(effectiveAt)} treci pe ${planName}, ${formatLei(priceCents)}${periodLabel(period)}.`;
  }
  if (sub.paymentPending) return "Ultima plată începută nu este confirmată. Planul se activează doar după confirmarea plății.";
  return "";
}

/**
 * O plată începută în Stripe a cărei confirmare nu a ajuns la noi (webhook lipsă - ex. local fără
 * `stripe listen` - sau întoarcerea din Stripe întreruptă): pe Basic, dar cu client Stripe.
 * Serverul verifică atunci, la Stripe, doar rândurile proprii în curs (fără plăți noi).
 */
export const needsReconcile = (sub) => Boolean(sub && sub.state === "free" && (sub.paymentPending || sub.hasStripeCustomer));

export function describeSubscription(sub) {
  const facts = [["Preț", sub.priceCents ? `${formatLei(sub.priceCents)}${periodLabel(sub.period)}` : "Gratuit"]];
  if (sub.activeOffer) {
    facts.push(["Oferta de lansare", `până la ${formatDate(sub.activeOffer.endsAt)}, apoi ${formatLei(sub.activeOffer.regularPriceCents)}/lună`]);
  }
  if (sub.nextPaymentAt) facts.push(["Următoarea plată", `${formatDate(sub.nextPaymentAt)}, ${formatLei(sub.nextPaymentCents)}`]);
  else if (sub.paidThrough) facts.push([sub.state === "grace" || sub.state === "renewing" ? "Perioadă plătită până la" : "Expiră la", formatDate(sub.paidThrough)]);
  // politica în vigoare: un rând (procent unic) sau două (după proveniența comenzii)
  // Basic: fără procent pentru domeniul propriu (nu poate vinde acolo)
  facts.push(...subscriptionCommissionFacts(sub.commissions, { ownStoreAvailable: String(sub.plan?.code || "") !== "basic" }));

  return {
    statusLabel: STATUS_LABELS[sub.state] || sub.state,
    warning: sub.state === "grace" || Boolean(sub.pendingChange),
    notice: noticeOf(sub),
    facts,
  };
}

export function cancelConfirmation(sub) {
  if (sub.graceEndsAt) {
    return "Perioada plătită s-a încheiat. La anulare oprim încasarea reînnoirii și treci imediat pe Basic. Magazinul și produsele tale rămân active.";
  }
  return `Nu se mai face nicio plată. Păstrezi beneficiile ${sub.plan.name} până la ${formatDate(sub.paidThrough)}, apoi treci pe Basic. Magazinul și produsele tale rămân active.`;
}

/** Oferta afișată pe cardul unui plan; null = preț întreg. Disponibilitatea o decide serverul. */
export function offerForCard({ planCode, period, subscription, purchasable }) {
  const offer = subscription?.availableOffer;
  return purchasable && offer?.planCode === planCode && offer.period === period ? offer : null;
}

/* ---------- Oferta de lansare: texte ---------- */

const offerMonthsText = (months) => (months === 12 ? "în primul an" : `în primele ${months} luni`);
// „20 de abonați”, „15 abonați”: în română, de la 20 în sus (și la sute) numeralul cere „de”
const withDe = (n) => (n % 100 === 0 || n % 100 >= 20 ? `${n} de` : String(n));
const offerSeatsText = (maxClaims) =>
  maxClaims === 1 ? "Disponibilă primului abonat Pro eligibil." : `Disponibilă primilor ${withDe(maxClaims)} abonați Pro eligibili.`;

/**
 * Caseta ofertei: „99 lei/lună în primul an”, „apoi 149 lei/lună”, „Disponibilă primilor 20 de abonați Pro eligibili.”
 * offer = { priceCents, months, maxClaims } de la server (numărul de locuri e cel din Admin).
 */
export function launchPromoView(offer, regularPriceCents) {
  const headline = `${formatLei(offer.priceCents)}/lună ${offerMonthsText(offer.months)}`;
  const after = `apoi ${formatLei(regularPriceCents)}/lună`;
  const conditions = Number.isInteger(offer.maxClaims) && offer.maxClaims > 0 ? offerSeatsText(offer.maxClaims) : "Locuri limitate.";
  return { headline, after, conditions, text: `Ofertă de lansare – ${headline}, ${after}. ${conditions}` };
}

/** Oferta publică din GET /api/billing/plans (pornită, în termen, cu locuri libere); altfel null. */
export function normalizeLaunchOffer(response) {
  const o = response?.launchOffer;
  const valid = o && Number.isInteger(o.priceCents) && Number.isInteger(o.months) && Number.isInteger(o.maxClaims) && o.maxClaims > 0;
  return valid ? { planCode: o.planCode, period: o.period, priceCents: o.priceCents, months: o.months, maxClaims: o.maxClaims } : null;
}

/**
 * Caseta informativă a ofertei pe card: doar cât timp oferta e pornită și mai are locuri.
 * Cu locurile epuizate, oferta oprită sau răspunsul serverului lipsă, cardul arată doar prețul întreg.
 */
export function plansWithLaunchOffer(plans, launchOffer) {
  return plans.map((plan) => {
    if (!plan.promo) return plan;
    if (!launchOffer) return { ...plan, promo: null };
    return { ...plan, promo: { ...plan.promo, ...launchPromoView(launchOffer, plan.prices.month.cents) } };
  });
}

export const fiscalInvoiceLabel = (status) =>
  ({ issued: "Factură fiscală emisă", simulated: "Factură de probă, fără valoare fiscală", processing: "Factură fiscală în pregătire" })[status] || "";

/**
 * Butonul unui card de plan. `purchasable` vine de la server (GET /api/billing/plans):
 * cât timp planul nu e lansat, cardul rămâne informativ.
 * @returns {{ type: "current" | "soon" | "none" | "checkout" | "change", label: string }}
 */
export function planAction({ planCode, period, subscription, purchasable }) {
  if (!subscription) return { type: "none", label: "" };
  const isCurrent = subscription.plan.code === planCode;

  if (planCode === "basic") {
    return isCurrent ? { type: "current", label: "Folosești acest plan" } : { type: "none", label: "Plan gratuit" };
  }
  if (isCurrent && (subscription.period === period || !purchasable)) return { type: "current", label: "Folosești acest plan" };
  if (!purchasable) return { type: "soon", label: "Disponibil în curând" };
  if (subscription.actions.change) {
    return { type: "change", label: isCurrent ? `Treci pe plata ${period === "year" ? "anuală" : "lunară"}` : "Schimbă planul" };
  }
  if (subscription.actions.checkout) return { type: "checkout", label: "Activează abonamentul" };
  return { type: "none", label: "Indisponibil până la clarificarea abonamentului actual" };
}

/**
 * Selecția cu săgețile într-un grup de carduri (radio): următorul / precedentul cod, circular.
 * null = tasta nu mută selecția.
 */
export function nextPlanCode(codes, current, key) {
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[key];
  if (key === "Home") return codes[0] ?? null;
  if (key === "End") return codes.at(-1) ?? null;
  if (!step || !codes.length) return null;
  const i = codes.indexOf(current);
  if (i < 0) return codes[step > 0 ? 0 : codes.length - 1];
  return codes[(i + step + codes.length) % codes.length];
}

/**
 * Bara de activare pentru planul selectat: rezumat + butonul (sau un text, fără buton).
 * Acțiunea vine din planAction (aceleași reguli ca înainte); doar eticheta e cu numele planului.
 */
const PLAN_DISPLAY_NAMES = { basic: "Basic", pro: "Pro", business: "Business" };
export const planDisplayName = (plan) => PLAN_DISPLAY_NAMES[plan?.code] || plan?.name || "";

/**
 * Ce plătește furnizorul la activare, înainte de Stripe: acum, lunar în perioada ofertei și după ea.
 * Cu oferta: „Plătești acum 99 lei. Următoarele 11 plăți lunare: 99 lei. Din luna a 13-a: 149 lei/lună.”
 */
export function checkoutPaymentText({ price, offer }) {
  if (!offer) return `Plătești acum ${price.label}, apoi ${price.label}${price.suffix}, cu reînnoire automată.`;
  const offerPrice = formatLei(offer.priceCents);
  return (
    `Plătești acum ${offerPrice}. Următoarele ${offer.months - 1} plăți lunare: ${offerPrice}. ` +
    `Din luna a ${offer.months + 1}-a: ${price.label}/lună, automat.`
  );
}

export function purchaseBarView({ plan, period, action, offer, subscription }) {
  if (!plan) return { summary: "Selectează abonamentul Pro sau Business.", detail: "", button: null };
  const name = planDisplayName(plan);
  const price = plan.prices[period];
  const periodText = period === "year" ? "plată anuală" : "plată lunară";
  const priceText = plan.code === "basic" ? "gratuit" : offer ? `${formatLei(offer.priceCents)}/lună ${offerMonthsText(offer.months)}, apoi ${price.label}/lună` : `${price.label}${price.suffix}`;
  const summary = `${name} · ${plan.code === "basic" ? "fără abonament" : periodText}${offer ? " · Ofertă de lansare" : ""}`;
  if (action.type === "checkout") {
    // prețul efectiv de plată e pe buton: oferta (99 lei) sau prețul întreg, niciodată de ghicit
    const nowLabel = offer ? `${formatLei(offer.priceCents)}/lună` : `${price.label}${price.suffix}`;
    return { summary, detail: checkoutPaymentText({ price, offer }), button: `Activează ${name} – ${nowLabel}` };
  }
  if (action.type === "change") return { summary, detail: priceText, button: action.label };
  if (plan.code === "basic" && subscription && subscription.plan.code !== "basic") {
    return { summary, detail: "Pentru a reveni la Basic, anulează abonamentul din „Abonamentul meu”.", button: null };
  }
  return { summary, detail: action.label || priceText, button: null };
}

/** Tabelul de comparație: rândul „Ofertă de lansare” doar cât timp oferta e disponibilă, cu locurile din Admin. */
export function comparisonGroupsWithLaunchOffer(groups, launchOffer, regularPriceCents) {
  return groups.map((group) => {
    const index = group.rows.findIndex((r) => r.label === "Ofertă de lansare");
    if (index < 0) return group;
    const rows = [...group.rows];
    if (!launchOffer) rows.splice(index, 1);
    else {
      const view = launchPromoView(launchOffer, regularPriceCents);
      rows[index] = { ...rows[index], values: rows[index].values.map((v) => (v === false ? v : `${view.headline}, ${view.after}. ${view.conditions}`)) };
    }
    return { ...group, rows };
  });
}

/* ---------- modalul de bun venit după activarea unui abonament plătit ---------- */

export const WELCOME_STORAGE_PREFIX = "artfest:subscription-welcome:";

/**
 * Cheia activării confirmate de server: planul + finalul primei perioade plătite. O reînnoire
 * schimbă perioada, dar nu trece prin întoarcerea din Stripe Checkout, deci nu redeschide modalul.
 * null = nu e o activare plătită confirmată (nu se afișează nimic).
 */
export function welcomeKey(sub) {
  if (!sub || sub.state === "free" || !["pro", "business"].includes(sub.plan?.code)) return null;
  return `${WELCOME_STORAGE_PREFIX}${sub.plan.code}:${sub.paidThrough || sub.nextPaymentAt || "activ"}`;
}

/** Modalul apare o singură dată pentru activarea respectivă (storage = localStorage, injectabil în teste). */
export function takeWelcome(sub, storage) {
  const key = welcomeKey(sub);
  if (!key) return false;
  try {
    if (storage?.getItem(key)) return false;
    storage?.setItem(key, new Date().toISOString());
  } catch {
    // fără storage (mod privat): se afișează, dar doar la această întoarcere din Stripe
  }
  return true;
}
