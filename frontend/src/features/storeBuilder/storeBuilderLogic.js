// src/features/storeBuilder/storeBuilderLogic.js
//
// Logica pură a Store Builder (fără React, fără rețea). Catalogul de șabloane e partajat cu backendul.

import { FONTS, LIMITS, TEMPLATES, createDefaultConfig, readableTextOn } from "../../../../backend/src/lib/storeBuilder/catalog.js";
import { navigationWithoutHiddenCategories, visibleCategoryIds } from "../../../../backend/src/lib/storeBuilder/navigation.js";
import { getQuoteCardPriceLabel, isQuoteOnlyProduct } from "../../pages/Vendor/Produse/hooks/priceDisplayMode.js";

export const STORE_BUILDER_API = "/api/vendors/me/store-builder";

// „Am deja un domeniu”: solicitarea se trimite din panou (secțiunea „Magazin independent și domeniu”)
export const DOMAIN_OPTIONS = [
  {
    key: "new",
    title: "Nu am încă un domeniu sau magazin online",
    text: "Construiești magazinul aici, din produsele tale Artfest.",
    available: true,
  },
  {
    key: "existing",
    title: "Am deja un domeniu sau magazin online",
    text: "Indică domeniul tău în panou, la „Magazin independent și domeniu”. Echipa Artfest îl verifică și îl conectează; înregistrările de email rămân neatinse.",
    available: true,
  },
];

export function siteStatusLabel(site) {
  if (!site) return "Neconfigurat";
  if (site.status !== "PUBLISHED") return "Ciornă";
  return site.hasUnpublishedChanges ? "Publicat, cu modificări nepublicate" : "Publicat";
}

export function publishNotice(access) {
  if (access?.canPublish && access?.publishTestMode) {
    return "Mod test local: publicarea este activă doar în mediul de dezvoltare (bază DEV), pentru testare. În producție se aplică regulile abonamentului.";
  }
  if (access?.canPublish) return null;
  if (access?.publishBlockedReason === "plan_required") {
    return "Poți configura și previzualiza gratuit. Publicarea pe domeniu propriu va necesita un abonament Pro sau Business.";
  }
  return "Publicarea pe domeniu propriu nu este încă disponibilă. Ce configurezi acum rămâne salvat ca ciornă.";
}

export function moveSection(config, id, direction) {
  const from = config.sections.findIndex((s) => s.id === id);
  const to = from + direction;
  if (from < 0 || to < 0 || to >= config.sections.length) return config;
  const sections = [...config.sections];
  [sections[from], sections[to]] = [sections[to], sections[from]];
  return { ...config, sections };
}

export function updateSection(config, id, patch) {
  return {
    ...config,
    sections: config.sections.map((s) =>
      s.id === id ? { ...s, ...patch, settings: { ...s.settings, ...patch.settings } } : s
    ),
  };
}

export const updateBranding = (config, patch) => ({ ...config, branding: { ...config.branding, ...patch } });

/** Câmpurile de text editabile acum, pe tip de secțiune. Limitele sunt cele din configSchema.js. */
const TITLE = { key: "title", label: "Titlu", max: 120 };
export const SECTION_FIELDS = {
  hero: [
    TITLE,
    { key: "subtitle", label: "Subtitlu", max: 240, multiline: true },
    { key: "buttonLabel", label: "Textul butonului", max: 40 },
  ],
  about: [TITLE, { key: "body", label: "Text", max: 4000, multiline: true }],
  text: [TITLE, { key: "body", label: "Text", max: 4000, multiline: true }],
  contact: [TITLE, { key: "body", label: "Text", max: 1000, multiline: true }],
  featured_products: [TITLE],
  categories: [TITLE],
  collections: [TITLE],
};

export function productPriceLabel(product) {
  if (isQuoteOnlyProduct(product)) return getQuoteCardPriceLabel(product) || "La cerere";
  const price = Number(product?.price);
  if (product?.price == null || !Number.isFinite(price)) return "";
  return new Intl.NumberFormat("ro-RO", { style: "currency", currency: product.currency || "RON" }).format(price);
}

/** Prețul inițial tăiat, doar când serverul a aplicat o reducere (regula canalului e în backend). */
export function productOldPriceLabel(product) {
  if (!product?.hasDiscount || isQuoteOnlyProduct(product)) return "";
  const original = Number(product.originalPrice);
  const price = Number(product.price);
  if (!Number.isFinite(original) || !Number.isFinite(price) || original <= price) return "";
  return new Intl.NumberFormat("ro-RO", { style: "currency", currency: product.currency || "RON" }).format(original);
}

/** Disponibilitatea afișată pe pagina produsului. */
export function availabilityLabel(product) {
  if (isQuoteOnlyProduct(product)) return "Preț și termen stabilite la cerere";
  if (isSoldOut(product)) return "Epuizat";
  const availability = String(product?.availability || "").toUpperCase();
  const days = Number(product?.leadTimeDays);
  const lead = Number.isInteger(days) && days > 0 ? ` (aproximativ ${days} ${days === 1 ? "zi" : "zile"})` : "";
  if (availability === "MADE_TO_ORDER") return `Realizat la comandă${lead}`;
  if (availability === "PREORDER") return `Precomandă${lead}`;
  if (availability === "READY") return "În stoc";
  return "";
}

