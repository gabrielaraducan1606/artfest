// backend/src/config/artfestFairCatalog.js
//
// Catalogul public al târgului (artfest.ro/cadou) + rezervări online. Doar constante: valorile
// comerciale (prețuri ambalaje, termene, texte) se configurează din Admin, în baza de date.

export const CATALOG_PUBLIC_PATH = "/cadou";

// cache-ul catalogului public (aprobat: maximum 60 s)
export const CATALOG_CACHE_TTL_MS = 60_000;

// plafoane per solicitare (anti-abuz; validate pe server)
export const RESERVATION_LIMITS = Object.freeze({
  maxProductLines: 30,
  maxQtyPerProduct: 20,
  maxPackagingLines: 10,
  maxQtyPerPackaging: 50,
  nameMin: 3,
  nameMax: 120,
  notesMax: 1000,
  slotMax: 40,
  // trimis mai repede de atât de la deschiderea formularului = automat
  minFillMs: 2500,
  // aceeași solicitare (telefon + coș + dată) în acest interval => aceeași rezervare
  duplicateWindowMs: 30 * 60 * 1000,
  // solicitări încă în așteptare / trimise într-o zi, per număr de telefon
  maxOpenPerPhone: 3,
  maxPerPhonePerDay: 6,
  // plafon global de siguranță (toți clienții) pe oră
  maxPerHourGlobal: 150,
});

// reminder „expiră curând” pentru rezervările confirmate
export const RESERVATION_DUE_SOON_MS = 6 * 60 * 60 * 1000;

// termenul de ridicare de la confirmare (aprobat: 24 h; valoarea efectivă = setarea din Admin)
export const RESERVATION_PICKUP_HOURS = Object.freeze({ min: 1, max: 336, default: 24 });

// o solicitare neconfirmată (PENDING) ține stocul cel mult 12 h de la trimitere (aprobat). După aceea
// rămâne în listă fără să blocheze stocul; confirmarea reverifică disponibilitatea.
export const PENDING_HOLD_MS = 12 * 60 * 60 * 1000;

// procentul unei campanii: 1% - 90%
export const PROMO_BPS = Object.freeze({ min: 100, max: 9000 });

// Campaniile catalogului sunt BLOCATE până la aprobarea explicită din Admin (setări: promosApprovedAt).
// Variabila FAIR_CATALOG_PROMOS_ACTIVATION NU mai aprobă nimic; valoarea "off" e doar oprire de urgență
// (opțională, nu trebuie setată în Render). Fără aprobare: nicio campanie nu se aplică și nu se activează.
export function promoKillSwitchOn(env = process.env) {
  return String(env?.FAIR_CATALOG_PROMOS_ACTIVATION || "").trim().toLowerCase() === "off";
}
export function promoActivationApproved({ settings = null, env = process.env } = {}) {
  if (promoKillSwitchOn(env)) return false;
  return Boolean(settings?.promosApprovedAt);
}

export const PUBLIC_PAYMENT_METHODS = Object.freeze(["CASH_ON_PICKUP", "CARD_ON_PICKUP"]);

export const RESERVATION_OPEN_STATUSES = Object.freeze(["PENDING", "CONFIRMED", "READY_FOR_PICKUP"]);
// rezervările confirmate care țin stocul până la termenul de ridicare (produse puse deoparte);
// PENDING ține stocul doar PENDING_HOLD_MS (vezi lib/fairReservationHolds.js)
export const RESERVATION_HOLD_STATUSES = Object.freeze(["CONFIRMED", "READY_FOR_PICKUP"]);
export const RESERVATION_CLOSED_STATUSES = Object.freeze(["COMPLETED", "CANCELED", "REJECTED", "EXPIRED"]);

