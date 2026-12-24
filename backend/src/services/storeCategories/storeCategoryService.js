// backend/src/services/storeCategories/storeCategoryService.js
//
// Categorii individuale per magazin (StoreCategory, 2 niveluri) - decizia userului 2026-12-15:
//  - aparțin fiecărui magazin (VendorService), nu furnizorului și nu unei ramuri comerciale; sunt separate de
//    categoriile generale Artfest (Product.category / categorii suplimentare), care NU sunt atinse aici;
//  - beneficiu al abonamentelor plătite (Pro / Business): Basic nu le poate crea / administra;
//  - la revenirea la Basic totul rămâne salvat, dar nu mai poate fi administrat și nu se mai afișează public
//    (magazinul revine la aspectul standard); la reactivare redevine disponibil. Produsele și stocurile nu
//    sunt atinse niciodată;
//  - eligibilitatea marketplace NU decide accesul (un magazin independent Pro le folosește pe domeniul propriu).
//
// Înainte de migrația 20261216120000_store_categories + `prisma generate`, funcționalitatea e indisponibilă
// (storeCategoriesSupported() = false) și rutele răspund 503, fără erori Prisma.

import { Prisma } from "@prisma/client";
import { prisma as defaultPrisma } from "../../db.js";
import { getEffectivePlan, planRights } from "../effectivePlan.js";
import { isOwnUploadedProductImageUrl } from "../../lib/productImageUrls.js";

export const STORE_CATEGORY_LIMITS = Object.freeze({
  perStore: 200, // categorii + subcategorii într-un magazin
  perProduct: 10, // categorii individuale pe un produs
  nameMax: 60,
  descriptionMax: 500,
});

let supportedOverride = null;
export function setStoreCategoriesSupportedForTests(value) {
  supportedOverride = value == null ? null : Boolean(value);
}
export function storeCategoriesSupported() {
  if (supportedOverride != null) return supportedOverride;
  try {
    return Boolean(Prisma.dmmf?.datamodel?.models?.some((m) => m.name === "StoreCategory"));
  } catch {
    return false;
  }
}

export class StoreCategoryError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

/**
 * Regula comună (backend + frontend prin API) pentru beneficiile de personalizare a magazinului:
 * categorii individuale și meniul personalizat din Store Builder. Doar abonament plătit activ / în grație.
 */
export function storeCustomizationRights(rights) {
  const paid = Boolean(rights?.isPaidPlan);
  return {
    canManageStoreCategories: paid,
    canCustomizeStoreMenu: paid,
    // salvarea designului magazinului independent (ciorna Store Builder): Pro / Business, activ sau în grație.
    // Basic poate alege șablonul, personaliza și previzualiza, dar fără salvare pe server.
    canSaveStoreDesign: paid,
    planCode: rights?.planCode || null,
    inGrace: Boolean(rights?.inGrace),
  };
}

export async function loadStoreCustomizationRights(vendorId, { db = defaultPrisma, now = new Date(), resolveRights } = {}) {
  const rights = resolveRights ? await resolveRights(vendorId) : planRights(await getEffectivePlan(vendorId, { db, now }));
  return storeCustomizationRights(rights);
}

function assertSupported() {
  if (!storeCategoriesSupported()) {
    throw new StoreCategoryError(503, "store_categories_unavailable", "Categoriile individuale nu sunt încă disponibile.");
  }
}

function planRequired() {
  return new StoreCategoryError(
    403,
    "plan_required",
    "Categoriile individuale sunt disponibile în abonamentele Pro și Business. Configurația salvată rămâne păstrată.",
    { upgradeUrl: "/setari?tab=subscription" }
  );
}

/* ---------------- text ---------------- */

export function cleanCategoryName(value) {
  const name = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f<>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!name) throw new StoreCategoryError(400, "name_required", "Completează denumirea categoriei.", { field: "name" });
  if (name.length > STORE_CATEGORY_LIMITS.nameMax) {
    throw new StoreCategoryError(400, "name_too_long", `Denumirea poate avea cel mult ${STORE_CATEGORY_LIMITS.nameMax} de caractere.`, { field: "name" });
  }
  return name;
}

