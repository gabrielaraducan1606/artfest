// backend/src/services/storeBuilder/independentStoreService.js
//
// Store Builder: configurația magazinului independent al unui VendorService.
//
//  - orice acces trece prin ownService(): magazinul trebuie să fie al vânzătorului autentificat;
//  - ciorna și versiunea publicată sunt separate: publicarea COPIAZĂ ciorna într-o versiune imutabilă;
//  - salvarea cere revizia citită (două file deschise nu se suprascriu);
//  - configurarea e pentru orice plan; publicarea urmează regula unică din ./publishRight.js;
//  - nu scrie în VendorService / ServiceProfile / Product: magazinul din marketplace rămâne neatins.

import { prisma as defaultPrisma } from "../../db.js";
import { storeBuilderConfig } from "../../config/storeBuilder.js";
import { ownStorePublishRight, showPlatformCredit, whiteLabelRight } from "./publishRight.js";
import { isOwnUploadedProductImageUrl } from "../../lib/productImageUrls.js";
import { TEMPLATES, createDefaultConfig, isTemplateKey } from "../../lib/storeBuilder/catalog.js";
import { collectReferences, parseStoreConfig } from "../../lib/storeBuilder/configSchema.js";
import { getEffectivePlan, planRights } from "../effectivePlan.js";
import {
  buildCategoryTree,
  loadStoreCustomizationRights,
  storeCategoriesSupported,
  storeCustomizationRights,
  withProductCounts,
} from "../storeCategories/storeCategoryService.js";
import { navigationWithoutHiddenCategories, visibleCategoryIds } from "../../lib/storeBuilder/navigation.js";

// comparația meniului nu depinde de ordinea cheilor din JSON-ul trimis
const canonicalNavigation = (navigation) =>
  JSON.stringify(
    (navigation || []).map((item) => ({
      label: item.label,
      target: { type: item.target?.type, ref: item.target?.ref ?? null },
      children: (item.children || []).map((c) => ({ label: c.label, target: { type: c.target?.type, ref: c.target?.ref ?? null } })),
    }))
  );

export class StoreBuilderError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const notFound = () => new StoreBuilderError(404, "store_not_found", "Magazinul nu a fost găsit.");
const unavailable = () =>
  new StoreBuilderError(503, "store_builder_unavailable", "Configurarea magazinului propriu nu este disponibilă momentan.");
const draftConflict = (currentRevision) =>
  new StoreBuilderError(
    409,
    "draft_conflict",
    "Ciorna a fost modificată între timp, în altă filă sau pe alt dispozitiv. Încarcă ultima versiune înainte să continui.",
    { currentRevision }
  );

/* Migrația neaplicată (P2021 / P2022) sau client Prisma negenerat: 503 clar, nu eroare de server. */
async function withTables(db, run) {
  if (!db.independentStore) throw unavailable();
  try {
    return await run();
  } catch (error) {
    if (error?.code === "P2021" || error?.code === "P2022") throw unavailable();
    throw error;
  }
}

const SERVICE_SELECT = {
  id: true,
  vendorId: true,
  isActive: true,
  status: true,
  vendor: { select: { isActive: true, displayName: true, userId: true } },
  profile: { select: { slug: true, displayName: true, logoUrl: true, coverUrl: true, shortDescription: true, about: true } },
};

const ownServicesWhere = (vendorId) => ({ vendorId, type: { is: { code: "products" } } });

async function ownService(db, vendorId, serviceId) {
  if (!vendorId || !serviceId) throw notFound();
  const service = await db.vendorService.findFirst({
    where: { ...ownServicesWhere(vendorId), id: String(serviceId) },
    select: SERVICE_SELECT,
  });
  if (!service) throw notFound();
  return service;
}

const isServiceLive = (s) => Boolean(s.isActive && s.status === "ACTIVE" && s.vendor?.isActive);

const serviceView = (s) => ({
  serviceId: s.id,
  slug: s.profile?.slug || null,
  name: s.profile?.displayName || s.vendor?.displayName || "Magazin",
  logoUrl: s.profile?.logoUrl || null,
  coverUrl: s.profile?.coverUrl || null,
  shortDescription: s.profile?.shortDescription || "",
  about: s.profile?.about || "",
  isActive: isServiceLive(s),
});

