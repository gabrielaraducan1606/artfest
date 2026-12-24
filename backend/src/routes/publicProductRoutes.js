// server/routes/publicProductRoutes.js
import { Router } from "express";
import { listPublicStoreCategories, publicStoreCategoryProductWhere } from "../services/storeCategories/storeCategoryService.js";
import { prisma } from "../db.js";
import {
  CATEGORIES_DETAILED,
  productCategoryWhere,
} from "../constants/categories.js";
import { smartSearchFromQueryBackend } from "../constants/smartSrc.js";
import {
  getActiveCollectionPromotionsForProducts,
  getActiveHomepagePromotionsForProducts,
  chooseBestPromotion,
  calculateProductPromotionPricing,
  applyPromotionsToProducts,
} from "../services/productPromotionPrice.js";
import {
  resolveVendorCampaignAttributions,
  buildCampaignPromotionsByProductId,
} from "../services/campaignAttribution.js";
import {
  resolveOwnCollectionAttributions,
  withOwnCollectionPromotions,
} from "../services/vendorCollectionPricing.js";
import {
  buildPublicGpsrInfo,
  GPSR_PRODUCT_FIELDS,
  VENDOR_GPSR_SELECT,
} from "../lib/gpsrCompliance.js";

/*
 * GPSR (Reg. UE 2023/988) - DOAR pe pagina produsului (GET /products/:id).
 * Listele (homepage, catalog, căutare, carduri, magazin) nu primesc
 * adrese/emailuri de producător, pentru că nu le afișează.
 */
const GPSR_PRODUCT_SELECT = Object.freeze(
  Object.fromEntries(GPSR_PRODUCT_FIELDS.map((field) => [field, true]))
);
import { buildCollectionWhereFromRules } from "../services/collectionProducts.js";
import {
  isMarketplaceProduct,
  marketplaceEligibleClause,
  marketplaceServiceWhere,
  marketplaceStatusSelect,
  isMarketplaceEligibleStatus,
  isMarketplaceService,
  onMarketplaceVisibilityChange,
} from "../lib/marketplaceVisibility.js";
const router = Router();

/*
 * Atribuirea de campanie vine ca query string (JSON encodat),
 * la fel ca la GET /cart și GET /checkout/summary - GET nu
 * poate trimite body JSON. Parsare defensivă - orice eșec =>
 * fără atribuire, niciodată eroare (pagina trebuie să se
 * încarce oricum).
 */
function parseCampaignAttributionQuery(raw) {
  if (!raw || typeof raw !== "string") return {};

  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/* -----------------------------------------
   Micro cache in-memory pentru browsing public
------------------------------------------*/

const LIST_CACHE_TTL_MS = 60_000;
const LIST_CACHE_TTL_DEFAULT_FIRST_PAGE_MS = 180_000;
const SUGGEST_CACHE_TTL_MS = 60_000;

const PUBLIC_LIST_CACHE = new Map();
const SUGGEST_CACHE = new Map();

// eligibilitatea unui magazin s-a schimbat (Admin): fără rezultate vechi din cache
onMarketplaceVisibilityChange(() => {
  PUBLIC_LIST_CACHE.clear();
  SUGGEST_CACHE.clear();
});

function getCache(map, key) {
  const entry = map.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    map.delete(key);
    return null;
  }
  return entry.value;
}

function setCache(map, key, value, ttlMs) {
  map.set(key, {
    value,
    expiresAt: Date.now() + ttlMs,
  });

  if (map.size > 500) {
    const firstKey = map.keys().next().value;
    if (firstKey) map.delete(firstKey);
  }
}

function buildListCacheKey(req) {
  const qp = new URLSearchParams();

  const keys = [
    "page",
    "limit",
    "ids",
    "q",
    "category",
    "categorie",
    "serviceType",
    "type",
    "city",
    "sort",
    "minPrice",
    "min",
    "maxPrice",
    "max",
    "color",
    "materialMain",
    "material",
    "technique",
    "styleTag",
    "style",
    "occasionTag",
    "occasion",
    "availability",
    "acceptsCustom",
    "leadTimeMax",
  ];

  for (const key of keys) {
    const val = req.query[key];
    if (val !== undefined && val !== null && String(val).trim() !== "") {
      qp.set(key, String(val).trim());
    }
  }

  return qp.toString();
}

/* -----------------------------------------
   Utils
------------------------------------------*/

function mapPublicBilling(billing) {
  if (!billing) return null;
  return {
    tvaActive: billing.tvaActive,
    vatRate: billing.vatRate,
    vatStatus: billing.vatStatus,
    traderStatus: billing.traderStatus || null,
  };
}

function getPromotionRank(planCode) {
  switch (String(planCode || "basic").toLowerCase()) {
    case "business":
    case "premium":
      return 3;
    case "pro":
      return 2;
    default:
      return 1;
  }
}

function sortPromotedFirst(rows) {
  return [...rows].sort((a, b) => {
    const planA =
      a?.service?.vendor?.subscriptions?.[0]?.plan?.code || "basic";

    const planB =
      b?.service?.vendor?.subscriptions?.[0]?.plan?.code || "basic";

    const rankDiff = getPromotionRank(planB) - getPromotionRank(planA);
    if (rankDiff !== 0) return rankDiff;

    return new Date(b.createdAt) - new Date(a.createdAt);
  });
}

function buildOrderBy(sort) {
  switch ((sort || "new").toLowerCase()) {
    case "price_asc":
      return [{ priceCents: "asc" }, { createdAt: "desc" }, { id: "desc" }];
    case "price_desc":
      return [{ priceCents: "desc" }, { createdAt: "desc" }, { id: "desc" }];
    case "popular":
      return [{ popularityScore: "desc" }, { createdAt: "desc" }, { id: "desc" }];
    case "new":
    default:
      return [{ createdAt: "desc" }, { id: "desc" }];
  }
}

// select ultra-light pentru grid / listă publică
const baseProductSelect = {
  id: true,
  title: true,
  priceCents: true,
  currency: true,
  images: true,

  isActive: true,
  isHidden: true,
  moderationStatus: true,

  category: true,
  color: true,

  orderMode: true,
availability: true,
leadTimeDays: true,
readyQty: true,
nextShipDate: true,
acceptsCustom: true,
  optionsSchema: true,
  customSchema: true,
  repeatedGroups: true,
  quoteSchema: true,
materialMain: true,
technique: true,
styleTags: true,
occasionTags: true,
  createdAt: true,


  service: {
    select: {
      id: true,
      vendorId: true,
      // eligibilitatea marketplace (isPublicProduct: produsele fixate în colecții)
      isActive: true,
      status: true,
      ...marketplaceStatusSelect(),
      profile: {
        select: {
          displayName: true,
slug: true,
logoUrl: true,
        },
      },
      vendor: {
  select: {
    id: true,
isActive: true,
userId: true,
displayName: true,
logoUrl: true,

    subscriptions: {
      where: {
        status: {
          in: ["active", "canceled_at_period_end"],
        },
        endAt: {
          gte: new Date(),
        },
      },
      orderBy: {
        createdAt: "desc",
      },
      take: 1,
      select: {
        status: true,
        endAt: true,
        plan: {
          select: {
            code: true,
            name: true,
          },
        },
      },
    },
  },
},
    },
  },
  _count: {
  select: {
    Favorite: true,
  },
},
};

function expandTokenForSearch(t) {
  const token = String(t || "").toLowerCase();
  const out = new Set();

  if (token.length >= 3) out.add(token);

  if (token.length >= 6) {
    out.add(token.slice(0, -1));
    out.add(token.slice(0, -2));
    out.add(token.slice(0, -3));
  } else if (token.length >= 4) {
    out.add(token.slice(0, -1));
    out.add(token.slice(0, -2));
  }

  return Array.from(out).filter((s) => s.length >= 3);
}

const normalizeSimple = (s = "") =>
  s
    .toString()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const buildTextWhereFromTokens = (tokensRaw) => {
  if (!tokensRaw || !tokensRaw.length) return null;

  const expanded = tokensRaw.flatMap((t) => expandTokenForSearch(normalizeSimple(t)));
  const tokens = Array.from(new Set(expanded));
  if (!tokens.length) return null;

  const makeFieldCond = (field) => ({
    OR: tokens.map((t) => ({ [field]: { contains: t, mode: "insensitive" } })),
  });

  const or = [
    makeFieldCond("title"),
    makeFieldCond("description"),
    makeFieldCond("category"),
    makeFieldCond("color"),
    makeFieldCond("materialMain"),
    makeFieldCond("technique"),
  ];

  if (tokens.length === 1) {
    const token = tokens[0];
    or.push({ styleTags: { has: token } });
    or.push({ occasionTags: { has: token } });
  }

  return { OR: or };
};

function shortText(s, max = 140) {
  const t = String(s || "").trim();
  if (!t) return "";
  return t.length <= max ? t : t.slice(0, max - 1).trimEnd() + "…";
}