export function cleanCategoryDescription(value) {
  if (value == null) return null;
  const text = String(value)
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f<>]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (text.length > STORE_CATEGORY_LIMITS.descriptionMax) {
    throw new StoreCategoryError(400, "description_too_long", `Descrierea poate avea cel mult ${STORE_CATEGORY_LIMITS.descriptionMax} de caractere.`, { field: "description" });
  }
  return text || null;
}

/**
 * Imaginea reprezentativă: aceeași infrastructură R2 ca fotografiile de produs (POST /api/upload/products
 * sau uploadul direct, folderul products/<userId>/). Se acceptă: null (ștergere), valoarea deja salvată
 * (neschimbată) sau un fișier încărcat chiar de utilizatorul care salvează. Orice alt URL e refuzat.
 */
export function cleanCategoryImageUrl(value, { current = null, uploaderId = null, publicUrl } = {}) {
  if (value == null || value === "") return null;
  const url = String(value).trim();
  if (current && url === current) return current;
  const opts = publicUrl ? { publicUrl } : undefined;
  if (uploaderId && isOwnUploadedProductImageUrl(url, uploaderId, opts)) return url;
  throw new StoreCategoryError(400, "invalid_image", "Încarcă imaginea din formular (nu se acceptă adrese externe).", { field: "imageUrl" });
}

export function slugifyCategoryName(name) {
  const base = String(name)
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return base || "categorie";
}

async function uniqueSlug(db, serviceId, name, excludeId = null) {
  const base = slugifyCategoryName(name);
  const rows = await db.storeCategory.findMany({ where: { serviceId, slug: { startsWith: base } }, select: { id: true, slug: true } });
  const taken = new Set(rows.filter((r) => r.id !== excludeId).map((r) => r.slug));
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
  throw new StoreCategoryError(409, "slug_unavailable", "Alege o altă denumire.");
}

/* ---------------- magazinul ---------------- */

/** Magazinul (VendorService) aparține furnizorului; altfel 404 (fără a dezvălui magazinele altora). */
export async function loadOwnStore(db, vendorId, serviceId) {
  const service = await db.vendorService.findFirst({
    where: { id: String(serviceId || ""), vendorId: String(vendorId || "") },
    select: { id: true, vendorId: true, marketplaceStatus: true },
  });
  if (!service) throw new StoreCategoryError(404, "store_not_found", "Magazinul nu a fost găsit.");
  return service;
}

/** Corectura Admin: fără drept de plan (rolul ADMIN e verificat de rută), pe magazinul indicat. */
export const ADMIN_STORE_CATEGORY_RIGHTS = Object.freeze({ canManageStoreCategories: true, canCustomizeStoreMenu: true, admin: true });

export async function storeVendorIdForAdmin(db, serviceId) {
  const service = await db.vendorService.findFirst({ where: { id: String(serviceId || "") }, select: { vendorId: true } });
  if (!service) throw new StoreCategoryError(404, "store_not_found", "Magazinul nu a fost găsit.");
  return service.vendorId;
}

/* ---------------- arbore ---------------- */

export function buildCategoryTree(rows, { visibleOnly = false } = {}) {
  const sorted = [...rows].sort((a, b) => a.sortOrder - b.sortOrder || String(a.name).localeCompare(String(b.name), "ro"));
  const view = (r) => ({
    id: r.id,
    parentId: r.parentId || null,
    name: r.name,
    slug: r.slug,
    description: r.description || null,
    imageUrl: r.imageUrl || null,
    sortOrder: r.sortOrder,
    isVisible: r.isVisible,
    ...(r._count ? { productCount: r._count.products } : {}),
  });
  const roots = sorted.filter((r) => !r.parentId && (!visibleOnly || r.isVisible));
  return roots.map((root) => ({
    ...view(root),
    children: sorted.filter((c) => c.parentId === root.id && (!visibleOnly || c.isVisible)).map(view),
  }));
}

/**
 * Arborele vizibil (buildCategoryTree, visibleOnly) + numărul de produse care corespund `productWhere`
 * (ex. produsele publice ale magazinului). O categorie principală numără o singură dată produsele ei și ale
 * subcategoriilor. Folosit de magazinul independent (previzualizare, editor, domeniu): aceeași regulă.
 */