// Categoriile inițiale (create o singură dată, la prima deschidere a secțiunii din Admin).
// „Toate cadourile” nu e o categorie: e lipsa filtrului.
export const DEFAULT_CATALOG_CATEGORIES = Object.freeze([
  { kind: "CATEGORY", slug: "cadouri-copii", name: "Cadouri pentru copii" },
  { kind: "CATEGORY", slug: "jucarii", name: "Jucării" },
  { kind: "CATEGORY", slug: "creatii-crosetate", name: "Creații croșetate" },
  { kind: "CATEGORY", slug: "lumanari-parfumate", name: "Lumânări parfumate" },
  { kind: "CATEGORY", slug: "lumanari-decorative", name: "Lumânări decorative" },
  { kind: "CATEGORY", slug: "ceramica", name: "Ceramică" },
  { kind: "CATEGORY", slug: "cani", name: "Căni" },
  { kind: "CATEGORY", slug: "bijuterii-accesorii", name: "Bijuterii și accesorii" },
  { kind: "CATEGORY", slug: "decoratiuni-craciun", name: "Decorațiuni de Crăciun" },
  { kind: "CATEGORY", slug: "aranjamente-florale", name: "Aranjamente florale" },
  { kind: "CATEGORY", slug: "sapunuri-ingrijire", name: "Săpunuri și produse de îngrijire" },
  { kind: "CATEGORY", slug: "cadouri-personalizate", name: "Cadouri personalizate" },
  { kind: "CATEGORY", slug: "seturi-cadou", name: "Seturi cadou" },
  { kind: "CATEGORY", slug: "cadouri-premium", name: "Cadouri premium" },
  { kind: "CATEGORY", slug: "alte-cadouri", name: "Alte cadouri" },
  // „Pentru cine cauți un cadou?” (ordinea de afișare)
  { kind: "RECIPIENT", slug: "pentru-copii", name: "Pentru copii" },
  { kind: "RECIPIENT", slug: "pentru-mama", name: "Pentru mama" },
  { kind: "RECIPIENT", slug: "pentru-tata", name: "Pentru tata" },
  { kind: "RECIPIENT", slug: "pentru-doamne", name: "Pentru doamne" },
  { kind: "RECIPIENT", slug: "pentru-barbati", name: "Pentru bărbați" },
  { kind: "RECIPIENT", slug: "pentru-educatoare", name: "Pentru educatoare și învățătoare" },
  { kind: "RECIPIENT", slug: "pentru-nasi", name: "Pentru nași" },
  { kind: "RECIPIENT", slug: "pentru-bunici", name: "Pentru bunici" },
  { kind: "RECIPIENT", slug: "pentru-colegi", name: "Pentru colegi" },
  { kind: "RECIPIENT", slug: "pentru-persoana-iubita", name: "Pentru persoana iubită" },
  { kind: "RECIPIENT", slug: "secret-santa", name: "Secret Santa" },
]);

/**
 * Destinatarii impliciți care lipsesc dintr-o instalare existentă (adăugați ulterior în listă).
 * Categoriile nu se șterg (doar se dezactivează), deci un slug lipsă = niciodată creat: se adaugă
 * o singură dată, fără a modifica / reactiva categoriile existente. sortOrder = imediat după cel mai
 * apropiat destinatar implicit existent care îl precede în listă (ordinea aproximează lista; Admin o
 * poate ajusta).
 */
export function missingDefaultRecipients(existing = []) {
  const bySlug = new Map(existing.map((c) => [c.slug, c]));
  const defaults = DEFAULT_CATALOG_CATEGORIES.filter((c) => c.kind === "RECIPIENT");
  const out = [];
  let base = 0;
  let step = 0;
  for (const d of defaults) {
    const found = bySlug.get(d.slug);
    if (found) {
      base = found.sortOrder || 0;
      step = 0;
      continue;
    }
    step += 1;
    out.push({ kind: d.kind, slug: d.slug, name: d.name, sortOrder: base + step });
  }
  return out;
}

