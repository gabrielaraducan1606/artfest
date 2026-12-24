// src/config/vendorNavigation.js

import { STORE_BUILDER_ENABLED, STORE_CUSTOMER_ACCOUNTS_ENABLED, VENDOR_COURIERS_ENABLED } from "./features.js";
import { previewBasePath } from "../features/storefront/storefrontPaths.js";

/*
 * Configurația STATICĂ a meniului de administrare vendor (drawer-ul
 * deschis din burger în Navbar.jsx). Doar rute reale, deja folosite
 * în aplicație (verificate în App.jsx / CatalogProduse.jsx / Settings.jsx
 * înainte de a fi adăugate aici) - niciuna inventată.
 *
 * Nu conține JSX și nu conține profileLinks dinamice (construite din
 * vServices) - acelea rămân în Navbar.jsx, care le combină cu secțiunea
 * "magazin" de mai jos la momentul randării.
 *
 * `icon` e doar un nume (cheie într-un lookup de componente lucide-react
 * din Navbar.jsx) - nu o referință la componentă, ca fișierul să rămână
 * configurație pură.
 */

/*
 * Secțiunea „Curieri conectați” (CourierSettings) din Setări > Livrare și
 * retururi - folosit de meniul vendor, dropdown-ul avatarului și CTA-ul din
 * Comenzi, ca toate să ducă exact în același loc. #couriers = ancora
 * secțiunii (scroll + highlight la montare).
 */
export const VENDOR_COURIERS_SETTINGS_URL = "/setari?tab=shipping#couriers";

/*
 * Același link, cu pagina de întoarcere (ex. comanda din care a plecat
 * vendorul) - folosit de „Trimite coletul fără integrare” din ajutorul
 * eAWB. Validarea returnTo se face la citire (courierSettingsLogic.js).
 */
export function vendorCouriersSettingsUrl({ returnTo } = {}) {
  if (!returnTo) return VENDOR_COURIERS_SETTINGS_URL;
  const [base, hash] = VENDOR_COURIERS_SETTINGS_URL.split("#");
  return `${base}&returnTo=${encodeURIComponent(returnTo)}${hash ? `#${hash}` : ""}`;
}

export const VENDOR_DASHBOARD_LINK = {
  label: "Dashboard",
  to: "/desktop",
  icon: "LayoutGrid",
};

/*
 * Târgul de Crăciun Artfest - o singură pagină pentru toate punctele de
 * acces (burger, cardul din Dashboard, bannerul din Comenzi).
 */
export const VENDOR_FAIR_URL = "/vendor/targ-artfest";

/*
 * Abonamente: „Abonament și plăți” rămâne tabul
 * existent din Setări (aceeași destinație ca linkurile din Dashboard), iar
 * „Design magazin” prezintă serviciile de personalizare (separate de abonamente).
 */
export const VENDOR_SUBSCRIPTION_URL = "/setari?tab=subscription";

/*
 * Fluxul UNIC de cumpărare Pro / Business: toate punctele de acces (Dashboard, Setări, Servicii și
 * abonamente, Magazinul meu, Store Builder) duc aici, cu planul și perioada preselectate. Plata pornește
 * doar din „Abonament și plăți” (POST /api/billing/checkout); nu există alt mecanism de achiziție.
 */
export function subscriptionCheckoutUrl(plan, period = "month") {
  const params = new URLSearchParams({ tab: "subscription" });
  if (plan === "pro" || plan === "business") params.set("plan", plan);
  if (period === "year" || period === "month") params.set("period", period);
  return `/setari?${params}`;
}

// secțiunea „Magazin independent și domeniu” din dashboard
export const VENDOR_INDEPENDENT_STORE_ANCHOR = "/desktop#magazin-independent";
export const VENDOR_STORE_DESIGN_URL = "/vendor/design-magazin";
export const VENDOR_STORE_BUILDER_URL = "/vendor/store-builder";
// parametrul „vedere” al editorului / profilului: „client” = pagina văzută de un client
export const CLIENT_VIEW_PARAM = "vedere";
export const CLIENT_VIEW_VALUE = "client";

/**
 * Setări -> Marketplace și magazine, cu panoul domeniului unui magazin deschis (Conectează / Administrează
 * domeniul). Aceeași pagină pentru toate planurile; Basic vede acolo beneficiile și upgrade-ul.
 */
export function storeDomainSettingsUrl(serviceId) {
  const params = new URLSearchParams({ tab: "channels" });
  if (serviceId) params.set("magazin", String(serviceId));
  return `/setari?${params}#domeniu`;
}

/** Store Builder deschis direct pe un magazin. */
export function storeBuilderUrl(serviceId) {
  if (!serviceId) return VENDOR_STORE_BUILDER_URL;
  return `${VENDOR_STORE_BUILDER_URL}?${new URLSearchParams({ magazin: String(serviceId) })}`;
}

/**
 * „Previzualizează site-ul propriu”: ciorna salvată a magazinului independent, pe tot ecranul, fără domeniu
 * (privată, doar proprietarul). Aceleași adrese ca pe domeniu, sub această rădăcină.
 */
