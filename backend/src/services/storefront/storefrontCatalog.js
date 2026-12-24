// backend/src/services/storefront/storefrontCatalog.js
//
// Catalogul unui magazin independent: ACELAȘI cod pentru previzualizarea privată (ciorna, doar proprietarul)
// și pentru magazinul public de pe domeniu (versiunea publicată). Diferă doar configurația primită și cine
// are voie să ceară (rutele decid asta); produsele, categoriile, colecțiile și prețurile vin de aici.
//
// Reguli:
//  - DOAR produsele acestui magazin (serviceId), active, neascunse și aprobate la moderare - aceleași condiții
//    ca previzualizarea existentă; marketplaceStatus NU contează (magazinul propriu nu e marketplace-ul);
//  - categoriile magazinului: doar cele vizibile (o categorie ascunsă / ștearsă = 404, nu produse);
//  - colecțiile vânzătorului pot conține și produsele altor magazine: aici apar doar cele ale magazinului;
//  - prețul: regula canalului OWN_STORE (./storefrontPricing.js);
//  - nu scrie nimic.

import { prisma as defaultPrisma } from "../../db.js";
import { buildCategoryTree, storeCategoriesSupported, withProductCounts } from "../storeCategories/storeCategoryService.js";
import { PRICING_PRODUCT_FIELDS, applyOwnStorePricing, ownStorePromotions, ownStoreUnitPricing } from "./storefrontPricing.js";
import { variantPriceRange } from "../../lib/variantPricing.js";
import { stockVariantSelection } from "../../lib/stockVariants.js";
import { getStockLimit, productIsPublicAvailable } from "../cartAvailability.js";
import { variantCartAllowance } from "../inventory/inventoryService.js";

export const STOREFRONT_PAGE_SIZE = 24;
const MAX_PAGE = 200;

export const storefrontProductWhere = (serviceId) => ({
  serviceId: String(serviceId),
  isActive: true,
  isHidden: false,
  moderationStatus: "APPROVED",
});

const LIST_SELECT = {
  ...PRICING_PRODUCT_FIELDS,
  title: true,
  images: true,
  availability: true,
  readyQty: true,
  optionsSchema: true,
};

const DETAIL_SELECT = {
  ...LIST_SELECT,
  description: true,
  leadTimeDays: true,
  materialMain: true,
  technique: true,
  dimensions: true,
  color: true,
  careInstructions: true,
  // cumpărarea: personalizarea și stocul (aceleași câmpuri ca pagina de produs din marketplace)
  customSchema: true,
  repeatedGroups: true,
  stockScope: true,
  variantPoolQty: true,
  isActive: true,
  isHidden: true,
  moderationStatus: true,
};

const MAX_LINE_QTY = 99;

/**
 * Ce poate face clientul cu produsul pe domeniul propriu, calculat pe server (frontendul doar afișează):
 *   canAddToCart / reason, maxQty (stoc pe produs), priceRange (cu reducerea canalului OWN_STORE),
 *   variantStock (doar stoc pe variante: combinația de stoc -> disponibilă + câte bucăți).
 * Aceleași reguli ca coșul (storefrontCart.js) și ca /cart/add din marketplace.
 */
export async function productPurchaseInfo(product, { db = defaultPrisma, now = new Date(), promotion } = {}) {
  const quoteOnly = String(product.orderMode || "").toUpperCase() === "QUOTE_ONLY";
  const available = !quoteOnly && productIsPublicAvailable(product);
  const reason = quoteOnly ? "quote_only" : available ? null : "sold_out";

  let promo = promotion;
  if (promo === undefined) promo = (await ownStorePromotions([product], { db, now })).get(product.id) || null;
  const range = variantPriceRange(product);
  const min = ownStoreUnitPricing(product, range.minCents, promo);
  const max = ownStoreUnitPricing(product, range.maxCents, promo);

  let variantStock = null;
  if (available && product.stockScope === "VARIANT") {
    const variants = await db.productVariant.findMany({
      where: { productId: product.id, isActive: true },
      select: { id: true, combinationKey: true, selections: true, stockMode: true, stockQty: true, availability: true, isActive: true },
    });
    // aceeași regulă ca în coș, pe variantele deja încărcate (fără o interogare pe combinație)
    const preloaded = { productVariant: { findMany: async () => variants } };
    variantStock = [];
    for (const v of variants) {
      const selection = stockVariantSelection(product, v.selections);
      if (!selection) continue;
      const allowance = await variantCartAllowance(preloaded, product, selection.selections, []);
      variantStock.push({
        combinationKey: selection.combinationKey,
        available: allowance.ok && (allowance.limit === null || allowance.limit > 0),
        maxQty: allowance.ok ? Math.min(MAX_LINE_QTY, allowance.limit ?? MAX_LINE_QTY) : 0,
      });
    }
  }

  const stock = product.stockScope === "VARIANT" ? null : getStockLimit(product);
  return {
    canAddToCart: available,
    reason,
    maxQty: available ? Math.min(MAX_LINE_QTY, stock ?? MAX_LINE_QTY) : 0,
    priceRange: { minCents: min.unitPriceCents, maxCents: max.unitPriceCents },
    variantStock,
  };
}

const SORTS = {
  noi: [{ createdAt: "desc" }, { id: "asc" }],
  "pret-crescator": [{ priceCents: "asc" }, { id: "asc" }],
  "pret-descrescator": [{ priceCents: "desc" }, { id: "asc" }],
};

