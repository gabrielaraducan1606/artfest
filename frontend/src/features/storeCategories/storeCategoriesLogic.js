// src/features/storeCategories/storeCategoriesLogic.js
//
// Logica pură (fără React, fără rețea) pentru categoriile individuale ale magazinului.
// Regula de drept e în backend (services/storeCategories/storeCategoryService.js: doar Pro / Business);
// frontendul o afișează din răspunsul API (`canManage`), nu o deduce singur.

export const VENDOR_STORE_CATEGORIES_API = "/api/vendors/me/store-categories";
export const ADMIN_STORE_CATEGORIES_API = "/api/admin/store-categories";
export const VENDOR_STORE_CATEGORIES_URL = "/vendor/categorii-magazin";
// = VENDOR_SUBSCRIPTION_URL din config/vendorNavigation.js (fără import: fișierul rămâne testabil în Node)
export const STORE_CATEGORIES_UPGRADE_URL = "/setari?tab=subscription";

// oglinda limitelor tehnice din backend (răspunsul API `limits` are prioritate)
export const DEFAULT_STORE_CATEGORY_LIMITS = Object.freeze({ perStore: 200, perProduct: 10, nameMax: 60, descriptionMax: 500 });

/** Doar câmpurile schimbate (PATCH); imaginea null = ștearsă. */
export function categoryEditPayload(category = {}, form = {}) {
  const body = {};
  const name = String(form.name ?? "").trim();
  if (name && name !== category.name) body.name = name;
  const description = String(form.description ?? "").trim();
  if (description !== String(category.description || "").trim()) body.description = description || null;
  const imageUrl = form.imageUrl || null;
  if (imageUrl !== (category.imageUrl || null)) body.imageUrl = imageUrl;
  return body;
}

export const UPGRADE_NOTE = "Categoriile individuale și meniul personalizat sunt disponibile în abonamentele Pro și Business.";
export const KEPT_NOTE =
  "Configurația ta rămâne salvată, dar nu se afișează în magazin și nu poate fi modificată pe Basic. Redevine disponibilă automat la reactivarea abonamentului.";

export function storeCategoriesUrl({ serviceId, admin = false }) {
  return `${admin ? ADMIN_STORE_CATEGORIES_API : VENDOR_STORE_CATEGORIES_API}/stores/${encodeURIComponent(serviceId)}`;
}

export function productStoreCategoriesUrl({ productId, admin = false }) {
  return admin
    ? `/api/admin/products/${encodeURIComponent(productId)}/store-categories`
    : `${VENDOR_STORE_CATEGORIES_API}/products/${encodeURIComponent(productId)}`;
}

/** Magazin din „alte domenii”: formularele ascund „Categorii Artfest” (datele existente rămân). */
export const isIndependentStore = (marketplaceStatus) => marketplaceStatus === "INDEPENDENT_ONLY";

/**
 * Categoria Artfest propusă de analiza AI (fotografii / text).
 * Magazin INDEPENDENT_ONLY: AI-ul NU completează categoria Artfest (câmpul e ascuns): se păstrează exact
 * valoarea existentă (inclusiv goală la produsele noi). Altfel: regula apelantului (doar dacă e goală /
 * înlocuiește).
 */
export function artfestCategoryFromAi({ current = "", suggested = "", independent = false, onlyIfEmpty = true } = {}) {
  if (independent) return current || "";
  const next = String(suggested || "").trim();
  if (!next) return current || "";
  return onlyIfEmpty && current ? current : next;
}

/** Bifează / debifează; peste limită nu adaugă (`limited: true`). */
export function toggleCategory(selected, id, limit = DEFAULT_STORE_CATEGORY_LIMITS.perProduct) {
  const list = Array.isArray(selected) ? selected : [];
  if (list.includes(id)) return { next: list.filter((x) => x !== id), limited: false };
  if (list.length >= limit) return { next: list, limited: true };
  return { next: [...list, id], limited: false };
}

export function sameSelection(a = [], b = []) {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((x) => set.has(x));
}

/** Arborele (2 niveluri) ca listă: { id, name, depth, parentId, isVisible }. */
export function flattenTree(tree = []) {
  return tree.flatMap((root) => [
    { ...root, depth: 0 },
    ...(root.children || []).map((c) => ({ ...c, depth: 1, parentId: root.id })),
  ]);
}

export function countCategories(tree = []) {
  return tree.reduce((n, root) => n + 1 + (root.children?.length || 0), 0);
}

/** Ordinea nouă a fraților după mutarea unui element (±1); null dacă nu se poate muta. */
export function reorderedIds(siblings, id, direction) {
  const ids = siblings.map((s) => s.id);
  const from = ids.indexOf(id);
  const to = from + direction;
  if (from < 0 || to < 0 || to >= ids.length) return null;
  [ids[from], ids[to]] = [ids[to], ids[from]];
  return ids;
}

/** Numele selectate (pentru rezumate / revizuire). */
export function selectedNames(tree, selected = []) {
  const byId = new Map(flattenTree(tree).map((c) => [c.id, c.name]));
  return selected.map((id) => byId.get(id)).filter(Boolean);
}

export function storeCategoryErrorMessage(error, fallback = "Nu am putut salva categoriile. Încearcă din nou.") {
  if (error?.status === 503) return "Categoriile individuale nu sunt încă disponibile.";
  return error?.data?.message || fallback;
}

/* ---------------- filtrul public (pagina magazinului din marketplace) ---------------- */

export const STORE_CATEGORY_PARAM = "categorie";

/** Categoria activă (principală sau subcategorie) și părintele ei, din slug. Necunoscută => fără filtru. */
export function findActiveCategory(tree = [], slug = "") {
  if (!slug) return { active: null, root: null };
  for (const root of tree) {
    if (root.slug === slug) return { active: root, root };
    const child = (root.children || []).find((c) => c.slug === slug);
    if (child) return { active: child, root };
  }
  return { active: null, root: null };
}

/** Textul de lângă butonul „Categorii”: ce se afișează acum. */
export function categoryMenuLabel(active, root) {
  if (!active) return "Toate produsele";
  if (root && active.id !== root.id) return `${root.name} › ${active.name}`;
  return active.name;
}

/** Grupurile deschise în meniu: cele deja deschise + grupul categoriei active (nu închide nimic singur). */
export function expandedRootIds(current = [], root = null) {
  if (!root?.children?.length || current.includes(root.id)) return current;
  return [...current, root.id];
}

/* ---------------- selecția din formularele care salvează prin părinte ---------------- */

export function formStoreCategoriesPending(form) {
  return Boolean(form?.storeCategoryIdsChanged) && Array.isArray(form?.storeCategoryIds);
}

/** Câmpurile selecției nu se trimit niciodată în corpul produsului. */
export function withoutStoreCategoryFields(payload) {
  if (!payload || typeof payload !== "object") return payload;
  const { storeCategoryIds: _ids, storeCategoryIdsChanged: _changed, artfestCategoryOptional: _optional, ...rest } = payload;
  return rest;
}
