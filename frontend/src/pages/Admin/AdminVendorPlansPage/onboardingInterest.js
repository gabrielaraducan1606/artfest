// Etichetele pentru „Preferințe de la înregistrare”. Fără JSX.
// Cheile = backend/src/config/vendorOnboarding.js și stările din adminOnboardingChoicesRoutes.js.

export const DOMAIN_LABELS = { handmade_events: "Handmade sau evenimente", other: "Alt domeniu" };
export const SITE_TYPE_LABELS = { online_store: "Magazin online", presentation: "Site de prezentare" };
export const INTEREST_LABELS = { basic: "Basic", pro: "Pro", business: "Business" };

const BILLING_LABELS = {
  free: "gratuit",
  paid: "achitat",
  grace: "reînnoire neîncasată",
  granted: "acordat, fără plată",
};

export const activePlanLabel = ({ name, billing }) => `${name}, ${BILLING_LABELS[billing]}`;

export function filterOptions(counts) {
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  return [
    { code: "", label: `Toți (${total})`, count: total },
    ...Object.entries(INTEREST_LABELS).map(([code, label]) => ({ code, label: `${label} (${counts[code] || 0})`, count: counts[code] || 0 })),
  ];
}
