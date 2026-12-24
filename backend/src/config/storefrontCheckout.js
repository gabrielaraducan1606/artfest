// backend/src/config/storefrontCheckout.js
//
// Pornirea plasării comenzilor pe domeniul propriu al magazinelor (services/storefront/storefrontCheckout.js).
//
//   STOREFRONT_CHECKOUT_ENABLED
//     - "1" / "true"       pornită explicit;
//     - orice altă valoare („0”, „false”, „off”…) = OPRITĂ explicit, inclusiv local;
//     - nesetată           OPRITĂ, cu excepția mediului local autorizat (config/localTestEnvironment.js: fără server
//                          publicat și cu TOATE conexiunile pe baza DEV / localhost; NODE_ENV singur nu ajunge).
//
// testMode = mediul local autorizat: pagina anunță că e un test, iar documentele legale provizorii sunt acceptate
// DOAR aici. Emailurile de plasare rămân oprite indiferent de setare.
//
// Plata cu cardul (aceeași infrastructură Stripe Connect ca marketplace-ul: Artfest încasează, transferul către
// furnizor după confirmarea plății prin webhook): pornită doar împreună cu plasarea și doar cu Stripe configurat;
// în mediul local autorizat DOAR cu o cheie Stripe de TEST (o cheie live nu pornește niciodată cardul local).
// Sameday prin Artfest rămâne oprit pe domeniul propriu în această etapă (curieratul nu se modifică).

import { isLocalTestEnvironment } from "./localTestEnvironment.js";

export const STOREFRONT_TEST_NOTICE = "Mediu de test – comanda se salvează în baza de test";

/** Cheia Stripe permite plăți: în mediul local doar o cheie de TEST. */
export function stripeCardKeyAllowed(env = process.env, { testMode = isLocalTestEnvironment(env) } = {}) {
  const key = String(env.STRIPE_SECRET_KEY || "").trim();
  if (!key) return false;
  return testMode ? /^(sk|rk)_test_/.test(key) : true;
}

export function storefrontCheckoutFlags(env = process.env) {
  const raw = String(env.STOREFRONT_CHECKOUT_ENABLED ?? "").trim().toLowerCase();
  const testMode = isLocalTestEnvironment(env);
  const placeEnabled = raw ? raw === "1" || raw === "true" : testMode;
  return {
    placeEnabled,
    testMode,
    cardEnabled: placeEnabled && stripeCardKeyAllowed(env, { testMode }),
    // Sameday prin Artfest pe domeniul propriu: aceeași infrastructură ca marketplace-ul (opt-in magazin, card
    // obligatoriu, tariful Admin / estimarea Sameday). Doar explicit, cu plasarea pornită; implicit OPRIT.
    samedayEnabled: placeEnabled && String(env.STOREFRONT_SAMEDAY_ENABLED ?? "").trim().toLowerCase() === "true",
    // emailurile de plasare către client și furnizor sunt pregătite, nu trimise
    emailsEnabled: false,
  };
}