function getViewerId(req) {
  return (
    req.user?.sub ||
    req.user?.id ||
    req.auth?.userId ||
    req.session?.user?.id ||
    null
  );
}
function mapPublicProduct(
  p,
  viewerState = null
) {
  const storeName =
    p?.service?.profile?.displayName ||
    p?.service?.vendor?.displayName ||
    "Magazin";

  const storeSlug =
    p?.service?.profile?.slug || null;

  const storeLogo =
    p?.service?.profile?.logoUrl ||
    p?.service?.vendor?.logoUrl ||
    null;

const hasValue = (value) =>
  value !== null &&
  value !== undefined &&
  value !== "" &&
  Number.isFinite(
    Number(value)
  );

const finalPriceCents =
  hasValue(
    p?.finalPriceCents
  )
    ? Number(
        p.finalPriceCents
      )
    : hasValue(
          p?.discountedPriceCents
        )
      ? Number(
          p.discountedPriceCents
        )
      : hasValue(
            p?.priceCents
          )
        ? Number(
            p.priceCents
          )
        : 0;

const originalPriceCents =
  hasValue(
    p?.originalPriceCents
  )
    ? Number(
        p.originalPriceCents
      )
    : finalPriceCents;

const hasDiscount =
  p?.hasDiscount === true &&
  originalPriceCents >
    finalPriceCents;

const unitPrice =
  finalPriceCents / 100;

  const sellerPlan =
    p?.service?.vendor
      ?.subscriptions?.[0]
      ?.plan?.code || "basic";

  const promotionRank =
    getPromotionRank(sellerPlan);

  const orderMode = String(
    p.orderMode || "DIRECT"
  ).toUpperCase();

  const availability = String(
    p.availability || ""
  ).toUpperCase();

  const readyQty =
    p.readyQty === null ||
    p.readyQty === undefined
      ? null
      : Number(p.readyQty);

  const hasReadyStock =
    readyQty === null ||
    (
      Number.isFinite(readyQty) &&
      readyQty > 0
    );

  const canBuyDirect =
    orderMode === "DIRECT" &&
    availability === "READY" &&
    hasReadyStock;

  const isAvailable =
    orderMode === "DIRECT"
      ? canBuyDirect
      : availability !== "SOLD_OUT";

  const availabilityMessage =
    !isAvailable
      ? readyQty !== null &&
        readyQty <= 0
        ? "Produsul este epuizat."
        : "Produsul nu este disponibil momentan."
      : null;

  return {
    id: p.id,
    title: p.title,

    images:
      Array.isArray(p.images)
        ? p.images
        : [],

  priceCents:
  finalPriceCents,

price:
  unitPrice,

finalPriceCents,

discountedPriceCents:
  finalPriceCents,

originalPriceCents:
  hasDiscount
    ? originalPriceCents
    : null,

originalPrice:
  hasDiscount
    ? originalPriceCents /
      100
    : null,

hasDiscount,

discountPercent:
  hasDiscount
    ? Number(
        p?.discountPercent ||
        p?.totalDiscountPercent ||
        0
      )
    : 0,

totalDiscountPercent:
  hasDiscount
    ? Number(
        p?.totalDiscountPercent ||
        p?.discountPercent ||
        0
      )
    : 0,

platformDiscountPercent:
  hasDiscount
    ? Number(
        p?.platformDiscountPercent ||
        0
      )
    : 0,

vendorDiscountPercent:
  hasDiscount
    ? Number(
        p?.vendorDiscountPercent ||
        0
      )
    : 0,

hasActiveHomepageDiscount:
  hasDiscount &&
  p?.hasActiveHomepageDiscount ===
    true,

promoLabel:
  hasDiscount
    ? p?.promoLabel ||
      "Reducere"
    : null,

promoFundingSource:
  hasDiscount
    ? p?.promoFundingSource ||
      null
    : null,

promoCollectionId:
  hasDiscount
    ? p?.promoCollectionId ||
      null
    : null,

discount:
  hasDiscount
    ? p?.discount ||
      null
    : null,

    currency:
      p.currency || "RON",

    isActive:
      p.isActive,

    isHidden:
      !!p.isHidden,

    moderationStatus:
      p.moderationStatus || "PENDING",

    category:
      p.category || null,

    color:
      p.color || null,

    /*
     * Expuse public (audit 2026, "produse similare" - scoring pe
     * material/ocazie/stil) - câmpurile EXISTĂ deja în baseProductSelect
     * (selectate din DB), doar lipseau din răspunsul public. Fără
     * schimbare de schemă/migrare - doar includerea lor aici.
     */
    materialMain:
      p.materialMain || null,

    styleTags:
      Array.isArray(p.styleTags) ? p.styleTags : [],

    occasionTags:
      Array.isArray(p.occasionTags) ? p.occasionTags : [],

    createdAt:
      p.createdAt,

    favoriteCount:
      p?._count?.Favorite || 0,

    viewerFavorited:
      !!viewerState?.favorited,

    orderMode,
    availability,

    leadTimeDays:
      p.leadTimeDays ?? null,

    readyQty:
      p.readyQty ?? null,

    nextShipDate:
      p.nextShipDate ?? null,

    acceptsCustom:
      !!p.acceptsCustom,
    optionsSchema:
      Array.isArray(p.optionsSchema)
        ? p.optionsSchema
        : [],

    customSchema:
      Array.isArray(p.customSchema)
        ? p.customSchema
        : [],

        repeatedGroups:
  Array.isArray(p.repeatedGroups)
    ? p.repeatedGroups
    : [],

    quoteSchema:
      Array.isArray(p.quoteSchema)
        ? p.quoteSchema
        : [],
    canBuyDirect,
    isAvailable,
    availabilityMessage,

    service:
      p.service
        ? {
            id: p.service.id,

            profile:
              p.service.profile
                ? {
                    displayName:
                      p.service.profile
                        .displayName,

                    slug:
                      p.service.profile
                        .slug,

                    logoUrl:
                      p.service.profile
                        .logoUrl,
                  }
                : null,

            vendor:
              p.service.vendor
                ? {
                    id:
                      p.service.vendor.id,

                    userId:
                      p.service.vendor
                        .userId,

                    displayName:
                      p.service.vendor
                        .displayName,

                    logoUrl:
                      p.service.vendor
                        .logoUrl,
                  }
                : null,
          }
        : null,

    storeName,
    storeSlug,
    storeLogo,
    sellerPlan,
    promotionRank,

    isPromoted:
      sellerPlan === "business" ||
      sellerPlan === "premium" ||
      sellerPlan === "pro",
  };
}

/* -----------------------------------------
   SEARCH BY IMAGE (similaritate vizuală)
------------------------------------------*/
/*
 * RETRASĂ (2026-11-13): căutarea după imagine cu modelul CLIP (~650 MB RAM,
 * peste instanța Render de 512 MB). Căutarea vizuală din aplicație se face
 * prin Asistentul AI: POST /api/assistant/products/search-by-image.
 * Răspunde 410 ÎNAINTE de a citi fișierul: fără upload în memorie, fără
 * decodare și fără model. Handler-ul vechi e păstrat, nemontat, în
 * routes/legacy/clipImageSearchHandler.js (instrucțiuni de reactivare acolo).
 */
export const CLIP_IMAGE_SEARCH_RETIRED = Object.freeze({
  error: "IMAGE_SEARCH_RETIRED",
  message: "Căutarea după imagine se face acum din Asistentul Artfest: deschide asistentul și trimite fotografia.",
  replacement: "/api/assistant/products/search-by-image",
});

router.post("/products/search-by-image", (req, res) => {
  res.set("Connection", "close"); // nu mai citim corpul cererii (fotografia)
  return res.status(410).json(CLIP_IMAGE_SEARCH_RETIRED);
});