export async function withProductCounts(tree, { db = defaultPrisma, productWhere }) {
  const ids = tree.flatMap((root) => [root.id, ...root.children.map((c) => c.id)]);
  const links = ids.length && db.productStoreCategory?.findMany
    ? await db.productStoreCategory.findMany({
        where: { categoryId: { in: ids }, product: { is: productWhere } },
        select: { productId: true, categoryId: true },
      })
    : [];
  const count = (categoryIds) => new Set(links.filter((l) => categoryIds.includes(l.categoryId)).map((l) => l.productId)).size;
  return tree.map((root) => ({
    ...root,
    productCount: count([root.id, ...root.children.map((c) => c.id)]),
    children: root.children.map((child) => ({ ...child, productCount: count([child.id]) })),
  }));
}

export async function listStoreCategories({ db = defaultPrisma, vendorId, serviceId, rights }) {
  assertSupported();
  const store = await loadOwnStore(db, vendorId, serviceId);
  const access = rights || (await loadStoreCustomizationRights(vendorId, { db }));
  const rows = await db.storeCategory.findMany({
    where: { serviceId },
    include: { _count: { select: { products: true } } },
  });
  return {
    canManage: access.canManageStoreCategories,
    // doar citire: formularul de produs ascunde „Categorii Artfest” pentru INDEPENDENT_ONLY
    marketplaceStatus: store.marketplaceStatus || null,
    limits: STORE_CATEGORY_LIMITS,
    items: buildCategoryTree(rows),
  };
}

async function requireManage(db, vendorId, serviceId, rights) {
  assertSupported();
  await loadOwnStore(db, vendorId, serviceId);
  const access = rights || (await loadStoreCustomizationRights(vendorId, { db }));
  if (!access.canManageStoreCategories) throw planRequired();
}

async function validParent(db, serviceId, parentId, selfId = null) {
  if (!parentId) return null;
  const parent = await db.storeCategory.findFirst({ where: { id: String(parentId), serviceId }, select: { id: true, parentId: true } });
  if (!parent) throw new StoreCategoryError(400, "invalid_parent", "Categoria părinte nu există în acest magazin.", { field: "parentId" });
  if (parent.parentId) throw new StoreCategoryError(400, "max_depth", "Subcategoriile nu pot avea la rândul lor subcategorii.", { field: "parentId" });
  if (selfId && parent.id === selfId) throw new StoreCategoryError(400, "invalid_parent", "O categorie nu poate fi propria părinte.", { field: "parentId" });
  return parent.id;
}

export async function createStoreCategory({ db = defaultPrisma, vendorId, serviceId, body = {}, rights, uploaderId = null, publicUrl }) {
  await requireManage(db, vendorId, serviceId, rights);
  const name = cleanCategoryName(body.name);
  const description = cleanCategoryDescription(body.description);
  const imageUrl = cleanCategoryImageUrl(body.imageUrl, { uploaderId, publicUrl });
  const parentId = await validParent(db, serviceId, body.parentId);
  const count = await db.storeCategory.count({ where: { serviceId } });
  if (count >= STORE_CATEGORY_LIMITS.perStore) {
    throw new StoreCategoryError(409, "limit_reached", `Un magazin poate avea cel mult ${STORE_CATEGORY_LIMITS.perStore} de categorii și subcategorii.`);
  }
  const last = await db.storeCategory.findFirst({ where: { serviceId, parentId }, orderBy: { sortOrder: "desc" }, select: { sortOrder: true } });
  const slug = await uniqueSlug(db, serviceId, name);
  return db.storeCategory.create({
    data: { serviceId, parentId, name, slug, description, imageUrl, sortOrder: (last?.sortOrder ?? -1) + 1, isVisible: body.isVisible !== false },
  });
}

async function loadOwnCategory(db, serviceId, categoryId) {
  const row = await db.storeCategory.findFirst({ where: { id: String(categoryId || ""), serviceId } });
  if (!row) throw new StoreCategoryError(404, "category_not_found", "Categoria nu a fost găsită.");
  return row;
}