const SITE_INCLUDE = { publishedVersion: { select: { number: true, draftRevision: true, createdAt: true } } };

function siteSummary(site) {
  const published = site.status === "PUBLISHED" ? site.publishedVersion : null;
  return {
    status: site.status,
    templateKey: site.draftConfig?.templateKey || null,
    draftRevision: site.draftRevision,
    draftUpdatedAt: site.draftUpdatedAt,
    publishedVersion: published ? { number: published.number, publishedAt: published.createdAt } : null,
    hasUnpublishedChanges: Boolean(published) && published.draftRevision !== site.draftRevision,
  };
}

const siteView = (site) => ({ ...siteSummary(site), config: site.draftConfig });

/** Ce poate face vânzătorul acum. `reason` explică de ce publicarea e indisponibilă. */
export async function storeBuilderAccess(vendorId, { db = defaultPrisma, env = process.env, now } = {}) {
  const rights = planRights(await getEffectivePlan(vendorId, { db, now }));
  const publish = ownStorePublishRight(rights, env);
  const publishBlockedReason = publish.reason;
  const whiteLabel = whiteLabelRight(rights, env);

  return {
    planCode: rights.planCode,
    inGrace: rights.inGrace,
    canEdit: true,
    canPreview: true,
    canPublish: publishBlockedReason === null,
    canUsePremiumTemplates: rights.canUsePremiumTemplates,
    // meniul și submeniurile personalizate: Pro / Business (pe Basic meniul salvat rămâne, dar nu se modifică)
    canCustomizeMenu: storeCustomizationRights(rights).canCustomizeStoreMenu,
    // salvarea ciornei (designul personalizat): Pro / Business; Basic personalizează și previzualizează local
    canSaveDesign: storeCustomizationRights(rights).canSaveStoreDesign,
    publishBlockedReason,
    // publicare permisă doar ca test local (drept ownStorefront acordat de mediu, nu de plan)
    publishTestMode: publish.source === "local_test",
    // publicarea e lansată în acest mediu (texte: „publici” vs „în curând”); dreptul îl dă tot planul
    publishLaunched: storeBuilderConfig(env).publishEnabled === true,
    // mențiunea discretă „Tehnologie oferită de Artfest” (fără link): ascunsă doar cu dreptul white-label
    // ȘI alegerea din configurație (footer.hidePlatformCredit) - vezi showPlatformCredit
    canHidePlatformCredit: whiteLabel.canHide,
    whiteLabelTestMode: whiteLabel.source === "local_test",
    platformCredit: true,
  };
}

export async function listStores({ vendorId, db = defaultPrisma, env, now }) {
  return withTables(db, async () => {
    const [services, access] = await Promise.all([
      db.vendorService.findMany({
        where: ownServicesWhere(vendorId),
        select: { ...SERVICE_SELECT, independentStore: { include: SITE_INCLUDE } },
        orderBy: { createdAt: "asc" },
      }),
      storeBuilderAccess(vendorId, { db, env, now }),
    ]);
    return {
      access,
      stores: services.map((s) => ({
        ...serviceView(s),
        site: s.independentStore ? siteSummary(s.independentStore) : null,
      })),
    };
  });
}

export async function getStore({ vendorId, serviceId, db = defaultPrisma, env, now }) {
  return withTables(db, async () => {
    const service = await ownService(db, vendorId, serviceId);
    const [site, access, content] = await Promise.all([
      db.independentStore.findUnique({ where: { serviceId: service.id }, include: SITE_INCLUDE }),
      storeBuilderAccess(vendorId, { db, env, now }),
      loadStoreContent(service, { db }),
    ]);
    return { access, store: serviceView(service), site: site ? siteView(site) : null, content };
  });
}

/** Creează ciorna. Repetată (dublu click), întoarce ciorna existentă, nemodificată. */
export async function createStore({ vendorId, serviceId, templateKey, db = defaultPrisma }) {
  if (!isTemplateKey(templateKey)) {
    throw new StoreBuilderError(400, "invalid_template", "Alege unul dintre șabloanele disponibile.");
  }
  return withTables(db, async () => {
    const service = await ownService(db, vendorId, serviceId);
    const where = { serviceId: service.id };
    const existing = await db.independentStore.findUnique({ where, include: SITE_INCLUDE });
    if (existing) return { created: false, site: siteView(existing) };
    try {
      const site = await db.independentStore.create({
        data: { ...where, draftConfig: createDefaultConfig(templateKey) },
        include: SITE_INCLUDE,
      });
      return { created: true, site: siteView(site) };
    } catch (error) {
      if (error?.code !== "P2002") throw error;
      const site = await db.independentStore.findUnique({ where, include: SITE_INCLUDE });
      return { created: false, site: siteView(site) };
    }
  });
}