/* -----------------------------------------
   LISTĂ PRODUSE + SEARCH
------------------------------------------*/
router.get("/products", async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page || "1", 10));
    const limit = Math.min(60, Math.max(1, parseInt(req.query.limit || "12", 10)));
    const skip = (page - 1) * limit;
    const takePlus = limit + 1;

    const idsParam = String(req.query.ids || "").trim();
    const idsList = idsParam
      ? Array.from(
          new Set(
            idsParam
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          )
        )
      : [];

    let qRaw = req.query.q;
    if (Array.isArray(qRaw)) qRaw = qRaw[0];
    qRaw = (qRaw || "").toString().trim();

    const categoryParam = (req.query.category || req.query.categorie || "").trim();
    const rawServiceType = (req.query.serviceType || req.query.type || "").trim();
    const serviceType = rawServiceType || "products";
    const city = (req.query.city || "").trim();
    const sort = (req.query.sort || "new").trim();

    const minPrice = parseInt(req.query.minPrice || req.query.min || "", 10);
    const maxPrice = parseInt(req.query.maxPrice || req.query.max || "", 10);

    const colorParam = (req.query.color || "").trim();
    const materialParam = (req.query.materialMain || req.query.material || "").trim();
    const techniqueParam = (req.query.technique || "").trim();
    const styleTagParam = (req.query.styleTag || req.query.style || "").trim();
    const occasionTagParamRaw = (req.query.occasionTag || req.query.occasion || "").trim();

    const availabilityParam = (req.query.availability || "").trim().toUpperCase();
    const acceptsCustomRaw = (req.query.acceptsCustom || "").trim();
    const acceptsCustomParam =
      acceptsCustomRaw === "1" || acceptsCustomRaw.toLowerCase() === "true";
    const leadTimeMaxParam = parseInt(req.query.leadTimeMax || "", 10);

    res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.set("Pragma", "no-cache");
    res.set("Expires", "0");

    const smart = smartSearchFromQueryBackend(qRaw);
    const effectiveCategory = categoryParam || "";

    const inferredColors = Array.isArray(smart.inferredColors)
      ? smart.inferredColors
      : smart.inferredColor
      ? [smart.inferredColor]
      : [];

    const effectiveColors = colorParam ? [colorParam] : inferredColors;
    const effectiveOccasionTag = occasionTagParamRaw || "";

    const baseWhere = {
      isActive: true,
      isHidden: false,
      moderationStatus: "APPROVED",
      service: {
        is: {
          type: { is: { code: serviceType } },
          ...(city ? { city: { contains: city, mode: "insensitive" } } : {}),
          isActive: true,
          status: "ACTIVE",
          ...marketplaceEligibleClause(),
          vendor: { is: { isActive: true } },
        },
      },
    };

    const applyPriceFilter = (whereObj) => {
      if (!Number.isNaN(minPrice) || !Number.isNaN(maxPrice)) {
        whereObj.priceCents = {};
        if (!Number.isNaN(minPrice)) whereObj.priceCents.gte = minPrice * 100;
        if (!Number.isNaN(maxPrice)) whereObj.priceCents.lte = maxPrice * 100;
      }
    };

    const applyExtraFilters = (whereObj) => {
      if (materialParam) {
        whereObj.materialMain = { equals: materialParam, mode: "insensitive" };
      }

      if (techniqueParam) {
        whereObj.technique = { equals: techniqueParam, mode: "insensitive" };
      }

      if (styleTagParam) whereObj.styleTags = { has: styleTagParam };
      if (effectiveOccasionTag) whereObj.occasionTags = { has: effectiveOccasionTag };

      if (availabilityParam) {
        if (availabilityParam === "READY") {
          whereObj.AND = [
            ...(whereObj.AND || []),
            {
              availability: "READY",
              OR: [{ readyQty: null }, { readyQty: { gt: 0 } }],
            },
          ];
        } else if (availabilityParam === "SOLD_OUT") {
          whereObj.OR = [
            { availability: "SOLD_OUT" },
            {
              AND: [
                { availability: "READY" },
                { readyQty: { lte: 0 } },
              ],
            },
          ];
        } else {
          whereObj.availability = availabilityParam;
        }
      }

      if (!Number.isNaN(leadTimeMaxParam)) {
        whereObj.leadTimeDays = { lte: leadTimeMaxParam };
      }

      if (acceptsCustomParam) whereObj.acceptsCustom = true;
    };

  /*
   * Reducerea de campanie e una dintre cele 4 surse comparate de
   * motorul comun de pricing. Coșul de guest citește produsele
   * prin acest endpoint (?ids=...) - fără atribuirea de campanie
   * aici, reducerea de campanie dispare între ProductDetails și
   * coș. Tokenul e doar un HINT - revalidat fresh din DB mai jos.
   */
  const listCampaignAttributionQuery = parseCampaignAttributionQuery(
    req.query?.campaignAttribution
  );

  const finalizePaged = async (rows) => {
  const hasMore =
    rows.length > limit;

  const slice =
    hasMore
      ? rows.slice(0, limit)
      : rows;

  let promotedSlice =
    slice;

  try {
    const sliceVendorIds = Array.from(
      new Set(
        slice
          .map((product) => product?.service?.vendorId)
          .filter(Boolean)
          .map(String)
      )
    );

    const campaignAttributionsByVendorId =
      await resolveVendorCampaignAttributions({
        vendorIds: sliceVendorIds,
        campaignSlugs: req.query?.campaignSlugs,
        // TRANZIȚIE - DE ELIMINAT: tokenuri din bundle-uri vechi
        tokensByVendorId: listCampaignAttributionQuery,
      });

    // + reducerea colecțiilor proprii (VendorCollection, finanțată de vendor)
    const campaignPromotionsByProductId =
      withOwnCollectionPromotions(
        buildCampaignPromotionsByProductId(
          slice,
          campaignAttributionsByVendorId
        ),
        slice,
        await resolveOwnCollectionAttributions({
          vendorIds: sliceVendorIds,
          vendorCollectionSlugs: req.query?.vendorCollectionSlugs,
          campaignSlugs: req.query?.campaignSlugs,
        })
      );

    promotedSlice =
      await applyPromotionsToProducts(
        slice,
        { campaignPromotionsByProductId }
      );
  } catch (promotionError) {
    console.error(
      "[public products] promotion pricing failed:",
      promotionError
    );
  }

  return {
    items:
      promotedSlice.map(
        (
          product
        ) =>
          mapPublicProduct(
            product
          )
      ),

    hasMore,
  };
};

    const buildAppliedFilters = () => ({
      category: effectiveCategory || null,
      color: effectiveColors?.length ? effectiveColors[0] : null,
      material: materialParam || null,
      technique: techniqueParam || null,
      styleTag: styleTagParam || null,
      occasionTag: effectiveOccasionTag || null,
      availability: availabilityParam || null,
      acceptsCustom: acceptsCustomParam || false,
      leadTimeMax: Number.isNaN(leadTimeMaxParam) ? null : leadTimeMaxParam,
      priceMin: !Number.isNaN(minPrice) ? minPrice : null,
      priceMax: !Number.isNaN(maxPrice) ? maxPrice : null,
    });

    if (idsList.length > 0) {
      const whereIds = { ...baseWhere, id: { in: idsList } };

      if (effectiveCategory) {
        // principală SAU suplimentară (o singură dată per produs)
        whereIds.AND = [
          ...(whereIds.AND || []),
          productCategoryWhere(effectiveCategory, { insensitive: true }),
        ];
      }

      if (effectiveColors.length === 1) {
        whereIds.color = { equals: effectiveColors[0], mode: "insensitive" };
      } else if (effectiveColors.length > 1) {
        whereIds.color = { in: effectiveColors };
      }

      applyExtraFilters(whereIds);
      applyPriceFilter(whereIds);

      const filtered = await prisma.product.findMany({
        // join: baseProductSelect are doar relații 1:1 + un
        // top-1-per-grup (vendor.subscriptions) - testat A/B cu date
        // reale din DEV, rezultat identic, 6->1 query-uri.
        relationLoadStrategy: "join",
        where: whereIds,
        select: baseProductSelect,
      });

      const pos = new Map(idsList.map((id, i) => [id, i]));
      const ordered = filtered.sort(
        (a, b) => (pos.get(a.id) ?? 999999) - (pos.get(b.id) ?? 999999)
      );

      const total = ordered.length;
      const pageSlice = ordered.slice(skip, skip + takePlus);
      const { items, hasMore } = await finalizePaged(pageSlice);

      return res.json({
        total,
        items,
        page,
        limit,
        hasMore,
        smart,
        appliedFilters: buildAppliedFilters(),
      });
    }

    const whereMain = { ...baseWhere };

    if (effectiveCategory) {
      // principală SAU suplimentară (o singură dată per produs)
      whereMain.AND = [
        ...(whereMain.AND || []),
        productCategoryWhere(effectiveCategory, { insensitive: true }),
      ];
    }

    if (effectiveColors.length === 1) {
      whereMain.color = { equals: effectiveColors[0], mode: "insensitive" };
    } else if (effectiveColors.length > 1) {
      whereMain.color = { in: effectiveColors };
    }

    applyExtraFilters(whereMain);
    applyPriceFilter(whereMain);

    if (qRaw) {
      const baseTokens =
        (smart.mustTextTokens?.length
          ? smart.mustTextTokens
          : smart.looseTextTokens?.length
          ? smart.looseTextTokens
          : qRaw.split(/\s+/).filter(Boolean)
        ).map((t) => t.toLowerCase());

      const onlyColorToken =
        Array.isArray(smart.inferredColors) &&
        smart.inferredColors.length > 0 &&
        baseTokens.length === 1;

      if (!onlyColorToken && baseTokens.length) {
        const textWhere = buildTextWhereFromTokens(baseTokens);
        if (textWhere) whereMain.AND = (whereMain.AND || []).concat(textWhere);
      }
    }

   const rowsMainRaw = await prisma.product.findMany({
  relationLoadStrategy: "join", // vezi nota de la primul findMany cu baseProductSelect
  where: whereMain,
  skip,
  take: takePlus,
  orderBy: buildOrderBy(sort),
  select: baseProductSelect,
});

const rowsMain = sortPromotedFirst(rowsMainRaw);

    if (rowsMain.length > 0 || !qRaw) {
      const { items, hasMore } = await finalizePaged(rowsMain);

      return res.json({
        total: null,
        items,
        page,
        limit,
        hasMore,
        smart,
        appliedFilters: buildAppliedFilters(),
      });
    }

    const whereFallback = { ...baseWhere };
    applyPriceFilter(whereFallback);

  const rowsFallbackRaw = await prisma.product.findMany({
  relationLoadStrategy: "join", // vezi nota de la primul findMany cu baseProductSelect
  where: whereFallback,
  skip,
  take: takePlus,
  orderBy: buildOrderBy(sort),
  select: baseProductSelect,
});

const rowsFallback = sortPromotedFirst(rowsFallbackRaw);

    const { items, hasMore } = await finalizePaged(rowsFallback);

    return res.json({
      total: null,
      items,
      page,
      limit,
      hasMore,
      smart,
      appliedFilters: {
        category: null,
        color: null,
        material: null,
        technique: null,
        styleTag: null,
        occasionTag: null,
        availability: null,
        acceptsCustom: false,
        leadTimeMax: null,
        priceMin: !Number.isNaN(minPrice) ? minPrice : null,
        priceMax: !Number.isNaN(maxPrice) ? maxPrice : null,
        fallback: "generic_after_zero_results",
      },
    });
  } catch (e) {
    console.error("ERROR /api/public/products", e);
    next(e);
  }
});

/* -----------------------------------------
   CARDURI PUBLICE (listă/grid) - payload lean
   Endpoint NOU, paralel cu /products de mai sus. NU înlocuiește
   nimic - /products rămâne neatins pentru consumatorii care au
   nevoie de shape-ul complet (coș guest via ?ids=, "produse
   similare" din ProductDetails, care citește materialMain/technique
   /styleTags/occasionTags brute pentru scoring de similaritate).
   Gândit strict pentru grid-ul public din pagina Produse: nu
   include optionsSchema/customSchema/repeatedGroups/quoteSchema
   complete, nu include descrierea, nu include câmpuri de
   admin/vendor (moderationStatus, isActive, isHidden, favoriteCount,
   sellerPlan/promotionRank/isPromoted, storeName/storeSlug/storeLogo).
*/
const cardProductSelect = {
  id: true,
  title: true,
  priceCents: true,
  currency: true,
  images: true,
  category: true,
  color: true,
  orderMode: true,
  availability: true,
  leadTimeDays: true,
  readyQty: true,
  nextShipDate: true,

  // Nu ajung în răspuns ca atare - doar intrări pentru motorul de
  // pricing (acceptsCustom/category/styleTags/occasionTags) sau
  // pentru derivarea unor booleene (optionsSchema/customSchema).
  acceptsCustom: true,
  optionsSchema: true,
  customSchema: true,

  // Folosite de Products.jsx pentru extragerea opțiunilor de
  // filtrare (extractFacetsFromItems) - nu doar de motorul de preț.
  materialMain: true,
  technique: true,
  styleTags: true,
  occasionTags: true,

  // Necesar pentru sortPromotedFirst (tie-break pe dată) - nu ajunge
  // în răspuns.
  createdAt: true,

  service: {
    select: {
      id: true, // necesar intern de motorul de preț (Artizanul săptămânii)
      vendorId: true, // pentru atribuirea de campanie (Vendor.id)
      vendor: {
        select: {
          userId: true, // -> vendorUserId (detectare "e produsul meu?")
          subscriptions: {
            where: {
              status: { in: ["active", "canceled_at_period_end"] },
              endAt: { gte: new Date() },
            },
            orderBy: { createdAt: "desc" },
            take: 1,
            select: { plan: { select: { code: true } } },
          },
        },
      },
    },
  },
};

