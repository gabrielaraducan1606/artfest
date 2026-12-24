// src/features/storefront/storefrontPaths.js
//
// Adresele STABILE ale magazinului independent (aceleași în previzualizarea completă și pe domeniu):
//   /                      pagina principală
//   /produse               toate produsele (?sort=, ?pagina=)
//   /categorie/<slug>      categorie sau subcategorie a magazinului (slug fixat la creare)
//   /colectie/<id>         colecție
//   /produs/<id>           produs
//   /despre, /contact      secțiunile de prezentare / contact
// Previzualizarea le servește sub /vendor/store-builder/site/<serviceId>; domeniul, de la rădăcină.
// Modul pur (fără React), testat cu node --test.

export const STOREFRONT_PREVIEW_ROOT = "/vendor/store-builder/site";

export const previewBasePath = (serviceId) => `${STOREFRONT_PREVIEW_ROOT}/${encodeURIComponent(String(serviceId || ""))}`;

const enc = encodeURIComponent;

export function storefrontPaths(base = "") {
  const root = String(base || "").replace(/\/+$/, "");
  const at = (path) => `${root}${path}`;
  return {
    base: root,
    home: root || "/",
    products: (query = {}) => {
      const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v != null && v !== "" && v !== 1 && v !== "1"));
      const s = qs.toString();
      return at(`/produse${s ? `?${s}` : ""}`);
    },
    category: (slug, query = {}) => {
      const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v != null && v !== "" && v !== 1 && v !== "1")).toString();
      return at(`/categorie/${enc(slug)}${qs ? `?${qs}` : ""}`);
    },
    collection: (id) => at(`/colectie/${enc(id)}`),
    product: (id) => at(`/produs/${enc(id)}`),
    cart: at("/cos"),
    checkout: at("/finalizare-comanda"),
    order: (id) => at(`/comanda/${enc(id)}`),
    about: at("/despre"),
    contact: at("/contact"),
    // contul clientului (doar pe domeniu, magazine Business)
    account: at("/cont"),
    accountOrders: at("/cont/comenzi"),
    accountOrder: (id) => at(`/cont/comenzi/${enc(id)}`),
    accountAddresses: at("/cont/adrese"),
    accountProfile: at("/cont/profil"),
  };
}

/** Index id -> categorie (principală sau subcategorie), pentru meniul care păstrează id-uri. */
export function categoriesById(tree = []) {
  const map = new Map();
  for (const root of tree || []) {
    map.set(root.id, root);
    for (const child of root.children || []) map.set(child.id, { ...child, parent: root });
  }
  return map;
}

/**
 * Destinația unui element de meniu / buton. null = fără adresă (ex. pagini proprii, încă neconfigurabile;
 * categorie ascunsă / ștearsă - backendul le scoate oricum din meniul servit).
 */
export function linkForTarget(target, { paths, categories = new Map() }) {
  switch (target?.type) {
    case "home":
      return paths.home;
    case "products":
      return paths.products();
    case "about":
      return paths.about;
    case "contact":
      return paths.contact;
    case "product":
      return target.ref ? paths.product(target.ref) : null;
    case "collection":
      return target.ref ? paths.collection(target.ref) : null;
    // „category” = taxonomia generală Artfest: nu există pe magazinul independent (fără link)
    case "storeCategory": {
      const category = categories.get(String(target.ref || ""));
      return category ? paths.category(category.slug) : null;
    }
    default:
      return null;
  }
}

/** Parametrii de listă permiși în adresă (restul se ignoră). */
export function listingQuery(searchParams) {
  const get = (key) => searchParams?.get?.(key) || "";
  const out = {};
  for (const key of ["sort", "pagina"]) if (get(key)) out[key] = get(key);
  return out;
}

export const SORT_OPTIONS = [
  { value: "noi", label: "Cele mai noi" },
  { value: "pret-crescator", label: "Preț crescător" },
  { value: "pret-descrescator", label: "Preț descrescător" },
];

/**
 * Domeniul magazinului pe care rulează aplicația publică. Etapa actuală: DOAR în dezvoltare locală, prin
 * subdomenii *.localhost (ex. atelier-a-test.ro.localhost -> atelier-a-test.ro), cu domeniile simulate din
 * Admin. Într-un build de producție (dev=false) întoarce mereu null: artfest.ro rămâne marketplace-ul, iar
 * găzduirea publică a magazinelor (proiect separat) e etapa următoare. Backendul refuză oricum domeniile
 * simulate în producție.
 */
// Adresele Artfest (marketplace + previzualizările Vercel): pe ele nu pornește niciodată un magazin independent.
export const PLATFORM_HOSTS = Object.freeze(["artfest.ro", "www.artfest.ro"]);
const isPlatformHost = (hostname, extra = []) =>
  [...PLATFORM_HOSTS, ...extra].includes(hostname) || hostname.endsWith(".vercel.app") || hostname === "localhost" || /^[\d.]+$/.test(hostname) || hostname.includes(":");

/**
 * Domeniul magazinului independent servit de această pagină, sau null (= aplicația Artfest).
 *  - dezvoltare: doar <domeniu>.localhost (domeniile simulate din Admin);
 *  - producție: DOAR cu hosting=true (VITE_STOREFRONT_HOSTING_ENABLED=1) și pe un host care nu e al Artfest.
 *    Serverul decide oricum ce magazin (dacă vreunul) e public pe acel host.
 */
export function storefrontHostFromLocation(location, { dev = false, hosting = false, platformHosts = [], previewStoreHost = null } = {}) {
  const hostname = String(location?.hostname || "").toLowerCase().replace(/\.$/, "");
  // DOAR previzualizarea Vercel de test (VITE_VERCEL_ENV=preview): adresa *.vercel.app joacă rolul domeniului de test
  if (previewStoreHost && hostname.endsWith(".vercel.app")) return String(previewStoreHost).toLowerCase();
  if (dev) {
    const suffix = ".localhost";
    if (!hostname.endsWith(suffix)) return null;
    const host = hostname.slice(0, -suffix.length);
    return host.includes(".") ? host : null;
  }
  if (!hosting || !hostname || !hostname.includes(".") || isPlatformHost(hostname, platformHosts)) return null;
  return hostname; // www.<domeniu> se trimite ca atare: serverul îl acceptă doar dacă www e activat
}
