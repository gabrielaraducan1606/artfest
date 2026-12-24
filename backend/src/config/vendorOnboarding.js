// backend/src/config/vendorOnboarding.js
//
// Opțiunile din primii pași ai înregistrării unui furnizor. `available: false` = doar prezentată
// („În curând”); serverul o refuză indiferent ce trimite interfața.
//
// Concepte separate, fiecare cu locul lui:
//  - domeniul de activitate, tipul site-ului, planul DORIT -> VendorOnboardingChoice (doar intenție);
//  - planul EFECTIV -> VendorSubscription, prin services/effectivePlan.js;
//  - prezența în marketplace -> VendorService (tip + status);
//  - publicarea pe domeniu propriu -> IndependentStore + drepturile planului efectiv;
//  - serviciile de personalizare -> încă nu se vând; nu vor da drepturi de plan.

export const BUSINESS_DOMAINS = Object.freeze({
  handmade_events: { available: true },
  // magazin online exclusiv independent (Pro / Business, pe domeniu propriu); fără marketplace.
  // OPRIT TEMPORAR (decizie 2026-12-24): codul rămâne pentru Artfest Studio; activările noi sunt refuzate
  // (preferința, POST /activate-domain, magazin nou „Alt domeniu” la un cont handmade). Conturile și
  // magazinele deja clasificate „Alt domeniu” nu se modifică.
  other: { available: false },
});

export const SITE_TYPES = Object.freeze({
  online_store: { available: true },
  presentation: { available: false },
});

export const ONBOARDING_PLAN_CODES = Object.freeze(["basic", "pro", "business"]);