export async function updateStoreCategory({ db = defaultPrisma, vendorId, serviceId, categoryId, body = {}, rights, uploaderId = null, publicUrl }) {
  await requireManage(db, vendorId, serviceId, rights);
  const row = await loadOwnCategory(db, serviceId, categoryId);
  const data = {};
  // Redenumirea NU schimbă adresa (slug-ul): linkurile ?categorie= deja distribuite rămân valabile, iar
  // meniul trimite oricum la id. Slug-ul se stabilește o singură dată, la creare.
  if (body.name !== undefined) {
    const name = cleanCategoryName(body.name);
    if (name !== row.name) data.name = name;
  }
  if (body.description !== undefined) {
    const description = cleanCategoryDescription(body.description);
    if (description !== (row.description || null)) data.description = description;
  }
  if (body.imageUrl !== undefined) {
    const imageUrl = cleanCategoryImageUrl(body.imageUrl, { current: row.imageUrl || null, uploaderId, publicUrl });
    if (imageUrl !== (row.imageUrl || null)) data.imageUrl = imageUrl;
  }
  if (body.isVisible !== undefined) data.isVisible = body.isVisible === true;
  if (body.parentId !== undefined) {
    const parentId = await validParent(db, serviceId, body.parentId, row.id);
    if (parentId && (await db.storeCategory.count({ where: { parentId: row.id } }))) {
      throw new StoreCategoryError(409, "has_children", "O categorie cu subcategorii nu poate deveni subcategorie.", { field: "parentId" });
    }
    if (parentId !== (row.parentId || null)) {
      data.parentId = parentId;
      const last = await db.storeCategory.findFirst({ where: { serviceId, parentId }, orderBy: { sortOrder: "desc" }, select: { sortOrder: true } });
      data.sortOrder = (last?.sortOrder ?? -1) + 1;
    }
  }
  if (!Object.keys(data).length) return row;
  return db.storeCategory.update({ where: { id: row.id }, data });
}

/** Ștergerea scoate doar legăturile cu produsele (produsele rămân neatinse). Cu subcategorii => 409. */
export async function deleteStoreCategory({ db = defaultPrisma, vendorId, serviceId, categoryId, rights }) {
  await requireManage(db, vendorId, serviceId, rights);
  const row = await loadOwnCategory(db, serviceId, categoryId);
  if (await db.storeCategory.count({ where: { parentId: row.id } })) {
    throw new StoreCategoryError(409, "has_children", "Mută sau șterge întâi subcategoriile acestei categorii.");
  }
  await db.$transaction([
    db.productStoreCategory.deleteMany({ where: { categoryId: row.id } }),
    db.storeCategory.delete({ where: { id: row.id } }),
  ]);
  return { ok: true };
}

/** Ordinea în cadrul aceluiași nivel (categorii principale sau subcategoriile unui părinte). */
export async function reorderStoreCategories({ db = defaultPrisma, vendorId, serviceId, body = {}, rights }) {
  await requireManage(db, vendorId, serviceId, rights);
  const parentId = body.parentId ? String(body.parentId) : null;
  const ids = Array.isArray(body.orderedIds) ? body.orderedIds.map(String) : [];
  const siblings = await db.storeCategory.findMany({ where: { serviceId, parentId }, select: { id: true } });
  const same = siblings.length === ids.length && new Set(ids).size === ids.length && siblings.every((s) => ids.includes(s.id));
  if (!same) throw new StoreCategoryError(400, "invalid_order", "Ordinea trebuie să conțină exact categoriile de pe acest nivel.");
  await db.$transaction(ids.map((id, i) => db.storeCategory.update({ where: { id }, data: { sortOrder: i } })));
  return { ok: true };
}

/* ---------------- produse ---------------- */

/**
 * Înlocuiește categoriile individuale ale unui produs. Doar categorii ale ACELUIAȘI magazin.
 * actor: { vendorId } (furnizorul, cu drept de plan) sau { admin: true } (corectură Admin, fără drept de plan).
 * Nu modifică produsul (categoria Artfest, stocul, moderarea rămân neatinse).
 */