function parseOrThrow(input) {
  const parsed = parseStoreConfig(input);
  if (!parsed.ok) {
    throw new StoreBuilderError(
      400,
      "invalid_config",
      parsed.issues[0]?.message || "Configurația magazinului nu este validă.",
      { issues: parsed.issues }
    );
  }
  return parsed.config;
}

/*
 * Produsele, colecțiile și imaginile NOI trebuie să fie ale acestui magazin. Cele deja salvate rămân
 * acceptate (un produs șters între timp nu blochează salvarea; la afișare e pur și simplu omis).
 */
async function assertOwnReferences(db, service, config, previous) {
  const refs = collectReferences(config);
  const saved = previous?.ok ? collectReferences(previous.config) : { productIds: [], collectionIds: [], storeCategoryIds: [], images: [] };
  const added = (key) => refs[key].filter((value) => !saved[key].includes(value));
  const reject = (message) => {
    throw new StoreBuilderError(400, "invalid_reference", message);
  };

  const productIds = added("productIds");
  if (productIds.length) {
    const count = await db.product.count({ where: { id: { in: productIds }, serviceId: service.id } });
    if (count !== productIds.length) reject("Unele produse alese nu aparțin acestui magazin.");
  }

  const collectionIds = added("collectionIds");
  if (collectionIds.length) {
    const count = await db.vendorCollection.count({ where: { id: { in: collectionIds }, vendorId: service.vendorId } });
    if (count !== collectionIds.length) reject("Unele colecții alese nu îți aparțin.");
  }

  const storeCategoryIds = added("storeCategoryIds");
  if (storeCategoryIds.length) {
    const count = storeCategoriesSupported()
      ? await db.storeCategory.count({ where: { id: { in: storeCategoryIds }, serviceId: service.id } })
      : 0;
    if (count !== storeCategoryIds.length) reject("Unele categorii din meniu nu aparțin acestui magazin.");
  }

  const storeImages = [service.profile?.logoUrl, service.profile?.coverUrl];
  const images = added("images").filter(
    (url) => !storeImages.includes(url) && !isOwnUploadedProductImageUrl(url, service.vendor?.userId)
  );
  if (images.length) reject("Unele imagini nu au fost încărcate din contul tău Artfest.");
}

const validRevision = (value) => Number.isInteger(value) && value > 0;

export async function saveDraft({ vendorId, serviceId, revision, config: input, db = defaultPrisma, now = new Date(), resolveRights }) {
  if (!validRevision(revision)) throw new StoreBuilderError(400, "invalid_revision", "Reîncarcă pagina și încearcă din nou.");
  const config = parseOrThrow(input);

  return withTables(db, async () => {
    const service = await ownService(db, vendorId, serviceId);
    const site = await db.independentStore.findUnique({ where: { serviceId: service.id } });
    if (!site) throw notFound();
    if (site.draftRevision !== revision) throw draftConflict(site.draftRevision);

    // designul personalizat se salvează doar cu Pro / Business (verificat aici, nu doar în interfață); pe Basic
    // ciorna deja salvată (ex. după revenirea de pe Pro) rămâne exact cum este
    const { canSaveStoreDesign } = await loadStoreCustomizationRights(vendorId, { db, now, resolveRights });
    if (!canSaveStoreDesign) {
      throw new StoreBuilderError(
        403,
        "design_plan_required",
        "Salvarea designului personalizat este disponibilă în abonamentele Pro și Business. Poți continua să personalizezi și să previzualizezi.",
        { upgradeUrl: "/setari?tab=subscription" }
      );
    }

    const previous = parseStoreConfig(site.draftConfig);
    // meniul: doar Pro / Business îl pot modifica; pe Basic rămâne exact cel salvat (inclusiv cel personalizat
    // înainte de revenirea la Basic, care redevine editabil la reactivarea abonamentului)
    const savedNavigation = previous.ok ? previous.config.navigation : null;
    if (canonicalNavigation(config.navigation) !== canonicalNavigation(savedNavigation)) {
      const { canCustomizeStoreMenu } = await loadStoreCustomizationRights(vendorId, { db, now, resolveRights });
      if (!canCustomizeStoreMenu) {
        throw new StoreBuilderError(
          403,
          "menu_plan_required",
          "Meniul personalizat al magazinului este disponibil în abonamentele Pro și Business. Meniul salvat rămâne neschimbat."
        );
      }
    }

    await assertOwnReferences(db, service, config, previous);

    // condiția pe revizie decide: din două salvări simultane trece una singură
    const { count } = await db.independentStore.updateMany({
      where: { id: site.id, draftRevision: revision },
      data: { draftConfig: config, draftRevision: { increment: 1 }, draftUpdatedAt: now },
    });
    const saved = await db.independentStore.findUnique({ where: { id: site.id }, include: SITE_INCLUDE });
    if (!count) throw draftConflict(saved?.draftRevision);
    return { site: siteView({ ...saved, draftConfig: config, draftRevision: revision + 1 }) };
  });
}