// Configurația inițială dorită pentru ambalaje (create INACTIVE și NELEGATE de inventar: apar public
// doar după ce Admin le leagă de un produs Artfest - stoc propriu, prin care se încasează la POS).
export const DEFAULT_CATALOG_PACKAGING = Object.freeze([
  { kind: "BAG", name: "Pungă mică de cadou", description: "Pentru bijuterii, săpunuri și cadouri mici.", displayPriceCents: 500 },
  { kind: "BAG", name: "Pungă medie de cadou", description: "Pentru lumânări, căni și cadouri de mărime medie.", displayPriceCents: 700 },
  { kind: "BAG", name: "Pungă mare de cadou", description: "Pentru seturi cadou și produse mai mari.", displayPriceCents: 1000 },
  { kind: "WRAP", name: "Ambalare în hârtie de cadou, cu fundă", description: "Împachetăm cadoul în hârtie festivă, cu fundă inclusă. Preț per cadou.", displayPriceCents: 1000 },
]);

// Sugestii DETERMINISTE din categoria marketplace a produsului legat (Product.category).
// Doar sugestii: se aplică numai după acceptarea explicită din Admin. Fără AI, fără cuvinte-cheie.
const SUGGESTION_RULES = [
  { match: (c) => c === "home_lumanari-parfumate", slugs: ["lumanari-parfumate"] },
  { match: (c) => c === "decor_lumanari-decor", slugs: ["lumanari-decorative"] },
  { match: (c) => c === "home_ceramica-lut", slugs: ["ceramica"] },
  { match: (c) => c.startsWith("bijuterii_"), slugs: ["bijuterii-accesorii"] },
  {
    match: (c) =>
      c.startsWith("decor_aranjamente-") || c.startsWith("decor_flori-") || c === "decor_arcuri-florale",
    slugs: ["aranjamente-florale"],
  },
  {
    match: (c) =>
      [
        "cadouri_obiecte-cu-nume",
        "cadouri_puzzle-personalizat",
        "cadouri_portrete-ilustrate",
        "cadouri_portrete-pictate",
        "cadouri_harta-stelara",
        "cadouri_harta-razuibila",
        "cadouri_tablou-amintire",
        "textile_personalizare-broderie",
        "textile_personalizare-imprimare",
        "textile_halate-personalizate",
        "textile_prosoape-personalizate",
        "textile_paturi-personalizate",
      ].includes(c),
    slugs: ["cadouri-personalizate"],
  },
  { match: (c) => c === "cadouri_cosuri-cadou" || c === "cadouri_cutii-cadou", slugs: ["seturi-cadou"] },
  {
    match: (c) =>
      ["textile_body-personalizat-bebe", "textile_seturi-bebe", "textile_hainute-tematice", "textile_rochii-ceremonie-copii"].includes(c),
    slugs: ["cadouri-copii", "pentru-copii"],
  },
  { match: (c) => c === "cadouri_pentru-nasi", slugs: ["pentru-nasi"] },
  { match: (c) => c === "cadouri_pentru-parinti", slugs: ["pentru-mama", "pentru-tata"] },
  { match: (c) => c === "cadouri_final-an-scolar", slugs: ["pentru-educatoare"] },
];

export function suggestedCategorySlugs(marketplaceCategory) {
  const c = String(marketplaceCategory || "").trim().toLowerCase();
  if (!c) return [];
  const out = new Set();
  for (const rule of SUGGESTION_RULES) if (rule.match(c)) rule.slugs.forEach((s) => out.add(s));
  return [...out];
}

// Textele inițiale (salvate în setări la prima instalare; editabile din Admin)
export const DEFAULT_CATALOG_TEXTS = Object.freeze({
  heroTitle: "Cadouri cu suflet, de la creatori români",
  heroMessage: "Alege cadourile de acasă. Noi le pregătim, iar tu doar vii să le ridici!",
  locationText: "Piața Daciei, Buzău – Căsuța Artfest nr. 36",
  periodText: "până pe 24 decembrie 2026",
  directionsUrl: "https://www.google.com/maps/search/?api=1&query=Pia%C8%9Ba+Daciei+Buz%C4%83u",
});