function mapPublicProductCard(p) {
  const hasValue = (value) =>
    value !== null &&
    value !== undefined &&
    value !== "" &&
    Number.isFinite(Number(value));

  const finalPriceCents = hasValue(p?.finalPriceCents)
    ? Number(p.finalPriceCents)
    : hasValue(p?.discountedPriceCents)
    ? Number(p.discountedPriceCents)
    : hasValue(p?.priceCents)
    ? Number(p.priceCents)
    : 0;

  const originalPriceCents = hasValue(p?.originalPriceCents)
    ? Number(p.originalPriceCents)
    : finalPriceCents;

  const hasDiscount =
    p?.hasDiscount === true && originalPriceCents > finalPriceCents;

  return {
    id: p.id,
    title: p.title,

    images: Array.isArray(p.images) ? p.images : [],

    price: finalPriceCents / 100,
    currency: p.currency || "RON",

    hasDiscount,
    originalPrice: hasDiscount ? originalPriceCents / 100 : null,
    discountPercent: hasDiscount
      ? Number(p?.discountPercent || p?.totalDiscountPercent || 0)
      : 0,
    promoLabel: hasDiscount
      ? p?.promoLabel || p?.discount?.label || "Reducere"
      : null,

    category: p.category || null,
    color: p.color || null,

    orderMode: String(p.orderMode || "DIRECT").toUpperCase(),
    availability: String(p.availability || "").toUpperCase(),
    leadTimeDays: p.leadTimeDays ?? null,
    readyQty: p.readyQty ?? null,
    nextShipDate: p.nextShipDate ?? null,

    hasOptions:
      Array.isArray(p.optionsSchema) && p.optionsSchema.length > 0,
    hasPersonalization:
      Array.isArray(p.customSchema) && p.customSchema.length > 0,

    vendorUserId: p?.service?.vendor?.userId || null,

    // Constante garantate de `where`-ul acestui endpoint (orice rând
    // întors e deja isActive/nu-hidden/APPROVED) - dar ProductCard.jsx
    // le citește pentru `isDisabled` (greyed-out) cu fallback implicit
    // spre "PENDING" când lipsesc. Fără ele, orice card randat prin
    // acest endpoint apărea estompat, indiferent de starea reală.
    isActive: true,
    isHidden: false,
    moderationStatus: "APPROVED",

    // Nu erau în lista acceptată explicit, dar Products.jsx le
    // citește azi din extractFacetsFromItems pentru dropdown-urile
    // de filtre - fără ele, filtrele de material/tehnică/stil/ocazie
    // s-ar rupe la migrare.
    materialMain: p.materialMain || null,
    technique: p.technique || null,
    styleTags: Array.isArray(p.styleTags) ? p.styleTags : [],
    occasionTags: Array.isArray(p.occasionTags) ? p.occasionTags : [],
  };
}

router.get("/product-cards", async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page || "1", 10));
    const limit = Math.min(60, Math.max(1, parseInt(req.query.limit || "12", 10)));
    const skip = (page - 1) * limit;
    const takePlus = limit + 1;

    let qRaw = req.query.q;
    if (Array.isArray(qRaw)) qRaw = qRaw[0];
    qRaw = (qRaw || "").toString().trim();

    const categoryParam = (req.query.category || req.query.categorie || "").trim();
    const rawServiceType = (req.query.serviceType || req.query.type || "").trim();
    const serviceType = rawServiceType || "products";
    const city = (req.query.city || "").trim();
    const sort = (req.query.sort || "new").trim();

    const minPrice = parseInt(req.query.minPrice || req.query.min || "", 10);
    const maxPrice = parseInt(req.query.maxPrice || req.query.max || "", 10);

    const colorParam = (req.query.color || "").trim();
    const materialParam = (req.query.materialMain || req.query.material || "").trim();
    const techniqueParam = (req.query.technique || "").trim();
    const styleTagParam = (req.query.styleTag || req.query.style || "").trim();
    const occasionTagParamRaw = (req.query.occasionTag || req.query.occasion || "").trim();

    const availabilityParam = (req.query.availability || "").trim().toUpperCase();
    const acceptsCustomRaw = (req.query.acceptsCustom || "").trim();
    const acceptsCustomParam =
      acceptsCustomRaw === "1" || acceptsCustomRaw.toLowerCase() === "true";
    const leadTimeMaxParam = parseInt(req.query.leadTimeMax || "", 10);

    res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.set("Pragma", "no-cache");
    res.set("Expires", "0");

    const smart = smartSearchFromQueryBackend(qRaw);
    const effectiveCategory = categoryParam || "";

    const inferredColors = Array.isArray(smart.inferredColors)
      ? smart.inferredColors
      : smart.inferredColor
      ? [smart.inferredColor]
      : [];

    const effectiveColors = colorParam ? [colorParam] : inferredColors;
    const effectiveOccasionTag = occasionTagParamRaw || "";

    const baseWhere = {
      isActive: true,
      isHidden: false,
      moderationStatus: "APPROVED",
      service: {
        is: {
          type: { is: { code: serviceType } },
          ...(city ? { city: { contains: city, mode: "insensitive" } } : {}),
          isActive: true,
          status: "ACTIVE",
          ...marketplaceEligibleClause(),
          vendor: { is: { isActive: true } },
        },
      },
    };

    const applyPriceFilter = (whereObj) => {
      if (!Number.isNaN(minPrice) || !Number.isNaN(maxPrice)) {
        whereObj.priceCents = {};
        if (!Number.isNaN(minPrice)) whereObj.priceCents.gte = minPrice * 100;
        if (!Number.isNaN(maxPrice)) whereObj.priceCents.lte = maxPrice * 100;
      }
    };

    const applyExtraFilters = (whereObj) => {
      if (materialParam) {
        whereObj.materialMain = { equals: materialParam, mode: "insensitive" };
      }

      if (techniqueParam) {
        whereObj.technique = { equals: techniqueParam, mode: "insensitive" };
      }

      if (styleTagParam) whereObj.styleTags = { has: styleTagParam };
      if (effectiveOccasionTag) whereObj.occasionTags = { has: effectiveOccasionTag };

      if (availabilityParam) {
        if (availabilityParam === "READY") {
          whereObj.AND = [
            ...(whereObj.AND || []),
            {
              availability: "READY",
              OR: [{ readyQty: null }, { readyQty: { gt: 0 } }],
            },
          ];
        } else if (availabilityParam === "SOLD_OUT") {
          whereObj.OR = [
            { availability: "SOLD_OUT" },
            {
              AND: [
                { availability: "READY" },
                { readyQty: { lte: 0 } },
              ],
            },
          ];
        } else {
          whereObj.availability = availabilityParam;
        }
      }

      if (!Number.isNaN(leadTimeMaxParam)) {
        whereObj.leadTimeDays = { lte: leadTimeMaxParam };
      }

      if (acceptsCustomParam) whereObj.acceptsCustom = true;
    };

    const listCampaignAttributionQuery = parseCampaignAttributionQuery(
      req.query?.campaignAttribution
    );

    const finalizePaged = async (rows) => {
      const hasMore = rows.length > limit;
      const slice = hasMore ? rows.slice(0, limit) : rows;

      let promotedSlice = slice;

      try {
        const sliceVendorIds = Array.from(
          new Set(
            slice
              .map((product) => product?.service?.vendorId)
              .filter(Boolean)
              .map(String)
          )
        );

        const campaignAttributionsByVendorId =
          await resolveVendorCampaignAttributions({
            vendorIds: sliceVendorIds,
            campaignSlugs: req.query?.campaignSlugs,
            // TRANZIȚIE - DE ELIMINAT: tokenuri din bundle-uri vechi
            tokensByVendorId: listCampaignAttributionQuery,
          });

        // + reducerea colecțiilor proprii (VendorCollection, finanțată de vendor)
        const campaignPromotionsByProductId = withOwnCollectionPromotions(
          buildCampaignPromotionsByProductId(slice, campaignAttributionsByVendorId),
          slice,
          await resolveOwnCollectionAttributions({
            vendorIds: sliceVendorIds,
            vendorCollectionSlugs: req.query?.vendorCollectionSlugs,
            campaignSlugs: req.query?.campaignSlugs,
          })
        );

        promotedSlice = await applyPromotionsToProducts(slice, {
          campaignPromotionsByProductId,
        });
      } catch (promotionError) {
        console.error(
          "[public product-cards] promotion pricing failed:",
          promotionError
        );
      }

      return {
        items: promotedSlice.map((product) => mapPublicProductCard(product)),
        hasMore,
      };
    };

    const buildAppliedFilters = () => ({
      category: effectiveCategory || null,
      color: effectiveColors?.length ? effectiveColors[0] : null,
      material: materialParam || null,
      technique: techniqueParam || null,
      styleTag: styleTagParam || null,
      occasionTag: effectiveOccasionTag || null,
      availability: availabilityParam || null,
      acceptsCustom: acceptsCustomParam || false,
      leadTimeMax: Number.isNaN(leadTimeMaxParam) ? null : leadTimeMaxParam,
      priceMin: !Number.isNaN(minPrice) ? minPrice : null,
      priceMax: !Number.isNaN(maxPrice) ? maxPrice : null,
    });

    const whereMain = { ...baseWhere };

    if (effectiveCategory) {
      // principală SAU suplimentară (o singură dată per produs)
      whereMain.AND = [
        ...(whereMain.AND || []),
        productCategoryWhere(effectiveCategory, { insensitive: true }),
      ];
    }

    if (effectiveColors.length === 1) {
      whereMain.color = { equals: effectiveColors[0], mode: "insensitive" };
    } else if (effectiveColors.length > 1) {
      whereMain.color = { in: effectiveColors };
    }

    applyExtraFilters(whereMain);
    applyPriceFilter(whereMain);

    if (qRaw) {
      const baseTokens = (smart.mustTextTokens?.length
        ? smart.mustTextTokens
        : smart.looseTextTokens?.length
        ? smart.looseTextTokens
        : qRaw.split(/\s+/).filter(Boolean)
      ).map((t) => t.toLowerCase());

      const onlyColorToken =
        Array.isArray(smart.inferredColors) &&
        smart.inferredColors.length > 0 &&
        baseTokens.length === 1;

      if (!onlyColorToken && baseTokens.length) {
        const textWhere = buildTextWhereFromTokens(baseTokens);
        if (textWhere) whereMain.AND = (whereMain.AND || []).concat(textWhere);
      }
    }

    const rowsMainRaw = await prisma.product.findMany({
      where: whereMain,
      skip,
      take: takePlus,
      orderBy: buildOrderBy(sort),
      select: cardProductSelect,
    });

    const rowsMain = sortPromotedFirst(rowsMainRaw);

    if (rowsMain.length > 0 || !qRaw) {
      const { items, hasMore } = await finalizePaged(rowsMain);

      return res.json({
        total: null,
        items,
        page,
        limit,
        hasMore,
        smart,
        appliedFilters: buildAppliedFilters(),
      });
    }

    const whereFallback = { ...baseWhere };
    applyPriceFilter(whereFallback);

    const rowsFallbackRaw = await prisma.product.findMany({
      where: whereFallback,
      skip,
      take: takePlus,
      orderBy: buildOrderBy(sort),
      select: cardProductSelect,
    });

    const rowsFallback = sortPromotedFirst(rowsFallbackRaw);

    const { items, hasMore } = await finalizePaged(rowsFallback);

    return res.json({
      total: null,
      items,
      page,
      limit,
      hasMore,
      smart,
      appliedFilters: {
        category: null,
        color: null,
        material: null,
        technique: null,
        styleTag: null,
        occasionTag: null,
        availability: null,
        acceptsCustom: false,
        leadTimeMax: null,
        priceMin: !Number.isNaN(minPrice) ? minPrice : null,
        priceMax: !Number.isNaN(maxPrice) ? maxPrice : null,
        fallback: "generic_after_zero_results",
      },
    });
  } catch (e) {
    console.error("ERROR /api/public/product-cards", e);
    next(e);
  }
});