const activeWindow = (now) => ({
  AND: [
    { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
    { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
  ],
});

// câmpurile interne (taguri, serviceId, categoria generală Artfest, moderare, stoc intern) nu ajung la client:
// magazinul independent folosește doar categoriile individuale ale furnizorului
function productView(p) {
  const { serviceId, styleTags, occasionTags, category, isActive, isHidden, moderationStatus, variantPoolQty, ...rest } = p;
  return {
    ...rest,
    price: p.priceCents == null ? null : p.priceCents / 100,
    originalPrice: p.originalPriceCents == null ? null : p.originalPriceCents / 100,
  };
}

/**
 * Categoriile vizibile ale magazinului (2 niveluri), în ordinea stabilită de furnizor, cu numărul de produse
 * PUBLICE (o categorie principală numără o singură dată produsele ei și ale subcategoriilor).
 * Fără drept de personalizare: niciuna. Magazinul independent NU folosește taxonomia generală Artfest.
 */
export async function storefrontCategoryTree(serviceId, { db = defaultPrisma, canCustomize = true } = {}) {
  if (!canCustomize || !storeCategoriesSupported()) return [];
  const rows = await db.storeCategory.findMany({ where: { serviceId: String(serviceId) } });
  const tree = await withProductCounts(buildCategoryTree(rows, { visibleOnly: true }), {
    db,
    productWhere: storefrontProductWhere(serviceId),
  });
  return tree.map(({ sortOrder, isVisible, parentId, ...root }) => ({
    ...root,
    children: root.children.map(({ sortOrder: _s, isVisible: _v, parentId: _p, ...child }) => child),
  }));
}

/** O categorie (principală sau subcategorie) după slug, doar dintre cele vizibile. */
export function findCategoryBySlug(tree, slug) {
  const wanted = String(slug || "");
  if (!wanted) return null;
  for (const root of tree) {
    if (root.slug === wanted) return { category: root, root, ids: [root.id, ...root.children.map((c) => c.id)] };
    const child = root.children.find((c) => c.slug === wanted);
    if (child) return { category: child, root, ids: [child.id] };
  }
  return null;
}

async function findActiveCollection(db, service, collectionId, now) {
  if (!collectionId) return null;
  return db.vendorCollection.findFirst({
    where: { id: String(collectionId), vendorId: service.vendorId, isActive: true, ...activeWindow(now) },
    select: { id: true, title: true, description: true, coverImage: true, allOwnProducts: true },
  });
}

const clampPage = (value) => Math.min(MAX_PAGE, Math.max(1, Number.parseInt(value, 10) || 1));

/**
 * Lista de produse. Filtre (unul singur e folosit, în ordinea): categorie (slug, categoriile individuale ale
 * magazinului), colectie (id). Un filtru necunoscut / ascuns / străin => `notFound`, nu produsele altui magazin.
 * Taxonomia generală Artfest nu e un filtru al magazinului independent.
 */
export async function listStorefrontProducts({
  service,
  query = {},
  categories,
  db = defaultPrisma,
  now = new Date(),
  pricing = applyOwnStorePricing,
}) {
  const where = storefrontProductWhere(service.id);
  let filter = { type: "all" };

  if (query.categorie) {
    const found = findCategoryBySlug(categories || [], query.categorie);
    if (!found) return { notFound: true };
    where.storeCategories = { some: { categoryId: { in: found.ids } } };
    filter = { type: "category", category: found.category, root: found.root };
  } else if (query.colectie) {
    const collection = await findActiveCollection(db, service, query.colectie, now);
    if (!collection) return { notFound: true };
    if (!collection.allOwnProducts) where.vendorCollectionItems = { some: { collectionId: collection.id } };
    filter = { type: "collection", collection: { id: collection.id, title: collection.title, description: collection.description || "", coverImage: collection.coverImage || null } };
  }

  const page = clampPage(query.pagina);
  const orderBy = SORTS[query.sort] || SORTS.noi;
  const [total, rows] = await Promise.all([
    db.product.count({ where }),
    db.product.findMany({ where, orderBy, skip: (page - 1) * STOREFRONT_PAGE_SIZE, take: STOREFRONT_PAGE_SIZE, select: LIST_SELECT }),
  ]);
  const items = (await pricing(rows, { db, now })).map(productView);
  return { filter, page, pageSize: STOREFRONT_PAGE_SIZE, total, pages: Math.max(1, Math.ceil(total / STOREFRONT_PAGE_SIZE)), items };
}

/** Un produs al magazinului (sau null: inexistent, al altui magazin, ascuns, neaprobat). */
export async function getStorefrontProduct({ service, productId, categories = [], db = defaultPrisma, now = new Date(), pricing = applyOwnStorePricing }) {
  if (!productId) return null;
  const row = await db.product.findFirst({
    where: { ...storefrontProductWhere(service.id), id: String(productId) },
    select: { ...DETAIL_SELECT, storeCategories: { select: { categoryId: true } } },
  });
  if (!row) return null;
  const { storeCategories: links, ...product } = row;
  const [priced] = await pricing([product], { db, now });
  const purchase = await productPurchaseInfo(product, { db, now });
  const linked = new Set((links || []).map((l) => l.categoryId));
  // doar categoriile vizibile ale magazinului (pentru „înapoi la categorie”)
  const productCategories = categories.flatMap((root) => [
    ...(linked.has(root.id) ? [{ id: root.id, name: root.name, slug: root.slug }] : []),
    ...root.children.filter((c) => linked.has(c.id)).map((c) => ({ id: c.id, name: `${root.name} › ${c.name}`, slug: c.slug })),
  ]);
  return { ...productView(priced), storeCategories: productCategories, purchase };
}

/*
 * Conținutul secțiunilor (colecțiile cu produse ale magazinului) - aceeași funcție ca previzualizarea din
 * editor (independentStoreService.loadStoreContent), reexportată aici pentru rutele Storefront.
 */
export { loadStoreContent } from "../storeBuilder/independentStoreService.js";