export async function setProductStoreCategories({ db = defaultPrisma, productId, categoryIds, actor = {}, rights }) {
  assertSupported();
  const product = await db.product.findUnique({
    where: { id: String(productId || "") },
    select: { id: true, serviceId: true, service: { select: { vendorId: true } } },
  });
  if (!product || (!actor.admin && product.service?.vendorId !== actor.vendorId)) {
    throw new StoreCategoryError(404, "product_not_found", "Produsul nu a fost găsit.");
  }
  if (!actor.admin) {
    const access = rights || (await loadStoreCustomizationRights(actor.vendorId, { db }));
    if (!access.canManageStoreCategories) throw planRequired();
  }
  if (!Array.isArray(categoryIds)) throw new StoreCategoryError(400, "invalid_categories", "Lista de categorii lipsește.", { field: "storeCategoryIds" });
  const ids = [...new Set(categoryIds.map(String).filter(Boolean))];
  if (ids.length > STORE_CATEGORY_LIMITS.perProduct) {
    throw new StoreCategoryError(400, "too_many_categories", `Un produs poate avea cel mult ${STORE_CATEGORY_LIMITS.perProduct} categorii individuale.`, { field: "storeCategoryIds" });
  }
  const found = ids.length ? await db.storeCategory.findMany({ where: { id: { in: ids }, serviceId: product.serviceId }, select: { id: true } }) : [];
  if (found.length !== ids.length) {
    throw new StoreCategoryError(400, "invalid_categories", "Unele categorii nu aparțin magazinului acestui produs.", { field: "storeCategoryIds" });
  }
  const existing = await db.productStoreCategory.findMany({ where: { productId: product.id }, select: { categoryId: true } });
  const current = new Set(existing.map((r) => r.categoryId));
  const toAdd = ids.filter((id) => !current.has(id));
  const toRemove = [...current].filter((id) => !ids.includes(id));
  if (toAdd.length || toRemove.length) {
    await db.$transaction([
      ...(toRemove.length ? [db.productStoreCategory.deleteMany({ where: { productId: product.id, categoryId: { in: toRemove } } })] : []),
      ...(toAdd.length ? [db.productStoreCategory.createMany({ data: toAdd.map((categoryId) => ({ productId: product.id, categoryId })), skipDuplicates: true })] : []),
    ]);
  }
  return { productId: product.id, storeCategoryIds: ids, changed: Boolean(toAdd.length || toRemove.length) };
}

export async function getProductStoreCategories({ db = defaultPrisma, productId, actor = {} }) {
  assertSupported();
  const product = await db.product.findUnique({
    where: { id: String(productId || "") },
    select: { id: true, serviceId: true, service: { select: { vendorId: true } } },
  });
  if (!product || (!actor.admin && product.service?.vendorId !== actor.vendorId)) {
    throw new StoreCategoryError(404, "product_not_found", "Produsul nu a fost găsit.");
  }
  const [links, rows] = await Promise.all([
    db.productStoreCategory.findMany({ where: { productId: product.id }, select: { categoryId: true } }),
    db.storeCategory.findMany({ where: { serviceId: product.serviceId } }),
  ]);
  return { productId: product.id, serviceId: product.serviceId, storeCategoryIds: links.map((l) => l.categoryId), categories: buildCategoryTree(rows) };
}

/* ---------------- public ---------------- */

/**
 * Categoriile vizibile public ale unui magazin, doar cu abonament plătit (altfel aspectul standard = []).
 * Subcategoria e publică doar dacă și părintele e vizibil.
 */
export async function listPublicStoreCategories({ db = defaultPrisma, serviceId, vendorId, rights }) {
  if (!storeCategoriesSupported()) return [];
  const access = rights || (await loadStoreCustomizationRights(vendorId, { db }));
  if (!access.canManageStoreCategories) return [];
  const rows = await db.storeCategory.findMany({ where: { serviceId } });
  return buildCategoryTree(rows, { visibleOnly: true });
}

/**
 * Clauza `where` pentru produsele unei categorii publice (categoria + subcategoriile ei vizibile).
 * null = filtrul nu se aplică (funcționalitate indisponibilă / plan Basic / categorie necunoscută sau ascunsă).
 */
export async function publicStoreCategoryProductWhere({ db = defaultPrisma, serviceId, vendorId, slug, rights }) {
  const wanted = String(slug || "").trim().toLowerCase();
  if (!wanted || !storeCategoriesSupported()) return null;
  const access = rights || (await loadStoreCustomizationRights(vendorId, { db }));
  if (!access.canManageStoreCategories) return null; // Basic: aspectul standard, filtrul se ignoră
  const tree = await listPublicStoreCategories({ db, serviceId, vendorId, rights: access });
  for (const root of tree) {
    const hit = root.slug === wanted ? root : root.children.find((c) => c.slug === wanted);
    if (!hit) continue;
    const ids = hit === root ? [root.id, ...root.children.map((c) => c.id)] : [hit.id];
    return { storeCategories: { some: { categoryId: { in: ids } } } };
  }
  return { id: { in: [] } }; // categorie necunoscută / ascunsă: niciun produs (nu lista completă)
}