/* -----------------------------------------
   RECOMANDĂRI / POPULARE / NOUTĂȚI
------------------------------------------*/
router.get("/products/recommended", async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
res.set("Pragma", "no-cache");
res.set("Expires", "0");

    const baseWhere = {
      isActive: true,
      isHidden: false,
      moderationStatus: "APPROVED",
      service: {
        is: {
          isActive: true,
          status: "ACTIVE",
          ...marketplaceEligibleClause(),
          vendor: { is: { isActive: true } },
          type: { is: { code: "products" } },
        },
      },
    };

  async function mapWithPromos(rows) {
  const sorted =
    sortPromotedFirst(rows);

  let promotedProducts =
    sorted;

  try {
    promotedProducts =
      await applyPromotionsToProducts(
        sorted
      );
  } catch (promotionError) {
    console.error(
      "[public recommended] promotion pricing failed:",
      promotionError
    );
  }

  return promotedProducts.map(
    (product) =>
      mapPublicProduct(product)
  );
}

    const latestRaw = await prisma.product.findMany({
      relationLoadStrategy: "join", // vezi nota de la primul findMany cu baseProductSelect
      where: baseWhere,
      take: 12,
      orderBy: { createdAt: "desc" },
      select: baseProductSelect,
    });

    const since = new Date();
    since.setDate(since.getDate() - 30);

    const popularAgg = await prisma.visitor.groupBy({
      by: ["productId"],
      where: { productId: { not: null }, createdAt: { gte: since } },
      _count: { productId: true },
      orderBy: { _count: { productId: "desc" } },
      take: 12,
    });

    const popularIds = popularAgg.map((a) => a.productId).filter(Boolean);

    const popularRaw = popularIds.length
      ? await prisma.product.findMany({
          relationLoadStrategy: "join", // vezi nota de la primul findMany cu baseProductSelect
          where: { ...baseWhere, id: { in: popularIds.map(String) } },
          select: baseProductSelect,
        })
      : [];

    const recommendedRaw = await prisma.product.findMany({
      relationLoadStrategy: "join", // vezi nota de la primul findMany cu baseProductSelect
      where: baseWhere,
      take: 12,
      orderBy: [{ Favorite: { _count: "desc" } }, { createdAt: "desc" }],
      select: baseProductSelect,
    });

    const [latest, popular, recommended] = await Promise.all([
      mapWithPromos(latestRaw),
      mapWithPromos(popularRaw),
      mapWithPromos(recommendedRaw),
    ]);

    res.json({ latest, popular, recommended });
  } catch (e) {
    next(e);
  }
});

/* -----------------------------------------
   AUTOCOMPLETE / SUGESTII
------------------------------------------*/
router.get("/products/suggest", async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
res.set("Pragma", "no-cache");
res.set("Expires", "0");

    let qRaw = req.query.q;
    if (Array.isArray(qRaw)) qRaw = qRaw[0];
    const q = (qRaw || "").toString().trim();

    const cacheKey = q.toLowerCase();
    const cached = getCache(SUGGEST_CACHE, cacheKey);
    if (cached) {
      return res.json(cached);
    }

    if (!q) {
      const emptyPayload = {
        products: [],
        categories: [],
        smart: {
          original: "",
          normalized: "",
          tokens: [],
          inferredCategory: null,
          inferredColor: null,
          inferredColors: [],
          inferredOccasionTag: null,
          inferredMaterial: null,
          inferredTechnique: null,
          inferredStyleTags: [],
          mustTextTokens: [],
          looseTextTokens: [],
        },
      };
      setCache(SUGGEST_CACHE, cacheKey, emptyPayload, SUGGEST_CACHE_TTL_MS);
      return res.json(emptyPayload);
    }

    const smart = smartSearchFromQueryBackend(q);

    const baseTokens =
      (smart.mustTextTokens?.length
        ? smart.mustTextTokens
        : smart.looseTextTokens?.length
        ? smart.looseTextTokens
        : q.split(/\s+/).filter(Boolean)
      ).map((t) => normalizeSimple(t));

    const mainToken = baseTokens[0] || normalizeSimple(q);

    const products = await prisma.product.findMany({
      where: {
  isActive: true,
  isHidden: false,
  moderationStatus: "APPROVED",
  title: { contains: mainToken, mode: "insensitive" },
        service: {
          is: {
            isActive: true,
            status: "ACTIVE",
            ...marketplaceEligibleClause(),
            vendor: { is: { isActive: true } },
            type: { is: { code: "products" } },
          },
        },
      },
      take: 6,
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        title: true,
        images: true,
        priceCents: true,
        currency: true,
        category: true,
        color: true,
        // QUOTE_ONLY: sugestiile afișează „De la X” (priceCents = preț orientativ)
        orderMode: true,
      },
    });

    const qNorm = normalizeSimple(q);

    const categories = CATEGORIES_DETAILED.filter((c) => {
      const labelNorm = normalizeSimple(c.label || "");
      const keyNorm = normalizeSimple(c.key || "");
      return labelNorm.includes(qNorm) || keyNorm.includes(qNorm);
    })
      .slice(0, 6)
      .map((c) => ({ key: c.key, label: c.label, group: c.group || null }));

    const payload = { products, categories, smart };
    setCache(SUGGEST_CACHE, cacheKey, payload, SUGGEST_CACHE_TTL_MS);

    return res.json(payload);
  } catch (e) {
    console.error("ERROR /api/public/products/suggest", e);
    next(e);
  }
});

router.get("/collections/:slug", async (req, res, next) => {
  try {
    const slug = String(req.params.slug || "").trim().toLowerCase();

    const page = Math.max(1, parseInt(req.query.page || "1", 10));
    const limit = Math.min(
      60,
      Math.max(1, parseInt(req.query.limit || "24", 10))
    );
    const skip = (page - 1) * limit;

    if (!slug) {
      return res.status(400).json({ error: "invalid_slug" });
    }

    const collection = await prisma.collection.findUnique({
      // Pin explicit pe "query" - `items` e 1:N nepaginat; nu există
      // nicio colecție cu date reale în DEV ca să testez A/B, deci nu
      // presupun - rămâne pe strategia curentă până se poate testa.
      relationLoadStrategy: "query",
      where: { slug },
      include: {
        items: {
          include: {
            product: {
              select: baseProductSelect,
            },
          },
          orderBy: [
            { pinned: "desc" },
            { position: "asc" },
            { createdAt: "desc" },
          ],
        },
      },
    });

    if (!collection || !collection.isActive) {
      return res.status(404).json({ error: "collection_not_found" });
    }

    const excludedIds = collection.items
      .filter((item) => item.excluded)
      .map((item) => item.productId);

    const pinnedProducts =
      page === 1
        ? collection.items
            .filter((item) => item.pinned && !item.excluded && item.product)
            .map((item) => item.product)
            .filter(isPublicProduct)
        : [];

    const pinnedIds = pinnedProducts.map((p) => p.id);

    const autoProductsRaw = await prisma.product.findMany({
      where: buildCollectionWhereFromRules(collection.rules || {}, [
        ...excludedIds,
        ...pinnedIds,
      ]),
      select: baseProductSelect,
      orderBy: buildOrderBy(collection.sort || "new"),
      skip,
      take: limit + 1,
    });

    const autoProducts = sortPromotedFirst(autoProductsRaw);

    const merged = [...pinnedProducts, ...autoProducts];
    const uniqueProducts = uniqueById(merged);

    const hasMore = autoProductsRaw.length > limit;
    const sliced = uniqueProducts.slice(0, limit);

    /*
     * Nu cumulăm reducerile: folosim motorul comun de pricing
     * (Collection / Product of the Day / Artisan of the Week /
     * Campaign) în loc să aplicăm doar reducerea acestei colecții.
     * Un produs poate avea o reducere mai mare din altă sursă.
     */
    let promotedSliced = sliced;

    try {
      promotedSliced = await applyPromotionsToProducts(sliced);
    } catch (promotionError) {
      console.error(
        "[public collections] promotion pricing failed:",
        promotionError
      );
    }

    res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
res.set("Pragma", "no-cache");
res.set("Expires", "0");

    return res.json({
      collection: {
        id: collection.id,
        slug: collection.slug,
        title: collection.title,
        subtitle: collection.subtitle || "",
        description: collection.description || "",
        seoTitle: collection.seoTitle || collection.title,
        seoDescription: collection.seoDescription || collection.subtitle || "",
        heroImage: collection.heroImage || "",

        promoEnabled: !!collection.promoEnabled,
        promoPercent: collection.promoPercent || null,
        promoLabel: collection.promoLabel || "",
        promoFundingSource:
          collection.promoFundingSource || "PLATFORM_COMMISSION",
        promoStartsAt: collection.promoStartsAt || null,
        promoEndsAt: collection.promoEndsAt || null,
      },
      items: promotedSliced.map((product) =>
        mapPublicProduct(product)
      ),
      page,
      limit,
      hasMore,
    });
  } catch (e) {
    console.error("GET /api/public/collections/:slug error:", e);
    next(e);
  }
});