const PUBLISH_BLOCKED = {
  plan_required: "Publicarea magazinului propriu necesită un abonament Pro sau Business activ. Ciorna ta rămâne salvată.",
  not_launched: "Publicarea pe domeniu propriu nu este încă disponibilă. Ciorna ta rămâne salvată.",
};

export async function publishDraft({ vendorId, serviceId, revision, userId, db = defaultPrisma, env, now = new Date() }) {
  if (!validRevision(revision)) throw new StoreBuilderError(400, "invalid_revision", "Reîncarcă pagina și încearcă din nou.");

  return withTables(db, async () => {
    const service = await ownService(db, vendorId, serviceId);
    const access = await storeBuilderAccess(vendorId, { db, env, now });
    if (!access.canPublish) {
      throw new StoreBuilderError(403, access.publishBlockedReason, PUBLISH_BLOCKED[access.publishBlockedReason]);
    }
    if (!isServiceLive(service)) {
      throw new StoreBuilderError(409, "store_inactive", "Activează întâi magazinul din Artfest, apoi publică magazinul propriu.");
    }

    const site = await db.$transaction(async (tx) => {
      const { id } = (await tx.independentStore.findUnique({ where: { serviceId: service.id }, select: { id: true } })) || {};
      if (!id) throw notFound();

      // blochează rândul: salvările și publicările simultane așteaptă, iar revizia nu se mai poate schimba
      const { count } = await tx.independentStore.updateMany({
        where: { id, draftRevision: revision },
        data: { updatedAt: now },
      });
      const current = await tx.independentStore.findUnique({ where: { id }, include: SITE_INCLUDE });
      if (!count) throw draftConflict(current?.draftRevision);

      // publicarea repetată a aceleiași ciorne nu creează o versiune nouă
      if (current.status === "PUBLISHED" && current.publishedVersion?.draftRevision === revision) return current;

      const config = parseOrThrow(current.draftConfig);
      if (TEMPLATES[config.templateKey].tier === "premium" && !access.canUsePremiumTemplates) {
        throw new StoreBuilderError(403, "premium_template", "Șablonul ales este disponibil în planul Business.");
      }

      const last = await tx.independentStoreVersion.aggregate({ where: { storeId: id }, _max: { number: true } });
      const version = await tx.independentStoreVersion.create({
        data: {
          storeId: id,
          number: (last._max.number || 0) + 1,
          config,
          draftRevision: revision,
          publishedByUserId: userId || null,
          createdAt: now,
        },
      });
      return tx.independentStore.update({
        where: { id },
        data: { status: "PUBLISHED", publishedVersionId: version.id, publishedAt: now, unpublishedAt: null },
        include: SITE_INCLUDE,
      });
    });
    return { site: siteView(site) };
  });
}

/** Retragerea e permisă oricând, indiferent de plan. Ciorna și versiunile rămân. */
export async function unpublishStore({ vendorId, serviceId, db = defaultPrisma, now = new Date() }) {
  return withTables(db, async () => {
    const service = await ownService(db, vendorId, serviceId);
    await db.independentStore.updateMany({
      where: { serviceId: service.id, status: "PUBLISHED" },
      data: { status: "UNPUBLISHED", unpublishedAt: now },
    });
    const site = await db.independentStore.findUnique({ where: { serviceId: service.id }, include: SITE_INCLUDE });
    if (!site) throw notFound();
    return { site: siteView(site) };
  });
}