/** Aceeași regulă ca pe cardurile din marketplace (ProfilMagazin/components/ProductCard.jsx). */
export function isSoldOut(product) {
  const availability = String(product?.availability || "").toUpperCase();
  return availability === "SOLD_OUT" || (availability === "READY" && product.readyQty === 0);
}

const pick = (items, ids, key) =>
  ids.length ? ids.map((id) => items.find((item) => item[key] === id)).filter(Boolean) : items;

/**
 * Configurația + datele live ale magazinului -> ce se desenează. Folosit de previzualizare și, în etapa
 * domeniilor, de magazinul public. Produsele / colecțiile dispărute sunt omise, nu dau erori.
 */
/**
 * Categoriile secțiunii „Categorii”: EXCLUSIV categoriile individuale vizibile ale magazinului (arborele primit
 * de la server, deja filtrat după drept și vizibilitate), în ordinea furnizorului. Niciodată taxonomia
 * generală Artfest; fără categorii individuale, secțiunea nu apare (produsele rămân în „Toate produsele”).
 */
export function storeCategoryTiles(storeCategories = []) {
  return (storeCategories || []).map((c) => ({
    id: c.id,
    label: c.name,
    description: c.description || "",
    imageUrl: c.imageUrl || null,
    count: Number.isInteger(c.productCount) ? c.productCount : null,
    target: { type: "storeCategory", ref: c.id },
  }));
}

export function buildStorefront({ config, store, products = [], content = {}, storeCategories = [], platformCredit = true }) {
  const template = TEMPLATES[config.templateKey] || TEMPLATES.elegant;
  const { branding } = config;
  const font = (key) => (FONTS[key] || FONTS.modern).stack;

  const sections = config.sections
    .filter((s) => s.visible)
    .map((section) => {
      const s = section.settings;
      switch (section.type) {
        case "hero":
          return {
            ...section,
            title: s.title || branding.storeName || store.name,
            subtitle: s.subtitle || store.shortDescription || "",
            buttonLabel: s.buttonLabel,
            imageUrl: s.imageUrl || store.coverUrl || null,
          };
        case "featured_products":
          return {
            ...section,
            title: s.title,
            items: (s.mode === "selected" ? pick(products, s.productIds, "id") : products).slice(0, s.limit),
          };
        case "categories":
          return { ...section, title: s.title, items: storeCategoryTiles(storeCategories).slice(0, 12) };
        case "collections":
          return { ...section, title: s.title, items: pick(content.collections || [], s.collectionIds, "id").slice(0, 12) };
        case "about":
          return { ...section, title: s.title, body: s.body || store.about || "", imageUrl: s.imageUrl };
        case "contact":
          return { ...section, title: s.title, body: s.body, email: config.contact.email, phone: config.contact.phone };
        default:
          return { ...section, title: s.title, body: s.body };
      }
    });

  return {
    layout: template.layout,
    name: branding.storeName || store.name,
    logoUrl: branding.logoUrl || store.logoUrl || null,
    navigation: config.navigation,
    footerText: config.footer.text,
    contact: { email: config.contact?.email || "", phone: config.contact?.phone || "" },
    // „Tehnologie oferită de Artfest”: text discret, fără link spre marketplace; decis de server (white-label)
    platformCredit: platformCredit !== false,
    sections,
    cssVars: {
      "--sf-primary": branding.primaryColor,
      "--sf-on-primary": readableTextOn(branding.primaryColor),
      "--sf-secondary": branding.secondaryColor,
      "--sf-on-secondary": readableTextOn(branding.secondaryColor),
      "--sf-heading": font(branding.headingFont),
      "--sf-body": font(branding.bodyFont),
    },
  };
}

/* ---------------- meniu + submeniuri (doar Pro / Business; regula e în backend: access.canCustomizeMenu) ---------------- */

export const MENU_LIMITS = Object.freeze({ items: LIMITS.navigation, children: LIMITS.navigationChildren, label: 40 });

const FIXED_TARGETS = [
  { key: "home", label: "Acasă" },
  { key: "products", label: "Toate produsele" },
  { key: "about", label: "Despre noi" },
  { key: "contact", label: "Contact" },
];

export const navTargetKey = (target) => (target?.ref ? `${target.type}:${target.ref}` : String(target?.type || ""));

export function navTargetFromKey(key) {
  const [type, ...rest] = String(key || "").split(":");
  const ref = rest.join(":");
  return ref ? { type, ref } : { type };
}