function isPublicProduct(p) {
  // produsele fixate manual trec prin aceeași regulă ca restul (magazin activ, eligibil marketplace)
  return Boolean(isMarketplaceProduct(p, { type: null }) && p?.service?.profile && p?.service?.vendor);
}

function uniqueById(products = []) {
  const map = new Map();

  for (const product of products) {
    if (product?.id) map.set(product.id, product);
  }

  return Array.from(map.values());
}

router.get("/products/feed", async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.set("Pragma", "no-cache");
    res.set("Expires", "0");

    const page = Math.max(1, parseInt(req.query.page || "1", 10));
    const limit = Math.min(30, Math.max(1, parseInt(req.query.limit || "8", 10)));
    const skip = (page - 1) * limit;
    const takePlus = limit + 1;

    const viewerId = getViewerId(req);

    const rows = await prisma.product.findMany({
      where: {
        isActive: true,
        isHidden: false,
        moderationStatus: "APPROVED",
        service: {
          is: {
            isActive: true,
            status: "ACTIVE",
            ...marketplaceEligibleClause(),
            vendor: { is: { isActive: true } },
            type: { is: { code: "products" } },
          },
        },
      },
      skip,
      take: takePlus,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: baseProductSelect,
    });

    const hasMore =
  rows.length > limit;

const slice =
  hasMore
    ? rows.slice(0, limit)
    : rows;

let promotedSlice =
  slice;

try {
  promotedSlice =
    await applyPromotionsToProducts(
      slice
    );
} catch (promotionError) {
  console.error(
    "[public products feed] promotion pricing failed:",
    promotionError
  );
}

let favoriteIds =
  new Set();

if (
  viewerId &&
  slice.length
) {
  const ids =
    slice.map(
      (product) =>
        product.id
    );

  const favorites =
    await prisma.favorite.findMany({
      where: {
        userId:
          viewerId,

        productId: {
          in: ids,
        },
      },

      select: {
        productId:
          true,
      },
    });

  favoriteIds =
    new Set(
      favorites.map(
        (favorite) =>
          favorite.productId
      )
    );
}

const items =
  promotedSlice.map(
    (product) =>
      mapPublicProduct(
        product,
        {
          favorited:
            favoriteIds.has(
              product.id
            ),
        }
      )
  );

    res.json({
      items,
      page,
      limit,
      hasMore,
    });
  } catch (e) {
    console.error("ERROR /api/public/products/feed", e);
    next(e);
  }
});

router.post("/products/:id/favorite", async (req, res, next) => {
  try {
    const userId = getViewerId(req);
    const productId = String(req.params.id || "").trim();

    if (!userId) {
      return res.status(401).json({
        error: "AUTH_REQUIRED",
        message: "Trebuie să fii autentificat pentru a salva produsul la favorite.",
      });
    }

    const product = await prisma.product.findFirst({
      where: {
        id: productId,
        isActive: true,
        isHidden: false,
        moderationStatus: "APPROVED",
        // favorite noi doar pentru produsele vizibile în marketplace
        service: { is: marketplaceServiceWhere({ type: null }) },
      },
      select: {
  id: true,
  service: {
    select: {
      vendor: {
        select: {
          userId: true,
        },
      },
    },
  },
},
    });

    if (!product) {
      return res.status(404).json({ error: "PRODUCT_NOT_FOUND" });
    }

    const ownerUserId = product?.service?.vendor?.userId;

if (ownerUserId && ownerUserId === userId) {
  return res.status(403).json({
    error: "CANNOT_FAVORITE_OWN_PRODUCT",
    message: "Nu poți adăuga propriul produs la favorite.",
  });
}

    const existing = await prisma.favorite.findUnique({
      where: {
        userId_productId: {
          userId,
          productId,
        },
      },
    });

    let favorited = false;

    if (existing) {
      await prisma.favorite.delete({
        where: {
          userId_productId: {
            userId,
            productId,
          },
        },
      });
    } else {
      await prisma.favorite.create({
        data: {
          userId,
          productId,
        },
      });

      favorited = true;
    }

    const favoriteCount = await prisma.favorite.count({
      where: { productId },
    });

  if (favorited) {
  await prisma.product.update({
    where: { id: productId },
    data: {
      popularityScore: {
        increment: 3,
      },
    },
  });
}

    res.json({
      ok: true,
      favorited,
      favoriteCount,
    });
  } catch (e) {
    console.error("ERROR /api/public/products/:id/favorite", e);
    next(e);
  }
});

/* -----------------------------------------
   DETALII PRODUS
------------------------------------------*/
router.get(
  "/products/:id",
  async (req, res, next) => {
    try {
      const id = String(
        req.params.id || ""
      ).trim();

      if (!id) {
        return res.status(400).json({
          error: "invalid_id",
        });
      }

      const p =
        await prisma.product.findFirst({
          // Toate relațiile din select-ul de mai jos sunt 1:1/
          // belongs-to (ProductRatingStats, service, service.profile,
          // service.vendor, service.vendor.billing) - niciuna nu e
          // one-to-many, deci join-ul nu multiplică rânduri. Fără
          // asta, Prisma rulează 6 query-uri secvențiale (unul per
          // relație) în loc de 1 singur query cu JOIN-uri - măsurat
          // ~780ms vs ~150ms pe DEV, shape identic.
          relationLoadStrategy: "join",

          where: {
            id,
            isActive: true,
            isHidden: false,
            moderationStatus:
              "APPROVED",

            service: {
              is: {
                isActive: true,
                status: "ACTIVE",
                ...marketplaceEligibleClause(),

                vendor: {
                  is: {
                    isActive: true,
                  },
                },

                type: {
                  is: {
                    code: "products",
                  },
                },
              },
            },
          },

        select: {
  id: true,
  title: true,
  description: true,
  priceCents: true,
  currency: true,
  images: true,
  videoUrl: true,
  videoMuted: true,
  category: true,
  color: true,
  colorVariants: true,

  orderMode: true,
  availability: true,
  leadTimeDays: true,
  readyQty: true,
  nextShipDate: true,
  acceptsCustom: true,

  optionsSchema: true,
  customSchema: true,
  repeatedGroups: true,
  quoteSchema: true,

  materialMain: true,
  technique: true,
  styleTags: true,
  occasionTags: true,
  dimensions: true,
  careInstructions: true,
  specialNotes: true,

            materialMain: true,
            technique: true,
            styleTags: true,
            occasionTags: true,
            dimensions: true,
            careInstructions: true,
            specialNotes: true,

            createdAt: true,
            updatedAt: true,

            // GPSR - transformate mai jos în `gpsr` (nu se trimit brute)
            ...GPSR_PRODUCT_SELECT,

            ProductRatingStats: {
              select: {
                avg: true,
                c1: true,
                c2: true,
                c3: true,
                c4: true,
                c5: true,
              },
            },

            service: {
              select: {
                id: true,
                vendorId: true,
                isActive: true,
                status: true,

                profile: {
                  select: {
                    displayName: true,
                    slug: true,
                    logoUrl: true,
                    city: true,
                  },
                },

                vendor: {
                  select: {
                    id: true,
                    userId: true,
                    displayName: true,
                    logoUrl: true,
                    city: true,
                    isActive: true,

                    // sursa centrală GPSR („Eu sunt producătorul”)
                    ...VENDOR_GPSR_SELECT,

                    billing: {
                      select: {
                        tvaActive: true,
                        vatRate: true,
                        vatStatus: true,
                        traderStatus: true,
                      },
                    },
                  },
                },
              },
            },
          },
        });

      if (!p) {
        return res.status(404).json({
          error: "not_found",
        });
      }

      const ratingStats =
        p.ProductRatingStats;

      const reviewCount =
        (ratingStats?.c1 || 0) +
        (ratingStats?.c2 || 0) +
        (ratingStats?.c3 || 0) +
        (ratingStats?.c4 || 0) +
        (ratingStats?.c5 || 0);

      const averageRating =
        ratingStats
          ? Number(ratingStats.avg)
          : 0;

      const storeName =
        p?.service?.profile
          ?.displayName ||
        p?.service?.vendor
          ?.displayName ||
        "Magazin";

      const storeSlug =
        p?.service?.profile?.slug ||
        null;

      /*
       * Reducerea de campanie e una dintre cele 4 surse comparate
       * de motorul comun (Collection / Product of the Day /
       * Artisan of the Week / Campaign) - trebuie luată în calcul
       * și aici, nu doar la coș/checkout, altfel un vizitator
       * care intră prin /c/:slug vede reducerea de campanie pe
       * cardul campaniei dar NU și pe pagina produsului.
       *
       * Tokenul din query e doar un HINT - revalidăm mereu
       * campania fresh din DB (isActive/expirare/vendor activ)
       * prin resolveVendorCampaignAttributions, la fel ca la
       * coș/checkout.
       */
      const vendorId =
        p?.service?.vendor?.id ||
        null;

      const campaignAttributionQuery =
        parseCampaignAttributionQuery(
          req.query?.campaignAttribution
        );

      /*
       * Cele 3 surse de promoție (campanie vendor, colecție,
       * feature de homepage) interoghează tabele diferite și NU
       * depind una de cealaltă la nivel de query - doar alegerea
       * câștigătorului (chooseBestPromotion, mai jos) are nevoie
       * de toate 3 rezultatele simultan. Rulate în paralel în loc
       * de secvențial (înainte: atribuire → apoi pricing).
       * getActiveCollectionPromotionsForProducts/
       * getActiveHomepagePromotionsForProducts/chooseBestPromotion/
       * calculateProductPromotionPricing sunt exact funcțiile
       * folosite intern de getPromotionPricingForProduct - aceleași
       * intrări, același rezultat, doar reordonate.
       */
      const [
        campaignAttributionsByVendorId,
        collectionPromotions,
        homepagePromotions,
      ] = await Promise.all([
        vendorId
          ? resolveVendorCampaignAttributions({
              vendorIds: [vendorId],
              campaignSlugs: req.query?.campaignSlugs,
              // TRANZIȚIE - DE ELIMINAT: tokenuri din bundle-uri vechi
              tokensByVendorId: campaignAttributionQuery,
            })
          : Promise.resolve(new Map()),
        getActiveCollectionPromotionsForProducts([p]),
        getActiveHomepagePromotionsForProducts([p]),
      ]);

      // + reducerea colecțiilor proprii (VendorCollection, finanțată de vendor)
      const campaignPromotionsByProductId =
        withOwnCollectionPromotions(
          buildCampaignPromotionsByProductId(
            [p],
            campaignAttributionsByVendorId
          ),
          [p],
          vendorId
            ? await resolveOwnCollectionAttributions({
                vendorIds: [vendorId],
                vendorCollectionSlugs: req.query?.vendorCollectionSlugs,
                campaignSlugs: req.query?.campaignSlugs,
              })
            : new Map()
        );

      const winningPromotion = chooseBestPromotion([
        collectionPromotions.get(p.id) || null,
        homepagePromotions.get(p.id) || null,
        campaignPromotionsByProductId.get(p.id) || null,
      ]);

      const promotionPricing = calculateProductPromotionPricing(
        p,
        winningPromotion
      );

const unitPrice =
  promotionPricing.finalPriceCents != null
    ? promotionPricing.finalPriceCents / 100
    : 0;

      const orderMode = String(
        p.orderMode || "DIRECT"
      ).toUpperCase();

      const availability = String(
        p.availability || ""
      ).toUpperCase();

      const readyQty =
        p.readyQty === null ||
        p.readyQty === undefined
          ? null
          : Number(p.readyQty);

      const hasReadyStock =
        readyQty === null ||
        (
          Number.isFinite(
            readyQty
          ) &&
          readyQty > 0
        );

      const canBuyDirect =
        orderMode === "DIRECT" &&
        availability === "READY" &&
        hasReadyStock;

      const isAvailable =
        orderMode === "DIRECT"
          ? canBuyDirect
          : availability !==
            "SOLD_OUT";

      const availabilityMessage =
        !isAvailable
          ? readyQty !== null &&
            readyQty <= 0
            ? "Produsul este epuizat."
            : "Produsul nu este disponibil momentan."
          : null;

      /*
       * GPSR (Reg. UE 2023/988), art. 19: un singur bloc `gpsr`, calculat
       * din produs (producător extern) sau din sursa centrală a vendorului
       * (isOwnManufacturer). Câmpurile brute nu se trimit separat.
       */
      const gpsr = buildPublicGpsrInfo(p, p?.service?.vendor);

      const {
        ProductRatingStats,
        ...productWithGpsrFields
      } = p;

      const safeProduct = { ...productWithGpsrFields };
      for (const field of GPSR_PRODUCT_FIELDS) delete safeProduct[field];

      if (safeProduct.service?.vendor) {
        const vendorPublic = { ...safeProduct.service.vendor };
        for (const field of Object.keys(VENDOR_GPSR_SELECT)) delete vendorPublic[field];
        safeProduct.service = { ...safeProduct.service, vendor: vendorPublic };
      }

      res.set(
        "Cache-Control",
        "no-store, no-cache, must-revalidate, proxy-revalidate"
      );

      res.set(
        "Pragma",
        "no-cache"
      );

      res.set(
        "Expires",
        "0"
      );

      return res.json({
        ...safeProduct,

        storeName,
        storeSlug,

        gpsr,

        averageRating,
        avgRating:
          averageRating,

        reviewCount,

        service: {
          ...safeProduct.service,

          vendor:
            safeProduct.service
              ?.vendor
              ? {
                  ...safeProduct
                    .service.vendor,

                  billing:
                    mapPublicBilling(
                      safeProduct
                        .service
                        .vendor
                        .billing
                    ),
                }
              : null,
        },

        price:
  unitPrice,

priceCents:
  promotionPricing.finalPriceCents,

finalPriceCents:
  promotionPricing.finalPriceCents,

discountedPriceCents:
  promotionPricing.discountedPriceCents,

originalPriceCents:
  promotionPricing.originalPriceCents,

originalPrice:
  promotionPricing.originalPrice,

hasDiscount:
  promotionPricing.hasDiscount,

discountPercent:
  promotionPricing.discountPercent,

totalDiscountPercent:
  promotionPricing.totalDiscountPercent,

platformDiscountPercent:
  promotionPricing.platformDiscountPercent,

vendorDiscountPercent:
  promotionPricing.vendorDiscountPercent,

hasActiveHomepageDiscount:
  promotionPricing.hasActiveHomepageDiscount,

promoLabel:
  promotionPricing.promoLabel,

promoFundingSource:
  promotionPricing.promoFundingSource,

promoCollectionId:
  promotionPricing.promoCollectionId,

discount:
  promotionPricing.discount,

        orderMode,
        availability,
        canBuyDirect,
        isAvailable,
        availabilityMessage,

        colorVariants:
          Array.isArray(
            safeProduct.colorVariants
          )
            ? safeProduct.colorVariants
            : [],

        styleTags:
          Array.isArray(
            safeProduct.styleTags
          )
            ? safeProduct.styleTags
            : [],

        occasionTags:
          Array.isArray(
            safeProduct.occasionTags
          )
            ? safeProduct.occasionTags
            : [],
      });
    } catch (error) {
      next(error);
    }
  }
);

