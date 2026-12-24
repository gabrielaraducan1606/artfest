// Pașii de la începutul înregistrării furnizorului. Fără JSX și fără apeluri API.
// `available` = backend/src/config/vendorOnboarding.js (testul le compară); serverul refuză
// opțiunile indisponibile indiferent de interfață.

export const DOMAIN_OPTIONS = [
  {
    code: "handmade_events",
    available: true,
    title: "Handmade sau evenimente",
    description: "Realizez produse handmade, personalizate sau ofer servicii pentru evenimente.",
  },
  {
    code: "other",
    // oprit temporar (backend/src/config/vendorOnboarding.js): disponibil în curând
    available: false,
    title: "Alt domeniu de activitate",
    description: "Vreau un magazin online pe domeniul meu, pentru o afacere din altă industrie.",
    badge: "În curând",
    note: "Folosești aceleași instrumente de administrare. Magazinul nu apare în marketplace-ul Artfest, dedicat produselor handmade și evenimentelor.",
  },
];

export const SITE_TYPE_OPTIONS = [
  {
    code: "online_store",
    available: true,
    title: "Vreau un magazin online",
    description: "Adaugă produse, vinde online și gestionează comenzile dintr-un singur loc.",
    badge: "Începe gratuit",
  },
  {
    code: "presentation",
    available: false,
    title: "Vreau un site de prezentare",
    description: "Prezintă-ți serviciile, portofoliul și proiectele și primește solicitări de la clienți.",
    badge: "În curând",
  },
];

export const PLAN_CODES = ["basic", "pro", "business"];
// „Alt domeniu de activitate”: magazinul nu intră în marketplace, deci se vinde doar pe domeniul propriu (Pro / Business)
export const OTHER_DOMAIN_PLAN_CODES = ["pro", "business"];

// Site de prezentare (PREGĂTIT, opțiunea e încă „În curând”): planuri proprii, separate de magazinele online.
// Codurile vor exista doar după aprobarea și crearea planurilor; până atunci nu se afișează nimic.
export const PRESENTATION_PLAN_CODES = ["site_basic", "site_pro", "site_business"];

/** Planurile relevante pentru alegerea făcută (domeniu + serviciu). */
export const plansForChoice = (choice) => {
  if (choice?.siteType === "presentation") return PRESENTATION_PLAN_CODES;
  return choice?.businessDomain === "other" ? OTHER_DOMAIN_PLAN_CODES : PLAN_CODES;
};

/** Alt domeniu: activarea cere confirmarea explicită a furnizorului (doar la înregistrare, nu la explorare). */
export const needsDomainConfirmation = (choice) => choice?.businessDomain === "other";
export const STEP_COUNT = 3;
export const STEP_PARAM = "pas";

const availableCode = (options, code) => (options.some((o) => o.code === code && o.available) ? code : "");

/**
 * Păstrează doar valorile care se pot alege azi; restul revin la starea inițială (fără selecții, primul
 * plan permis: Basic, iar pentru „Alt domeniu” Pro).
 */
export function cleanChoice(raw) {
  const businessDomain = availableCode(DOMAIN_OPTIONS, raw?.businessDomain);
  const allowed = plansForChoice({ businessDomain });
  return {
    businessDomain,
    siteType: availableCode(SITE_TYPE_OPTIONS, raw?.siteType),
    planCode: allowed.includes(raw?.planCode) ? raw.planCode : allowed[0],
  };
}

/** Pasul afișat: cel din adresă, dar niciodată după primul pas necompletat. */
export function resolveStep(param, choice) {
  const requested = Math.min(Math.max(Number.parseInt(param, 10) || 1, 1), STEP_COUNT);
  if (!choice.businessDomain) return 1;
  if (!choice.siteType) return Math.min(requested, 2);
  return requested;
}

const typeCode = (service) => service?.type?.code || service?.typeCode;

export const hasStore = (services) => services.some((s) => typeCode(s) === "products");

/** Furnizor înregistrat doar cu servicii (foto, muzică etc.): își continuă profilul existent. */
export const hasOnlyOtherServices = (services) => services.length > 0 && !hasStore(services);

// selecțiile rămân în tab, separat pe cont
const storageKey = (userId) => `onboarding.choice.${userId}`;

export function readStoredChoice(userId) {
  try {
    const raw = sessionStorage.getItem(storageKey(userId));
    return raw ? cleanChoice(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export function storeChoice(userId, choice) {
  try {
    sessionStorage.setItem(storageKey(userId), JSON.stringify(choice));
  } catch {
    // fără sessionStorage, selecțiile rămân doar cât e deschisă pagina
  }
}

/*
 * Furnizor existent, din dashboard: aceleași 3 pagini, doar pentru vizualizare. Nu creează magazin,
 * nu salvează selecțiile, nu redirecționează. Interesul se salvează doar prin butonul explicit.
 */
export const EXPLORE_PATH = "/vendor/servicii-si-abonamente";

/** Acțiunile din ultimul pas, în locul „Continuă gratuit”. Abonamentul se gestionează doar cu contul activ. */
export function exploreLinks({ services, canManageSubscription }) {
  return [
    { to: "/desktop", label: "Înapoi în dashboard" },
    hasStore(services) ? { to: "/onboarding/details", label: "Configurează magazinul" } : { to: "/onboarding", label: "Creează magazinul" },
    canManageSubscription && { to: "/setari?tab=subscription", label: "Gestionează abonamentul" },
  ].filter(Boolean);
}

/** Butonul „Mă interesează acest abonament”: doar pentru un plan plătit nou față de cel actual și cel deja salvat. */
export function interestAction({ planCode, savedPlanCode, currentPlanCode }) {
  if (planCode === "basic") return { enabled: false, reason: "Basic este gratuit: nu este nevoie să îți exprimi interesul." };
  if (planCode === currentPlanCode) return { enabled: false, reason: "Este abonamentul tău actual." };
  if (planCode === savedPlanCode) return { enabled: false, reason: "Interesul pentru acest abonament este deja înregistrat." };
  return { enabled: true, reason: "" };
}