export function storeSitePreviewUrl(serviceId) {
  return serviceId ? previewBasePath(serviceId) : VENDOR_STORE_BUILDER_URL;
}

/** Pagina publică din marketplace, văzută de proprietar ca un client (fără instrumente de administrare). */
export function storeClientViewUrl(pathname) {
  return `${pathname}?${new URLSearchParams({ [CLIENT_VIEW_PARAM]: CLIENT_VIEW_VALUE })}`;
}

/** Magazinul apare în marketplace (INDEPENDENT_ONLY și PENDING_REVIEW nu; statut lipsă = comportamentul vechi). */
export const visibleInMarketplace = (marketplaceStatus) =>
  marketplaceStatus !== "INDEPENDENT_ONLY" && marketplaceStatus !== "PENDING_REVIEW";

/**
 * Adresa magazinului publicat pe domeniu, din răspunsul GET /store-builder/:id/public-site.
 * Un domeniu SIMULAT există doar local: în dezvoltare se deschide ca <domeniu>.localhost (aplicația publică
 * locală); în afara dezvoltării nu se afișează (serverul oricum nu servește simularea în producție).
 */
export function publicSiteUrl(publicSite, { dev = false, port = "" } = {}) {
  const hostname = String(publicSite?.hostname || "").toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(hostname) || !hostname.includes(".")) return null;
  if (publicSite.simulated) return dev ? `http://${hostname}.localhost${port ? `:${port}` : ""}/` : null;
  return `https://${hostname}/`;
}

/**
 * Cele patru intrări din profilul administrat, clar separate:
 *   - marketplaceProfile: „Vezi profilul pe Artfest” - pagina publică din marketplace, ca un client;
 *     doar dacă magazinul apare în marketplace;
 *   - sitePreview: „Previzualizează site-ul propriu” - ciorna, privată, fără domeniu;
 *   - publicSite: „Accesează site-ul public” - doar după conectarea + aprobarea domeniului și publicare;
 *   - storeBuilder: „Personalizează magazinul”.
 */
export function ownerStoreLinks({
  pathname,
  serviceId,
  marketplaceStatus,
  publicSite = null,
  storeBuilderEnabled = STORE_BUILDER_ENABLED,
  dev = false,
  port = "",
}) {
  const builder = Boolean(storeBuilderEnabled && serviceId);
  return {
    inMarketplace: visibleInMarketplace(marketplaceStatus),
    marketplaceProfile: visibleInMarketplace(marketplaceStatus) && pathname ? storeClientViewUrl(pathname) : null,
    sitePreview: builder ? storeSitePreviewUrl(serviceId) : null,
    publicSite: builder ? publicSiteUrl(publicSite, { dev, port }) : null,
    storeBuilder: builder ? storeBuilderUrl(serviceId) : null,
  };
}

// link de nivel 1 în burger (sub Dashboard), vizibil fără a deschide o secțiune
export const VENDOR_FEATURED_LINKS = [
  { label: "Târg Artfest", to: VENDOR_FAIR_URL, icon: "Gift" },
  // pagina afișează singură mesajul potrivit când nu există o ediție publicată
  { label: "Secret Santa", to: "/secret-santa", icon: "Gift" },
];