router.get("/store/:slug/initial", async (req, res, next) => {
  try {
    const slug = String(req.params.slug || "").trim().toLowerCase();
    if (!slug) return res.status(400).json({ error: "invalid_slug" });

    const profile = await prisma.serviceProfile.findUnique({
      where: { slug },
      // join: doar relații 1:1 - testat A/B cu date reale din DEV,
      // rezultat identic, 4->1 query-uri.
      relationLoadStrategy: "join",
      include: {
        service: {
          include: {
            type: true,
            // BUGFIX (audit legal) - billing e nevoie pentru
            // traderStatus (profesionist/neprofesionist), afișat
            // Clientului pe pagina magazinului.
            vendor: { include: { billing: true } },
          },
        },
      },
    });

    if (!profile || profile?.service?.type?.code !== "products") {
      return res.status(404).json({ error: "store_not_found" });
    }

    const svc = profile.service;
    const vendor = svc.vendor;
    // magazin exclusiv independent / în evaluare: inexistent pentru marketplace
    if (!isMarketplaceEligibleStatus(svc)) {
      return res.status(404).json({ error: "store_not_found" });
    }
    const isActive = svc.status === "ACTIVE" && svc.isActive && vendor.isActive;

    const shop = {
      _id: svc.id,
      id: svc.id,
      serviceId: svc.id,
      vendorId: vendor.id,
      userId: vendor.userId,
      slug: profile.slug,
      shopName: profile.displayName || vendor.displayName || "Magazin",
      shortDescription:
        profile.shortDescription ||
        profile.tagline ||
        shortText(profile.about || vendor.about || "", 160),
      brandStory: profile.about || null,
      city: profile.city || vendor.city || "",
      country: "",
      // adresa de RETUR (ServiceProfile.address) NU se expune public - lib/publicVendorData.js
      coverImageUrl: profile.coverUrl || "",
      profileImageUrl: profile.logoUrl || "",
      tags: [],
      // phone/email/website NU se expun public (lib/publicStoreContact.js)
      status: isActive ? "active" : "inactive",
      onboardingStep: isActive ? 3 : 1,
      updatedAt: profile.updatedAt,
      delivery: Array.isArray(profile.delivery) ? profile.delivery : [],

      // BUGFIX (audit legal, TOS v2 §26.1e / Vendor Terms v2 §3.6) -
      // declarație profesionist/comerciant vs. neprofesionist,
      // afișată Clientului înainte de plasarea Comenzii.
      traderStatus: vendor.billing?.traderStatus || null,
      traderStatusLabel:
        vendor.billing?.traderStatus === "NON_PROFESSIONAL"
          ? "Neprofesionist (persoană fizică, în afara unei activități comerciale)"
          : vendor.billing?.traderStatus === "PROFESSIONAL"
          ? "Profesionist/comerciant"
          : null,
    };

    const productsRaw = await prisma.product.findMany({
      where: {
        serviceId: profile.serviceId,
        isActive: true,
        isHidden: false,
        moderationStatus: "APPROVED",
      },
      orderBy: { createdAt: "desc" },
      take: 24,
      select: baseProductSelect,
    });

    let promotedProducts =
  productsRaw;

try {
  promotedProducts =
    await applyPromotionsToProducts(
      productsRaw
    );
} catch (promotionError) {
  console.error(
    "[public store initial] promotion pricing failed:",
    promotionError
  );
}

const products =
  promotedProducts.map(
    (product) =>
      mapPublicProduct(
        product
      )
  );
    res.set("Cache-Control", "public, max-age=0, must-revalidate");
    res.json({ shop, products });
  } catch (e) {
    next(e);
  }
});

/* -----------------------------------------
   STORE PROFILE + PRODUCTS + REVIEWS
------------------------------------------*/
router.get("/store/:slug", async (req, res) => {
  const slug = String(req.params.slug || "").trim().toLowerCase();
  if (!slug) return res.status(400).json({ error: "invalid_slug" });

  const profile = await prisma.serviceProfile.findUnique({
    where: { slug },
    // join: doar relații 1:1 - testat A/B cu date reale din DEV,
    // rezultat identic, 4->1 query-uri.
    relationLoadStrategy: "join",
    include: { service: { include: { type: true, vendor: true } } },
  });

  if (!profile || profile?.service?.type?.code !== "products") {
    return res.status(404).json({ error: "store_not_found" });
  }

  const svc = profile.service;
  const vendor = svc.vendor;
  // regula unică (lib/marketplaceVisibility.js): activ, ACTIVE, furnizor activ, eligibil marketplace
  const isActive = isMarketplaceService(svc);

  /*
   * FIX (audit 2026-09-16, data leak vendor șters) - condiția
   * `isActive` de mai sus (service.status===ACTIVE && service.isActive
   * && vendor.isActive) e deja calculată, deja folosită de rutele
   * "surori" din acest fișier (/products/:id) și de /store/:slug din
   * publicStoreRoutes.js, ambele deja corecte - doar AICI nu era
   * folosită să blocheze răspunsul, ci doar să populeze un câmp
   * `status` informativ. Înainte de acest fix, un vendor cu
   * isActive=false (sau service dezactivat/nepublicat) tot primea 200
   * cu profilul complet (nume, descriere, adresă, telefon, imagini).
   * Acum: magazin inactiv = magazin inexistent, IDENTIC cu "slug
   * greșit" - niciun câmp din ServiceProfile nu mai ajunge în răspuns.
   *
   * NU verificăm separat user.locked/status aici - vendor.isActive e
   * deja flip-uit pe false de tranzacția de soft-delete
   * (vendorSettingRoutes.js), deci e suficient și evită o interogare
   * suplimentară fără rost.
   */
  if (!isActive) {
    return res.status(404).json({ error: "store_not_found" });
  }

  res.json({
    _id: svc.id,
    id: svc.id,
    serviceId: svc.id,
    vendorId: vendor.id,
    userId: vendor.userId,
    slug: profile.slug,
    shopName: profile.displayName || vendor.displayName || "Magazin",
    shortDescription:
      profile.shortDescription ||
      profile.tagline ||
      shortText(profile.about || vendor.about || "", 160),
    brandStory: profile.about || null,
    city: profile.city || vendor.city || "",
    country: "",
    // adresa de RETUR (ServiceProfile.address) NU se expune public - lib/publicVendorData.js
    coverImageUrl: profile.coverUrl || "",
    profileImageUrl: profile.logoUrl || "",
    tags: [],
    // phone/email/website NU se expun public (lib/publicStoreContact.js)
    status: isActive ? "active" : "inactive",
    onboardingStep: isActive ? 3 : 1,
    updatedAt: profile.updatedAt,
    delivery: Array.isArray(profile.delivery) ? profile.delivery : [],
  });
});