/*
 * Colecțiile care pot apărea în magazinul independent: DOAR cu produse publice ale acestui magazin. O colecție
 * a vânzătorului poate conține și produsele altora; ele nu apar aici.
 * Categoriile secțiunii „Categorii” sunt EXCLUSIV categoriile individuale ale magazinului (StoreCategory,
 * storefrontCategoryTree), niciodată taxonomia generală Artfest: fără categorii individuale, secțiunea nu apare.
 */
export async function loadStoreContent(service, { db = defaultPrisma, now = new Date() } = {}) {
  const publicProduct = { serviceId: service.id, isActive: true, isHidden: false, moderationStatus: "APPROVED" };
  const [total, collections] = await Promise.all([
    db.product.count({ where: publicProduct }),
    db.vendorCollection.findMany({
      where: {
        vendorId: service.vendorId,
        isActive: true,
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
        ],
      },
      select: {
        id: true,
        title: true,
        coverImage: true,
        allOwnProducts: true,
        _count: { select: { items: { where: { product: { is: publicProduct } } } } },
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    }),
  ]);

  return {
    collections: collections
      .map((c) => ({
        id: c.id,
        title: c.title,
        coverImage: c.coverImage || null,
        count: c.allOwnProducts ? total : c._count.items,
      }))
      .filter((c) => c.count > 0),
  };
}

/**
 * Ce vede PUBLICUL pe domeniul propriu. Punctul unic de citire pentru etapa domeniilor (încă fără rută):
 * domeniul verificat se va rezolva la un serviceId, iar restul se decide aici.
 *  - live: versiunea publicată (niciodată ciorna);
 *  - suspended: abonament expirat, după grație. Nimic nu se șterge; revine odată cu planul;
 *  - unavailable: inexistent, nepublicat, oprit sau magazin inactiv.
 */
export async function resolvePublicStore(serviceId, { db = defaultPrisma, env = process.env, now = new Date() } = {}) {
  const none = { state: "unavailable" };
  if (!storeBuilderConfig(env).publishEnabled || !serviceId) return none;

  return withTables(db, async () => {
    const site = await db.independentStore.findUnique({
      where: { serviceId: String(serviceId) },
      select: {
        id: true,
        status: true,
        publishedVersion: { select: { storeId: true, number: true, config: true, createdAt: true } },
        service: { select: SERVICE_SELECT },
      },
    });
    const version = site?.publishedVersion;
    if (site?.status !== "PUBLISHED" || version?.storeId !== site.id || !isServiceLive(site.service)) return none;

    const access = await storeBuilderAccess(site.service.vendorId, { db, env, now });
    if (!access.canPublish) return { state: "suspended" };
    const categoryIds = access.canCustomizeMenu ? await visibleStoreCategoryIds(db, serviceId) : new Set();

    return {
      state: "live",
      // planul efectiv: limita de magazine pe domeniu propriu se aplică la servire (domainService)
      planCode: access.planCode,
      store: serviceView(site.service),
      // a doua protecție: meniul personalizat nu e servit fără dreptul Pro / Business, chiar dacă regulile de
      // publicare s-ar schimba (după downgrade, magazinul e oricum suspendat prin canPublish)
      config: { ...version.config, navigation: publicNavigation(version.config, access.canCustomizeMenu, categoryIds) },
      version: version.number,
      publishedAt: version.createdAt,
      // categoriile magazinului apar public doar cu același drept ca meniul personalizat (Pro / Business)
      canCustomizeMenu: access.canCustomizeMenu,
      platformCredit: showPlatformCredit(access.canHidePlatformCredit, version.config),
    };
  });
}

/**
 * Meniul servit public: cel personalizat doar cu drept Pro / Business; altfel meniul standard al șablonului.
 * Elementele spre categorii șterse / ascunse nu se servesc (lib/storeBuilder/navigation.js); configurația
 * publicată rămâne neatinsă, deci elementul revine la reafișarea categoriei.
 */
export function publicNavigation(config, canCustomizeMenu, categoryIds = new Set()) {
  if (canCustomizeMenu) return navigationWithoutHiddenCategories(config.navigation, categoryIds);
  return createDefaultConfig(config.templateKey).navigation;
}