export const VENDOR_NAV_SECTIONS = [
  {
    key: "magazin",
    label: "Magazine",
    icon: "Store",
    items: [
      /*
       * Audit navigare 2026-09-14: aici era greșit /magazine
       * (directorul PUBLIC de magazine, StoresPage.jsx) - "Magazinele
       * mele" trebuie să ducă la magazinele PROPRII ale vendorului
       * (VendorStoresPage.jsx, acum legată la /vendor/stores).
       */
      { label: "Magazinele mele", to: "/vendor/stores", icon: "Store" },
      ...(STORE_BUILDER_ENABLED
        ? [{ label: "Magazinul tău online", to: VENDOR_STORE_BUILDER_URL, icon: "LayoutGrid" }]
        : []),
      { label: "Categoriile magazinului", to: "/vendor/categorii-magazin", icon: "LayoutGrid" },
      { label: "Design magazin", to: VENDOR_STORE_DESIGN_URL, icon: "Palette" },
      { label: "Abonament și plăți", to: VENDOR_SUBSCRIPTION_URL, icon: "Crown" },
      { label: "Vizitatori", to: "/vendor/visitors", icon: "Users" },
    ],
  },
  {
    /*
     * Audit navigare 2026-09-14 (corectat) - "Achiziții" e secțiunea
     * cerută explicit de vendor, cu același sistem de
     * acordeon/secțiuni ca restul burgerului (NU link-uri separate de
     * nivel 1 - varianta anterioară a fost respinsă). Rutele deja
     * există, nicio pagină/logică nouă: /vendor/stores (magazinele
     * proprii ale vendorului, nu directorul public /magazine),
     * /servicii-digitale (pagina publică existentă, fosta zonă
     * "Servicii digitale" din vechiul dropdown "Achiziții").
     *
     * FIX (audit 2026-09-23) - "Achiziții > Produse" ducea greșit spre
     * /vendor/catalog (catalogul PROPRIU al vendorului, identic cu
     * "Produse > Catalog produse" de mai jos - secțiunea "Achiziții"
     * e despre ce CUMPĂRĂ vendorul, nu ce vinde). Dusă acum spre
     * pagina publică de produse (/produse, Products.jsx) - același
     * pattern ca intrarea "Produse" din guestNavigation.js.
     */
    key: "achizitii",
    label: "Achiziții",
    icon: "ShoppingBag",
    items: [
      { label: "Produse", to: "/produse", icon: "Package" },
      { label: "Magazine", to: "/vendor/stores", icon: "Store" },
      { label: "Servicii digitale", to: "/servicii-digitale", icon: "Sparkles" },
    ],
  },
  {
    key: "produse",
    label: "Produse",
    icon: "Package",
    items: [
      { label: "Catalog produse", to: "/vendor/catalog?tab=products", icon: "Package" },
      { label: "Importuri", to: "/vendor/catalog?tab=imports", icon: "Upload" },
    ],
  },
  {
    key: "vanzari",
    label: "Vânzări",
    icon: "ShoppingBag",
    items: [
      { label: "Comenzi", to: "/vendor/orders", icon: "ShoppingBag" },
      // clienții cu cont ai magazinelor independente (Business); pagina explică restul planurilor
      ...(STORE_CUSTOMER_ACCOUNTS_ENABLED ? [{ label: "Clienții mei", to: "/vendor/clienti", icon: "Users" }] : []),
      {
        label: "Planificator comenzi",
        to: "/vendor/orders/planning",
        icon: "CalendarDays",
      },
      // conturile de curier ale vendorului (nu o pagină separată - secțiunea din Setări)
      ...(VENDOR_COURIERS_ENABLED
        ? [{ label: "Curieri", to: VENDOR_COURIERS_SETTINGS_URL, icon: "Truck" }]
        : []),
      { label: "Mesaje", to: "/mesaje", icon: "MessageSquare" },
    ],
  },
  {
    key: "promovare",
    label: "Promovare",
    icon: "Megaphone",
    items: [
      // VendorCollection (selecție curată, cross-vendor) - tab-ul "campaigns" din Catalog
      { label: "Colecții", to: "/vendor/catalog?tab=campaigns", icon: "Layers" },
      { label: "Coduri", to: "/vendor/catalog?tab=codes", icon: "Tag" },
      { label: "Recomandări", to: "/vendor/catalog?tab=referrals", icon: "Megaphone" },
      { label: "Promoții", to: "/vendor/catalog?tab=promotions", icon: "Percent" },
      // Artfest Creators 1b - catalogul influencerilor aprobați
      { label: "Influenceri", to: "/vendor/influenceri", icon: "Users" },
    ],
  },
  {
    key: "financiar",
    label: "Financiar",
    icon: "Receipt",
    items: [
      {
        label: "Facturi & încasări",
        to: "/vendor/invoices",
        icon: "Receipt",
      },
      {
        label: "Activare plăți online (Stripe)",
        to: "/setari?tab=payouts",
        icon: "CreditCard",
      },
      { label: "Costuri & profit", to: "/vendor/costs-profit", icon: "TrendingUp" },
    ],
  },
  {
    key: "cont",
    label: "Cont",
    icon: "Settings",
    items: [
      { label: "Setări", to: "/setari", icon: "Settings" },
    ],
  },
  {
    key: "ajutor-legal",
    label: "Ajutor & legal",
    icon: "LifeBuoy",
    items: [
      { label: "Asistență", to: "/vendor/support", icon: "LifeBuoy" },
      {
        label: "Acord vânzători / Termeni vânzători",
        to: "/acord-vanzatori",
        icon: "FileText",
      },
      { label: "Politica de retur", to: "/politica-retur", icon: "FileText" },
      { label: "Anexa expediere", to: "/anexa-expediere", icon: "FileText" },
      { label: "Anexa produse", to: "/anexa-produse", icon: "FileText" },
      {
        label: "Politica de confidențialitate",
        to: "/confidentialitate",
        icon: "FileText",
      },
      /*
       * Audit legal 2026-09-14 - "Politica de cookies" lipsea din
       * burger-ul vendorului deși ruta /cookies există deja (App.jsx,
       * manifest-driven). Adăugată direct aici, fără secțiune nouă.
       */
      {
        label: "Politica de cookies",
        to: "/cookies",
        icon: "FileText",
      },
      /*
       * Audit navigare 2026-09-14 (corectat) - adăugat direct în
       * "Ajutor & legal" (cerut explicit), fără o secțiune nouă
       * "Documente legale". Ruta /termenii-si-conditiile există deja
       * (App.jsx).
       */
      {
        label: "Termeni și condiții",
        to: "/termenii-si-conditiile",
        icon: "FileText",
      },
    ],
  },
];