/* Categoriile individuale vizibile ale magazinului (pagina din marketplace). Basic => [] (aspect standard). */
router.get("/store/:slug/store-categories", async (req, res) => {
  try {
    const slug = String(req.params.slug || "").trim().toLowerCase();
    const profile = slug
      ? await prisma.serviceProfile.findUnique({
          where: { slug },
          include: { service: { include: { type: true, vendor: true } } },
        })
      : null;
    if (!profile || profile.service?.type?.code !== "products" || !isMarketplaceService(profile.service, { type: null })) {
      return res.status(404).json({ error: "store_not_found" });
    }
    const items = await listPublicStoreCategories({ serviceId: profile.serviceId, vendorId: profile.service.vendorId });
    res.set("Cache-Control", "no-store");
    return res.json({ items });
  } catch (error) {
    console.error("GET /api/public/store/:slug/store-categories error:", error?.message || error);
    return res.status(500).json({ error: "internal_error" });
  }
});

router.get(
  "/store/:slug/products",
  async (req, res) => {
    try {
      const slug = String(
        req.params.slug || ""
      )
        .trim()
        .toLowerCase();

      if (!slug) {
        return res.status(400).json({
          error: "invalid_slug",
        });
      }

      const take = Math.min(
        12,
        Math.max(
          1,
          parseInt(
            String(
              req.query.take || "12"
            ),
            10
          )
        )
      );

      const profile =
        await prisma.serviceProfile.findUnique(
          {
            where: {
              slug,
            },

            // join: doar relații 1:1 - testat A/B cu date
            // reale din DEV, rezultat identic, 4->1 query-uri.
            relationLoadStrategy: "join",

            include: {
              service: {
                include: {
                  type: true,
                  vendor: true,
                },
              },
            },
          }
        );

      if (
        !profile ||
        profile?.service?.type
          ?.code !== "products"
      ) {
        return res.status(404).json({
          error:
            "store_not_found",
        });
      }

      /*
       * FIX (audit 2026-09-16, aceeași clasă de bug ca /store/:slug
       * de mai sus) - fără acest guard, endpoint-ul se baza STRICT pe
       * flag-urile per-produs (isActive/isHidden), fără o verificare
       * proprie de vendor.isActive - defense-in-depth, consistent cu
       * restul rutelor publice din acest fișier.
       */
      if (
        !isMarketplaceService(profile.service, { type: null })
      ) {
        return res.status(404).json({
          error:
            "store_not_found",
        });
      }

      // filtru pe o categorie individuală a magazinului (?category=<slug>): doar cu abonament plătit;
      // pe Basic / fără migrație se ignoră (aspectul standard)
      const storeCategoryWhere = req.query.category
        ? await publicStoreCategoryProductWhere({
            serviceId: profile.serviceId,
            vendorId: profile.service.vendorId,
            slug: req.query.category,
          }).catch(() => null)
        : null;

      const items =
        await prisma.product.findMany({
          where: {
            serviceId:
              profile.serviceId,

            isActive: true,
            isHidden: false,

            moderationStatus:
              "APPROVED",
            ...(storeCategoryWhere || {}),
          },

          orderBy: {
            createdAt: "desc",
          },

          take,

          select:
            baseProductSelect,
        });

      /*
       * Nu cumulăm reducerile: folosim motorul comun de pricing
       * (Collection / Product of the Day / Artisan of the Week /
       * Campaign), nu doar reducerea de colecție.
       */
      let promotedItems = items;

      try {
        promotedItems = await applyPromotionsToProducts(items);
      } catch (promotionError) {
        console.error(
          "[public store products] promotion pricing failed:",
          promotionError
        );
      }

      const products = promotedItems.map((product) =>
        mapPublicProduct(product)
      );

      res.set(
        "Cache-Control",
        "no-store, no-cache, must-revalidate, proxy-revalidate"
      );

      res.set(
        "Pragma",
        "no-cache"
      );

      res.set(
        "Expires",
        "0"
      );

      return res.json(
        products
      );
    } catch (error) {
      console.error(
        "GET /api/public/store/:slug/products error:",
        error
      );

      return res.status(500).json({
        error: "server_error",
      });
    }
  }
);

router.get("/store/:slug/reviews", async (req, res, next) => {
  try {
    const slug = String(req.params.slug || "").trim().toLowerCase();
    if (!slug) return res.status(400).json({ error: "invalid_slug" });

    const profile = await prisma.serviceProfile.findUnique({
      where: { slug },
      // join: doar relații 1:1 - testat A/B cu date reale din DEV,
      // rezultat identic, 4->1 query-uri.
      relationLoadStrategy: "join",
      include: { service: { include: { type: true, vendor: true } } },
    });

    if (!profile || profile?.service?.type?.code !== "products" || !isMarketplaceEligibleStatus(profile.service)) {
      return res.status(404).json({ error: "store_not_found" });
    }

    const vendorId = profile.service.vendor.id;

    const sort = String(req.query.sort || "relevant").toLowerCase();
    const skip = Math.max(0, parseInt(String(req.query.skip || "0"), 10));
    const take = Math.min(50, Math.max(1, parseInt(String(req.query.take || "20"), 10)));

    const verifiedOnly = String(req.query.verified || "") === "1";
    const star = parseInt(String(req.query.star || "0"), 10);

    const whereBase = { vendorId, status: "APPROVED" };
    const whereList = { ...whereBase };

    if (verifiedOnly) whereList.verified = true;
    if (!Number.isNaN(star) && star >= 1 && star <= 5) whereList.rating = star;

    let orderBy = { createdAt: "desc" };
    switch (sort) {
      case "recent":
        orderBy = { createdAt: "desc" };
        break;
      case "rating_desc":
        orderBy = [{ rating: "desc" }, { createdAt: "desc" }];
        break;
      case "rating_asc":
        orderBy = [{ rating: "asc" }, { createdAt: "desc" }];
        break;
      case "relevant":
      default:
        orderBy = { createdAt: "desc" };
        break;
    }

    const [total, rows, grouped] = await Promise.all([
      prisma.storeReview.count({ where: whereList }),
      prisma.storeReview.findMany({
        // Pin explicit pe "query" - `helpful` e 1:N nepaginat
        // (fetched integral doar pentru .length); nu există recenzii
        // reale în DEV ca să testez A/B, deci nu presupun.
        relationLoadStrategy: "query",
        where: whereList,
        skip,
        take,
        orderBy,
        include: { user: true, reply: true, helpful: true },
      }),
      prisma.storeReview.groupBy({
        by: ["rating"],
        where: whereBase,
        _count: { rating: true },
      }),
    ]);

    const stats = { c1: 0, c2: 0, c3: 0, c4: 0, c5: 0, avg: 0 };
    let sum = 0;
    let totalApproved = 0;

    for (const row of grouped) {
      const r = row.rating;
      const count = row._count.rating;
      if (r >= 1 && r <= 5) {
        stats["c" + r] = count;
        sum += r * count;
        totalApproved += count;
      }
    }
    if (totalApproved > 0) stats.avg = sum / totalApproved;

    const items = rows.map((r) => ({
      id: r.id,
      rating: r.rating,
      comment: r.comment,
      createdAt: r.createdAt,
      verified: r.verified,
      helpfulCount: r.helpful?.length || 0,
      userId: r.userId,
      userName: r.user?.firstName || r.user?.name || "Utilizator",
      userAvatar: r.user?.avatarUrl || null,
      reply: r.reply ? { id: r.reply.id, text: r.reply.text, createdAt: r.reply.createdAt } : null,
    }));

    res.json({ total, items, stats });
  } catch (e) {
    console.error("ERROR /api/public/store/:slug/reviews", e);
    next(e);
  }
});

router.get("/store/:slug/reviews/average", async (req, res, next) => {
  try {
    const slug = String(req.params.slug || "").trim().toLowerCase();
    if (!slug) return res.status(400).json({ error: "invalid_slug" });

    const profile = await prisma.serviceProfile.findUnique({
      where: { slug },
      // join: doar relații 1:1 - testat A/B cu date reale din DEV,
      // rezultat identic, 4->1 query-uri.
      relationLoadStrategy: "join",
      include: { service: { include: { type: true, vendor: true } } },
    });

    if (!profile || profile?.service?.type?.code !== "products" || !isMarketplaceEligibleStatus(profile.service)) {
      return res.status(404).json({ error: "store_not_found" });
    }

    const vendorId = profile.service.vendor.id;

    const grouped = await prisma.storeReview.groupBy({
      by: ["rating"],
      where: { vendorId, status: "APPROVED" },
      _count: { rating: true },
    });

    let sum = 0;
    let total = 0;
    for (const row of grouped) {
      sum += row.rating * row._count.rating;
      total += row._count.rating;
    }

    const average = total > 0 ? sum / total : 0;
    res.json({ average, count: total });
  } catch (e) {
    console.error("ERROR /api/public/store/:slug/reviews/average", e);
    next(e);
  }
});

export default router;