/** Destinațiile posibile, grupate: pagini fixe, categoriile individuale (2 niveluri), colecții, pagini proprii. */
export function navTargetOptions({ config, storeCategories = [], collections = [] } = {}) {
  const options = FIXED_TARGETS.map((t) => ({ ...t, group: "Pagini" }));
  for (const root of storeCategories) {
    options.push({ key: `storeCategory:${root.id}`, label: root.name, group: "Categoriile magazinului" });
    for (const child of root.children || []) {
      options.push({ key: `storeCategory:${child.id}`, label: `${root.name} › ${child.name}`, group: "Categoriile magazinului" });
    }
  }
  for (const c of collections) options.push({ key: `collection:${c.id}`, label: c.title, group: "Colecții" });
  for (const p of config?.pages || []) options.push({ key: `page:${p.id}`, label: p.title || p.slug, group: "Pagini proprii" });
  return options;
}

const replaceAt = (list, index, value) => list.map((item, i) => (i === index ? value : item));
const swap = (list, from, to) => {
  if (from < 0 || to < 0 || to >= list.length) return list;
  const next = [...list];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
};

export const withNavigation = (config, navigation) => ({ ...config, navigation });

export function addNavItem(navigation, item = { label: "Produse", target: { type: "products" } }) {
  return navigation.length >= MENU_LIMITS.items ? navigation : [...navigation, item];
}

export function addNavChild(navigation, index, child = { label: "Produse", target: { type: "products" } }) {
  const item = navigation[index];
  if (!item || (item.children?.length || 0) >= MENU_LIMITS.children) return navigation;
  return replaceAt(navigation, index, { ...item, children: [...(item.children || []), child] });
}

/** childIndex null = elementul principal (cu submeniul lui). */
export function updateNavItem(navigation, index, patch, childIndex = null) {
  const item = navigation[index];
  if (!item) return navigation;
  if (childIndex == null) return replaceAt(navigation, index, { ...item, ...patch });
  const children = replaceAt(item.children || [], childIndex, { ...item.children[childIndex], ...patch });
  return replaceAt(navigation, index, { ...item, children });
}

export function removeNavItem(navigation, index, childIndex = null) {
  if (childIndex == null) return navigation.filter((_, i) => i !== index);
  const item = navigation[index];
  const children = (item.children || []).filter((_, i) => i !== childIndex);
  const { children: _old, ...rest } = item;
  return replaceAt(navigation, index, children.length ? { ...rest, children } : rest);
}

export function moveNavItem(navigation, index, direction, childIndex = null) {
  if (childIndex == null) return swap(navigation, index, index + direction);
  const item = navigation[index];
  return replaceAt(navigation, index, { ...item, children: swap(item.children || [], childIndex, childIndex + direction) });
}

/** O categorie principală ca element de meniu, cu subcategoriile ei ca submeniu (în limita permisă). */
export function navItemFromStoreCategory(category) {
  const item = { label: String(category.name || "").slice(0, MENU_LIMITS.label), target: { type: "storeCategory", ref: category.id } };
  const children = (category.children || [])
    .slice(0, MENU_LIMITS.children)
    .map((c) => ({ label: String(c.name || "").slice(0, MENU_LIMITS.label), target: { type: "storeCategory", ref: c.id } }));
  return children.length ? { ...item, children } : item;
}

/** Meniul modificat față de cel salvat (aceeași comparație ca în backend: fără ordinea cheilor). */
export function navigationChanged(a = [], b = []) {
  const canon = (nav) =>
    JSON.stringify(
      nav.map((i) => [i.label, navTargetKey(i.target), (i.children || []).map((c) => [c.label, navTargetKey(c.target)])])
    );
  return canon(a) !== canon(b);
}

/**
 * Meniul afișat în previzualizare = cel care ar fi public (aceeași regulă ca publicNavigation din
 * backend): fără drept (Basic), meniul standard al șablonului; configurația salvată rămâne neatinsă.
 */
export function previewConfig(config, canCustomizeMenu, storeCategories = null) {
  if (!config) return config;
  if (!canCustomizeMenu) return { ...config, navigation: createDefaultConfig(config.templateKey).navigation };
  // categoriile încă neîncărcate (null): meniul rămâne cum e; altfel fără elementele spre categorii ascunse / șterse
  if (!storeCategories) return config;
  return { ...config, navigation: navigationWithoutHiddenCategories(config.navigation, visibleCategoryIds(storeCategories)) };
}

/* ---------- white-label (Business) ---------- */

/** Mențiunea „Tehnologie oferită de Artfest”: ascunsă doar cu dreptul white-label ȘI alegerea din configurație. */
// regula serverului (publishRight.showPlatformCredit): „Creat cu Artfest” doar fără plan plătit
export function showsPlatformCredit(canHide) {
  return canHide !== true;
}

/** Configurația cu alegerea white-label (false = câmpul se elimină, configurația rămâne ca înainte). */
export function withPlatformCreditHidden(config, hide) {
  const footer = { ...(config.footer || { text: "" }) };
  if (hide) footer.hidePlatformCredit = true;
  else delete footer.hidePlatformCredit;
  return { ...config, footer };
}