async function visibleStoreCategoryIds(db, serviceId) {
  if (!storeCategoriesSupported()) return new Set();
  const rows = await db.storeCategory.findMany({ where: { serviceId: String(serviceId) } });
  return visibleCategoryIds(buildCategoryTree(rows, { visibleOnly: true }));
}

const PREVIEW_PRODUCT_SELECT = {
  id: true,
  title: true,
  images: true,
  priceCents: true,
  currency: true,
  orderMode: true,
  availability: true,
  readyQty: true,
};

/**
 * Previzualizare PRIVATĂ (doar proprietarul, rută autentificată): produsele magazinului selectat, indiferent
 * de marketplaceStatus — și pentru magazinele INDEPENDENT_ONLY, care nu apar în rutele publice ale
 * marketplace-ului. Se păstrează verificările de conformitate (activ, neascuns, aprobat la moderare).
 * Nu publică nimic și nu e folosită de nicio rută publică.
 */
export async function getStorePreview({ vendorId, serviceId, categoryId, db = defaultPrisma, now = new Date(), resolveRights }) {
  const service = await ownService(db, vendorId, serviceId);
  const { canCustomizeStoreMenu } = await loadStoreCustomizationRights(vendorId, { db, now, resolveRights });

  let storeCategories = [];
  let categoryWhere = null;
  if (storeCategoriesSupported()) {
    const rows = await db.storeCategory.findMany({ where: { serviceId: service.id } });
    storeCategories = await withProductCounts(buildCategoryTree(rows, { visibleOnly: true }), {
      db,
      productWhere: { serviceId: service.id, isActive: true, isHidden: false, moderationStatus: "APPROVED" },
    });
    const wanted = categoryId ? String(categoryId) : "";
    if (wanted) {
      const root = storeCategories.find((c) => c.id === wanted);
      const child = storeCategories.flatMap((c) => c.children).find((c) => c.id === wanted);
      const ids = root ? [root.id, ...root.children.map((c) => c.id)] : child ? [child.id] : [];
      // categorie străină / ascunsă / inexistentă: niciun produs (nu se scurge nimic din alt magazin)
      categoryWhere = ids.length ? { storeCategories: { some: { categoryId: { in: ids } } } } : { id: { in: [] } };
    }
  }

  const products = await db.product.findMany({
    where: {
      serviceId: service.id,
      isActive: true,
      isHidden: false,
      moderationStatus: "APPROVED",
      ...(categoryWhere || {}),
    },
    orderBy: { createdAt: "desc" },
    take: 24,
    select: PREVIEW_PRODUCT_SELECT,
  });

  return {
    preview: true,
    // pe Basic categoriile și meniul personalizat rămân salvate, dar nu apar public
    publicCustomization: canCustomizeStoreMenu,
    storeCategories,
    products: products.map((p) => ({ ...p, price: p.priceCents == null ? null : p.priceCents / 100 })),
  };
}

/*
 * Pentru previzualizarea completă a site-ului (services/storefront/storefrontSite.js): magazinul propriu al
 * vânzătorului (altfel 404) și ciorna lui. Aceleași verificări ca restul Store Builder.
 */
export async function loadOwnSiteDraft({ vendorId, serviceId, db = defaultPrisma }) {
  return withTables(db, async () => {
    const service = await ownService(db, vendorId, serviceId);
    const site = await db.independentStore.findUnique({
      where: { serviceId: service.id },
      select: { status: true, draftConfig: true, draftRevision: true, draftUpdatedAt: true },
    });
    return { service, store: serviceView(service), site };
  });
}

/** false = migrația neaplicată sau client Prisma negenerat. Alte erori se propagă. */
export async function storeBuilderTablesReady(db = defaultPrisma) {
  try {
    await withTables(db, () => db.independentStore.findFirst({ select: { id: true } }));
    return true;
  } catch (error) {
    if (error instanceof StoreBuilderError) return false;
    throw error;
  }
}

/** Ștergerea contului, în tranzacția ei. Versiunile publicate se șterg în cascadă. */
export async function eraseVendorStores(vendorId, { db = defaultPrisma } = {}) {
  const { count } = await db.independentStore.deleteMany({ where: { service: { is: { vendorId } } } });
  return count;
}
