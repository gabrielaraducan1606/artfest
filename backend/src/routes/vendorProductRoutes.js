import { ProductLimitError, assertProductCreationAllowed, productLimitErrorBody, resolveProductLimit, productLimitState } from "../services/productLimits.js";
import { marketplaceCategoryRequired } from "../lib/marketplaceVisibility.js";
import crypto from "node:crypto";
import { Router } from "express";
import { prisma } from "../db.js";
import { authRequired, enforceTokenVersion } from "../api/auth.js";
import { vendorAccessRequired } from "../middleware/vendorAccessRequired.js";
import {
  CATEGORY_SET,
  additionalCategoryKeys,
  normalizeAdditionalCategories,
  planAdditionalCategoriesWrite,
  productCategoryWhere,
} from "../constants/categories.js";
import { COLOR_SET } from "../constants/colors.js";
import { getActivePlanForVendor } from "../services/effectivePlan.js";
import {
  applyPromotionsToProducts,
} from "../services/productPromotionPrice.js";
import {
  pickGpsrPatchFromBody,
  validateGpsrConsistency,
  isGpsrComplete,
  getGpsrMissingFields,
  GPSR_PRODUCT_FIELDS,
  VENDOR_GPSR_SELECT,
} from "../lib/gpsrCompliance.js";
import {
  hasShippingWeight,
  hasShippingDimensions,
  validateShippingProfile,
} from "../lib/productShipping.js";
import { openai } from "../lib/openai.js";
import {
  enqueueModerationJob,
  kickProductModerationWorker,
  shouldQueueModeration,
} from "../services/productModerationQueue.js";
import {
  IDEMPOTENCY_MESSAGES,
  createIdempotencyActive,
  findCreateRequest,
  hashCreateRequest,
  isCreateRequestConflict,
  readIdempotencyKey,
  recordCreateRequest,
} from "../services/productCreateIdempotency.js";
import { queueFeedTitleRefresh } from "../services/feedTitleService.js";
import { enforceVendorProductImageUrls } from "../lib/productImageUrls.js";
import { productValidationBody } from "../lib/productValidationErrors.js";
import {
  moderateSavedProduct,
  buildVendorModerationReport,
  hasActualContentChange,
  isAdminReviewRequired,
  needsGpsrReevaluation,
  isBlockedOnlyByGpsrDeclaration,
} from "../services/productAiModeration.js";
import {
  buildChangeRequestHistory,
  changeRequestNotificationKey,
  getChangeRequest,
  isAwaitingVendorChanges,
  summarizeChangeRequest,
} from "../services/productChangeRequest.js";
import {
  notifyAdminsProductChangesDone,
  notifyAdminsProductReviewRequested,
} from "../services/notifications.js";
import {
  REVIEW_REQUEST_NOTE_MAX,
  createReviewRequest,
  getReviewRequest,
  HELD_PRIVATE_ERROR,
  isHeldPrivate,
  isProductFullyPrivate,
  isReviewRequestOpen,
  requestsVisibility,
  reviewRequestBlocker,
  summarizeReviewRequest,
  withReviewRequest,
} from "../services/productReviewRequest.js";
import { runPublishAiCheck } from "../services/productPublishAiCheck.js";
import { simulateProductOrder } from "../services/productOrderSimulation.js";
import {
  GUARDED_FIELDS,
  buildContactInfoErrorBody,
  checkPublicFields,
  pickChangedGuardedFields,
} from "../lib/contactInfoGuard.js";
import { scanVendorContactIssues } from "../services/contactInfoAudit.js";
import {
  evaluateGpsrDeclaration,
  gpsrConfirmationErrorBody,
  gpsrFingerprints,
  isGpsrDeclarationRequired,
  hasCurrentGpsrDeclaration,
  parseGpsrConfirmation,
  recordGpsrDeclaration,
} from "../lib/gpsrDeclaration.js";
import { CURRENT_GPSR_NOTICE_VERSION } from "../lib/gpsrNoticeVersions.js";
// diferențele de preț pe valorile variantelor
import {
  carryCombinationOverrides,
  normalizeOptionsSchemaPricing,
} from "../lib/variantPricing.js";
import {
  guardedProductDelete,
  guardedProductUpdate,
  sendFairLockError,
} from "../services/fairProductLock.js";

const router = Router();

/*
 * Câmpurile de conținut care, dacă se schimbă EFECTIV, retrimit produsul
 * la moderare (AI, cu cache - vezi productAiModeration.js). Stocul,
 * disponibilitatea, GPSR, isActive/isHidden nu sunt aici.
 */
const MODERATED_CONTENT_FIELDS = [
  "title",
  "description",
  "priceCents",
  "images",
  "category",
  "color",
  "materialMain",
  "technique",
  "styleTags",
  "occasionTags",
  "dimensions",
  "careInstructions",
  "specialNotes",
  "orderMode",
  "optionsSchema",
  "customSchema",
  "repeatedGroups",
  "quoteSchema",
];

/* ================= Helpers comune ================= */

/*
 * Fostă implementare LOCALĂ a vendorAccessRequired, cu același bug
 * (accepta orice JWT cu role=VENDOR fără verificare de isActive) -
 * eliminată (audit 2026-09-16), reutilizează versiunea întărită din
 * middleware/vendorAccessRequired.js, importată mai sus.
 */

async function getOwnedProductsServiceBySlug(slug, userSub) {
  const profile = await prisma.serviceProfile.findUnique({
    where: { slug },
    include: {
      service: {
        include: {
          type: true,
          vendor: true,
          profile: true,
        },
      },
    },
  });

  if (!profile) return { error: "store_not_found", status: 404 };

  const svc = profile.service;

  if (!svc || svc.type?.code !== "products") {
    return { error: "not_a_products_store", status: 404 };
  }

  if (!svc.vendor || svc.vendor.userId !== userSub) {
    return { error: "forbidden", status: 403 };
  }

  return { service: svc, profile };
}

/*
 * `vendor` = sursa centrală GPSR (Vendor.gpsrManufacturer*) pentru
 * produsele cu isOwnManufacturer = true - implicit p.service.vendor.
 */
function mapProduct(p, vendor = p?.service?.vendor ?? null) {
  const hasNumericValue = (value) =>
    value !== null &&
    value !== undefined &&
    value !== "" &&
    Number.isFinite(Number(value));

  const finalPriceCents =
    hasNumericValue(p?.finalPriceCents)
      ? Number(p.finalPriceCents)
      : hasNumericValue(p?.discountedPriceCents)
        ? Number(p.discountedPriceCents)
        : hasNumericValue(p?.priceCents)
          ? Number(p.priceCents)
          : null;

  const originalPriceCents =
    hasNumericValue(p?.originalPriceCents)
      ? Number(p.originalPriceCents)
      : finalPriceCents;

  const hasDiscount =
    p?.hasDiscount === true &&
    finalPriceCents !== null &&
    originalPriceCents !== null &&
    finalPriceCents < originalPriceCents;

  return {
    id: p.id,
    title: p.title,
    description: p.description || "",

    price:
      finalPriceCents !== null
        ? finalPriceCents / 100
        : null,

    priceCents:
      finalPriceCents,

    originalPrice:
      hasDiscount
        ? originalPriceCents / 100
        : null,

    originalPriceCents:
      hasDiscount
        ? originalPriceCents
        : null,

    finalPrice:
      finalPriceCents !== null
        ? finalPriceCents / 100
        : null,

    finalPriceCents,

    discountedPriceCents:
      finalPriceCents,

    hasDiscount,

    discountPercent:
      hasDiscount
        ? Number(p.discountPercent || 0)
        : 0,

    totalDiscountPercent:
      hasDiscount
        ? Number(p.totalDiscountPercent || 0)
        : 0,

    platformDiscountPercent:
      hasDiscount
        ? Number(p.platformDiscountPercent || 0)
        : 0,

    vendorDiscountPercent:
      hasDiscount
        ? Number(p.vendorDiscountPercent || 0)
        : 0,

    hasActiveHomepageDiscount:
      hasDiscount &&
      p.hasActiveHomepageDiscount === true,

    promoLabel:
      hasDiscount
        ? p.promoLabel || "Reducere"
        : null,

    promoFundingSource:
      hasDiscount
        ? p.promoFundingSource || null
        : null,

    promoCollectionId:
      hasDiscount
        ? p.promoCollectionId || null
        : null,

    discount:
      hasDiscount
        ? p.discount || null
        : null,

    images:
      Array.isArray(p.images)
        ? p.images
        : [],

    videoUrl:
      p.videoUrl || null,

    videoMuted:
      !!p.videoMuted,

    currency:
      p.currency || "RON",

    isActive:
      p.isActive,

    isHidden:
      !!p.isHidden,

    category:
      p.category || null,

    // doar când relația e încărcată - altfel nu raportăm un [] fals
    ...(Array.isArray(p.additionalCategories)
      ? { additionalCategories: additionalCategoryKeys(p) }
      : {}),

    color:
      p.color || null,

    orderMode:
      p.orderMode || "DIRECT",

    optionsSchema:
  Array.isArray(
    p.optionsSchema
  )
    ? p.optionsSchema
    : [],

customSchema:
  Array.isArray(
    p.customSchema
  )
    ? p.customSchema
    : [],

repeatedGroups:
  Array.isArray(
    p.repeatedGroups
  )
    ? p.repeatedGroups
    : [],

quoteSchema:
  Array.isArray(
    p.quoteSchema
  )
    ? p.quoteSchema
    : [],

    availability:
      p.availability
        ? String(p.availability).toUpperCase()
        : null,

    leadTimeDays:
      p.leadTimeDays ?? null,

    readyQty:
      p.readyQty ?? null,

    nextShipDate:
      p.nextShipDate ?? null,

    acceptsCustom:
      !!p.acceptsCustom,

    materialMain:
      p.materialMain || null,

    technique:
      p.technique || null,

    styleTags:
      Array.isArray(p.styleTags)
        ? p.styleTags
        : [],

    occasionTags:
      Array.isArray(p.occasionTags)
        ? p.occasionTags
        : [],

    dimensions:
      p.dimensions || null,

    careInstructions:
      p.careInstructions || null,

    specialNotes:
      p.specialNotes || null,

    moderationStatus:
      p.moderationStatus || "PENDING",

    moderationMessage:
      p.moderationMessage || null,

    // raport moderare AI pentru vendor (doar produse ne-aprobate, fără
    // coduri tehnice) - null pentru produsele aprobate/publice
    moderationReport:
      buildVendorModerationReport(
        p.aiModeration,
        p.moderationStatus,
        p.reviewedByUserId,
        p,
        vendor
      ),

    submittedAt:
      p.submittedAt || null,

    reviewedAt:
      p.reviewedAt || null,

    reviewedByUserId:
      p.reviewedByUserId || null,

    approvedAt:
      p.approvedAt || null,

    createdAt:
      p.createdAt,

    updatedAt:
      p.updatedAt,

    /*
     * GPSR (Regulamentul UE 2023/988) - vezi
     * src/lib/gpsrCompliance.js. Niciun câmp nu e obligatoriu în DB;
     * `gpsrComplete`/`gpsrMissingFields` sunt calculate, nu stocate.
     */
    isOwnManufacturer: p.isOwnManufacturer ?? null,
    manufacturerName: p.manufacturerName || null,
    manufacturerAddress: p.manufacturerAddress || null,
    manufacturerEmail: p.manufacturerEmail || null,
    manufacturerInEU: p.manufacturerInEU ?? null,
    responsiblePersonName: p.responsiblePersonName || null,
    responsiblePersonAddress: p.responsiblePersonAddress || null,
    responsiblePersonEmail: p.responsiblePersonEmail || null,
    safetyWarnings:
      p.safetyWarnings === null || p.safetyWarnings === undefined
        ? null
        : p.safetyWarnings,
    isForChildren: p.isForChildren ?? null,

    gpsrComplete: isGpsrComplete(p, vendor),
    gpsrMissingFields: getGpsrMissingFields(p, vendor),

    // profil logistic (produsul ambalat) - doar pentru proprietar / editor
    shippingWeightGrams: p.shippingWeightGrams ?? null,
    shippingLengthCm: p.shippingLengthCm ?? null,
    shippingWidthCm: p.shippingWidthCm ?? null,
    shippingHeightCm: p.shippingHeightCm ?? null,
    shippingWeightMissing: !hasShippingWeight(p),
    shippingDimensionsComplete: hasShippingDimensions(p),
  };
}

/*
 * Lista PUBLICĂ a magazinului: fără câmpurile GPSR (adrese/emailuri) -
 * secțiunea GPSR apare doar pe pagina produsului (GET /api/public/products/:id).
 */
const PUBLIC_LIST_OMITTED_FIELDS = [
  ...GPSR_PRODUCT_FIELDS,
  "gpsrComplete",
  "gpsrMissingFields",
  // datele logistice nu sunt informații pentru client
  "shippingWeightGrams",
  "shippingLengthCm",
  "shippingWidthCm",
  "shippingHeightCm",
  "shippingWeightMissing",
  "shippingDimensionsComplete",
];

function mapPublicStoreProduct(p) {
  const mapped = mapProduct(p, null);
  for (const field of PUBLIC_LIST_OMITTED_FIELDS) delete mapped[field];
  return mapped;
}

// sursa centrală GPSR a unui vendor (o singură interogare pentru o listă)
async function loadVendorGpsr(vendorId) {
  if (!vendorId) return null;
  return prisma.vendor.findUnique({ where: { id: vendorId }, select: VENDOR_GPSR_SELECT });
}

/*
 * Eroare reală de server: cod de diagnostic (apare și în logurile Render),
 * mesaj în română, fără detalii interne. `error: "server_error"` rămâne
 * pentru clienții vechi.
 */
function sendProductServerError(res, label, error, message) {
  const diagnosticId = `P${Date.now().toString(36).slice(-5)}${crypto.randomBytes(2).toString("hex")}`.toUpperCase();
  console.error(`${label} error [${diagnosticId}]:`, error);
  return res.status(500).json({ error: "server_error", message, diagnosticId });
}

/*
 * Retrimiterea unei creări cu aceeași cheie: răspunde cu produsul deja creat
 * (200) sau 409. Întoarce false dacă cheia nu a fost folosită încă.
 */
async function replayCreateRequest(res, idempotency) {
  const found = await findCreateRequest(prisma, idempotency);
  if (!found) return false;

  if (found.requestHash !== idempotency.requestHash) {
    res.status(409).json({ error: "idempotency_key_reused", message: IDEMPOTENCY_MESSAGES.reused, productId: found.productId || null });
    return true;
  }
  const product = found.productId
    ? await prisma.product.findUnique({ where: { id: found.productId }, include: { additionalCategories: true } })
    : null;
  if (!product) {
    res.status(409).json({ error: "idempotency_product_deleted", message: IDEMPOTENCY_MESSAGES.deleted });
    return true;
  }
  const queued = await prisma.productModerationJob
    .findFirst({ where: { productId: product.id, status: { in: ["QUEUED", "RUNNING"] } }, select: { id: true } })
    .catch(() => null);
  res.status(200).json({
    ...mapProduct(product, await loadVendorGpsr(idempotency.vendorId)),
    additionalCategories: additionalCategoryKeys(product),
    idempotentReplay: true,
    ...(queued ? { moderationQueued: true } : {}),
  });
  return true;
}

function parseBooleanQuery(value) {
  if (value === undefined) return undefined;

  const v = String(value).trim().toLowerCase();
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;

  return undefined;
}

function buildProductOrderBy(sort = "new") {
  switch (String(sort || "new")) {
    case "price_asc":
      return [{ priceCents: "asc" }, { createdAt: "desc" }];
    case "price_desc":
      return [{ priceCents: "desc" }, { createdAt: "desc" }];
    case "old":
      return [{ createdAt: "asc" }];
    case "title_asc":
      return [{ title: "asc" }];
    case "title_desc":
      return [{ title: "desc" }];
    case "new":
    default:
      return [{ createdAt: "desc" }];
  }
}

function applyProductFilters(where, query = {}) {
  const {
    q = "",
    category = "",
    availability = "",
    isActive,
    isHidden,
    moderationStatus = "",
  } = query;

  // principală SAU suplimentară (AND, ca să nu se ciocnească cu OR-ul din q)
  const categoryCond = productCategoryWhere(category);
  if (categoryCond) where.AND = [...(where.AND || []), categoryCond];

  const av = String(availability || "").trim().toUpperCase();
  if (av) where.availability = av;

  const mod = String(moderationStatus || "").trim().toUpperCase();
  if (["PENDING", "APPROVED", "REJECTED", "CHANGES_REQUESTED"].includes(mod)) {
    where.moderationStatus = mod;
  }

  const activeBool = parseBooleanQuery(isActive);
  if (activeBool !== undefined) where.isActive = activeBool;

  const hiddenBool = parseBooleanQuery(isHidden);
  if (hiddenBool !== undefined) where.isHidden = hiddenBool;

  const qstr = String(q || "").trim();
  if (qstr) {
    where.OR = [
      { title: { contains: qstr, mode: "insensitive" } },
      { description: { contains: qstr, mode: "insensitive" } },
      { category: { contains: qstr, mode: "insensitive" } },
      { color: { contains: qstr, mode: "insensitive" } },
      { materialMain: { contains: qstr, mode: "insensitive" } },
      { technique: { contains: qstr, mode: "insensitive" } },
      { styleTags: { has: qstr } },
      { occasionTags: { has: qstr } },
    ];
  }
}

function normalizeAvailabilityPayload(body, currentProduct = null) {
  let availabilityRaw = null;

  if (body.availability != null) {
    availabilityRaw = String(body.availability).toUpperCase();
  } else if (currentProduct?.availability) {
    availabilityRaw = String(currentProduct.availability).toUpperCase();
  } else {
    return { error: "availability_required" };
  }

  if (!["READY", "MADE_TO_ORDER", "PREORDER", "SOLD_OUT"].includes(availabilityRaw)) {
    return { error: "invalid_availability" };
  }

  const out = {
    availability: availabilityRaw,
    leadTimeDays: null,
    readyQty: null,
    nextShipDate: null,
  };

  if (availabilityRaw === "MADE_TO_ORDER") {
    const lt =
      body.leadTimeDays != null
        ? Number(body.leadTimeDays)
        : currentProduct?.leadTimeDays ?? null;

    if (!Number.isFinite(lt) || lt <= 0) {
      return { error: "invalid_lead_time" };
    }

    out.leadTimeDays = Math.floor(lt);
  }

  if (availabilityRaw === "READY") {
    if (body.readyQty != null) {
      const rq = Number(body.readyQty);
      if (!Number.isFinite(rq) || rq < 0) {
        return { error: "invalid_ready_qty" };
      }
      out.readyQty = Math.floor(rq);
    } else if (currentProduct) {
      out.readyQty = currentProduct.readyQty ?? null;
    }
  }

  if (availabilityRaw === "PREORDER") {
    if (body.nextShipDate != null) {
      const dt = new Date(body.nextShipDate);
      if (Number.isNaN(dt.getTime())) {
        return { error: "invalid_next_ship_date" };
      }
      out.nextShipDate = dt;
    } else if (currentProduct?.nextShipDate) {
      out.nextShipDate = currentProduct.nextShipDate;
    }

    // precomandă păstrată (tipul nu se schimbă): termenul și stocul existente rămân, dacă nu sunt trimise explicit
    // (ex. furnizorul mută doar data expedierii). La schimbarea tipului în PREORDER: regulile noului tip (goale).
    const keepsPreorder = String(currentProduct?.availability || "").toUpperCase() === "PREORDER";
    if (keepsPreorder) {
      const explicit = (v) => v !== undefined && v !== null && v !== "";
      const lead = explicit(body.leadTimeDays) ? Number(body.leadTimeDays) : currentProduct.leadTimeDays ?? null;
      if (lead !== null && (!Number.isFinite(lead) || lead <= 0)) return { error: "invalid_lead_time" };
      const qty = explicit(body.readyQty) ? Number(body.readyQty) : currentProduct.readyQty ?? null;
      if (qty !== null && (!Number.isFinite(qty) || qty < 0)) return { error: "invalid_ready_qty" };
      out.leadTimeDays = lead === null ? null : Math.floor(lead);
      out.readyQty = qty === null ? null : Math.floor(qty);
    }
  }

  if (availabilityRaw === "SOLD_OUT") {
    out.readyQty = 0;
  }

  return { ok: true, ...out };
}

function normalizeTags(value) {
  if (Array.isArray(value)) {
    return value
      .map((v) => String(v || "").trim())
      .filter(Boolean)
      .slice(0, 20);
  }

  if (typeof value === "string") {
    return value
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean)
      .slice(0, 20);
  }

  return [];
}

function normalizeProductImages(images) {
  if (!Array.isArray(images)) return [];

  return images
    .map((s) => String(s || "").trim())
    .filter((url) => /^https?:\/\//i.test(url))
    .slice(0, 12);
}

function normalizeSchemaArray(value) {
  return Array.isArray(value)
    ? value
    : [];
}

function normalizeOrderModePayload(
  value,
  fallback = "DIRECT"
) {
  const raw = String(
    value || fallback
  )
    .trim()
    .toUpperCase();

  if (
    raw === "READY_TO_BUY" ||
    raw === "DIRECT"
  ) {
    return "DIRECT";
  }

  if (
    raw === "CUSTOMIZABLE" ||
    raw === "OPTIONS"
  ) {
    return "OPTIONS";
  }

  if (raw === "QUOTE_ONLY") {
    return "QUOTE_ONLY";
  }

  return null;
}

function normalizeOrderConfiguration({
  orderMode,
  optionsSchema,
  customSchema,
  repeatedGroups,
  quoteSchema,
}) {
  const normalizedMode =
    normalizeOrderModePayload(
      orderMode
    );

  if (!normalizedMode) {
    return {
      error:
        "invalid_order_mode",
    };
  }

  if (
    normalizedMode === "DIRECT"
  ) {
    return {
      orderMode: "DIRECT",
      optionsSchema: [],
      customSchema: [],
      repeatedGroups: [],
      quoteSchema: [],
    };
  }

  if (
    normalizedMode === "OPTIONS"
  ) {
    // diferență de preț (întreg >= 0) + prețuri pe combinații -> 400 dacă sunt invalide
    const pricedOptions =
      normalizeOptionsSchemaPricing(
        normalizeSchemaArray(
          optionsSchema
        ),
        {
          repeatedGroups:
            normalizeSchemaArray(
              repeatedGroups
            ),
        }
      );

    if (pricedOptions.error) {
      return {
        error:
          pricedOptions.error,

        message:
          pricedOptions.message,

        errors:
          pricedOptions.errors,
      };
    }

    return {
      orderMode: "OPTIONS",

      optionsSchema:
        pricedOptions.optionsSchema,

      customSchema:
        normalizeSchemaArray(
          customSchema
        ),

      repeatedGroups:
        normalizeSchemaArray(
          repeatedGroups
        ),

      quoteSchema: [],
    };
  }

  return {
    orderMode: "QUOTE_ONLY",
    optionsSchema: [],
    customSchema: [],
    repeatedGroups: [],

    quoteSchema:
      normalizeSchemaArray(
        quoteSchema
      ),
  };
}

/* ================= Subscription / plan helpers ================= */

// aceeași regulă ca la creare (services/productLimits.js)
async function resolveProductLimitForVendor({ vendorId }) {
  return resolveProductLimit({ vendorId, db: prisma });
}

async function checkProductLimitForService({ serviceId, vendorId }) {
  const { plan, limit, override } = await resolveProductLimitForVendor({ vendorId });

  const current = await prisma.product.count({
    where: { serviceId },
  });

  if (limit == null) {
    return {
      ok: true,
      plan: { code: plan.code, name: plan.name },
      limit: null,
      current,
      override,
    };
  }

  if (current >= limit) {
    return {
      ok: false,
      error: "upgrade_required",
      reason: "products_limit_reached",
      plan: { code: plan.code, name: plan.name },
      limit,
      current,
      override,
    };
  }

  return {
    ok: true,
    plan: { code: plan.code, name: plan.name },
    limit,
    current,
    override,
  };
}

/* ============== Public & vendor handlers ============== */

async function publicListProducts(req, res) {
  try {
    const slug = String(req.params.slug || "").trim().toLowerCase();

    const profile = await prisma.serviceProfile.findUnique({
      where: { slug },
      include: { service: { include: { type: true } } },
    });

    if (!profile || profile.service?.type?.code !== "products") {
      return res.status(404).json({ error: "not_found" });
    }

    const {
      q = "",
      category = "",
      availability = "",
      pmin = "",
      pmax = "",
      color = "",
      sort = "new",
      cursor,
      take = "24",
    } = req.query || {};

    const where = {
      serviceId: profile.serviceId,
      isActive: true,
      isHidden: false,
      moderationStatus: "APPROVED",
    };

    if (color) where.color = String(color).trim();

    const av = String(availability || "").toUpperCase();
    if (av) {
      if (av === "READY") {
        where.AND = [
          { availability: "READY" },
          { OR: [{ readyQty: null }, { readyQty: { gt: 0 } }] },
        ];
      } else if (av === "SOLD_OUT") {
        where.OR = [
          { availability: "SOLD_OUT" },
          { AND: [{ availability: "READY" }, { readyQty: { lte: 0 } }] },
        ];
      } else if (["MADE_TO_ORDER", "PREORDER"].includes(av)) {
        where.availability = av;
      }
    }

    // principală SAU suplimentară (după availability, care poate seta AND)
    const categoryCond = productCategoryWhere(category);
    if (categoryCond) where.AND = [...(where.AND || []), categoryCond];

    const priceMin = Number(pmin);
    const priceMax = Number(pmax);

    if (Number.isFinite(priceMin) || Number.isFinite(priceMax)) {
      where.priceCents = {};
      if (Number.isFinite(priceMin)) where.priceCents.gte = Math.round(priceMin * 100);
      if (Number.isFinite(priceMax)) where.priceCents.lte = Math.round(priceMax * 100);
    }

    const qstr = String(q || "").trim();
    if (qstr) {
      where.OR = (where.OR || []).concat([
        { title: { contains: qstr, mode: "insensitive" } },
        { description: { contains: qstr, mode: "insensitive" } },
        { category: { contains: qstr, mode: "insensitive" } },
        { color: { contains: qstr, mode: "insensitive" } },
        { styleTags: { has: qstr } },
        { occasionTags: { has: qstr } },
      ]);
    }

    const pageSize = Math.max(1, Math.min(48, Number(take) || 24));
    const cursorObj = cursor ? { id: String(cursor) } : undefined;

    const items = await prisma.product.findMany({
      where,
      include: { additionalCategories: true },
      orderBy: buildProductOrderBy(sort),
      take: pageSize + 1,
      ...(cursorObj ? { cursor: cursorObj, skip: 1 } : {}),
    });

    const hasMore = items.length > pageSize;
    const slice = hasMore ? items.slice(0, pageSize) : items;
let promotedSlice =
  slice;

try {
  promotedSlice =
    await applyPromotionsToProducts(
      slice
    );
} catch (promotionError) {
  console.error(
    "[public products] promotion pricing failed:",
    promotionError
  );
}
    res.set("Cache-Control", "public, max-age=0, must-revalidate");

    return res.json({
     items:
  promotedSlice.map(
    mapPublicStoreProduct
  ),
      nextCursor: hasMore ? slice[slice.length - 1].id : null,
    });
  } catch (e) {
    console.error("GET /public/store/:slug/products error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}

async function listVendorProducts(req, res) {
  try {
    const slug = String(req.params.slug || "").trim().toLowerCase();
    const { service, error, status } = await getOwnedProductsServiceBySlug(slug, req.user.sub);

    if (error) return res.status(status).json({ error });

    const { sort = "new", take = "100" } = req.query || {};

    const where = { serviceId: service.id };
    applyProductFilters(where, req.query);

    const pageSize = Math.max(1, Math.min(200, Number(take) || 100));

    const items =
  await prisma.product.findMany({
    where,
    include: { additionalCategories: true },
    orderBy:
      buildProductOrderBy(
        sort
      ),
    take:
      pageSize,
  });

let promotedItems =
  items;

const itemsById = new Map(
  items.map((p) => [p.id, p])
);

try {
  promotedItems =
    await applyPromotionsToProducts(
      items
    );
    
} catch (promotionError) {
  console.error(
    "[vendor products] promotion pricing failed:",
    promotionError
  );
}

const vendorGpsr = await loadVendorGpsr(service.vendorId);

return res.json({
      store: {
        id: service.id,
        vendorId: service.vendorId,
        slug,
        status: service.status,
        isActive: !!service.isActive,
      },
      items:
  promotedItems.map(
    (p) => ({
      ...mapProduct(p, vendorGpsr),
      // doar pentru proprietar (ruta publică nu îl are)
      changeRequest:
        summarizeChangeRequest(
          itemsById.get(p.id) || p
        ),
      reviewRequest:
        summarizeReviewRequest(
          itemsById.get(p.id) || p
        ),
    })
  ),

total:
  promotedItems.length,
    });
  } catch (e) {
    console.error("GET /vendors/store/:slug/products error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}

async function getProduct(req, res) {
  try {
    const id = String(req.params.id);

    const p = await prisma.product.findUnique({
      where: { id },
      include: {
        additionalCategories: true,
        service: {
          include: {
            vendor: true,
            type: true,
            profile: true,
          },
        },
      },
    });

    if (!p) return res.status(404).json({ error: "not_found" });

    if (p.service?.vendor?.userId !== req.user.sub) {
      return res.status(403).json({ error: "forbidden" });
    }

    if (p.service?.type?.code !== "products") {
      return res.status(400).json({ error: "not_a_products_store" });
    }

    /*
     * Starea declarației GPSR (doar citire), ca editorul să ceară bifa exact când
     * serverul are nevoie de ea: `required` = produs creat după
     * GPSR_DECLARATION_REQUIRED_FROM; `status` MISSING / RECONFIRM = declarație
     * lipsă sau depășită. Produsele vechi (UNRECORDED) nu primesc nicio cerere nouă.
     * Eroare de citire -> null (necunoscut); la salvare serverul rămâne autoritatea.
     */
    let gpsrDeclaration = null;
    try {
      const declarations = await prisma.productGpsrDeclaration.findMany({
        where: { productId: p.id },
        select: { noticeVersion: true, manufacturerHash: true, safetyHash: true, createdAt: true },
      });
      const evaluation = evaluateGpsrDeclaration({ product: p, vendor: p.service.vendor, declarations });
      gpsrDeclaration = { required: evaluation.required, status: evaluation.status };
    } catch (e) {
      console.warn("GET /vendors/products/:id gpsr declaration unavailable:", e?.code || e?.name || "Error");
    }

    return res.json({
      ...mapProduct(p),
      gpsrDeclaration,
      changeRequest: summarizeChangeRequest(p),
      reviewRequest: summarizeReviewRequest(p),
      ownerVendorId: p.service.vendorId,
      vendor: {
        id: p.service.vendor.id,
        displayName: p.service.profile?.displayName || p.service.vendor.displayName || "",
        slug: p.service.profile?.slug || null,
        city: p.service.profile?.city || p.service.vendor.city || "",
        /*
         * Date PUBLICE de profil de magazin (nu VendorBilling/fiscal) -
         * folosite ca preview read-only în secțiunea GPSR
         * "Producător și siguranță" atunci când vendorul confirmă
         * că el este producătorul.
         */
        address: p.service.vendor.address || "",
        email: p.service.vendor.email || "",
      },
      service: {
        id: p.service.id,
        status: p.service.status,
        isActive: !!p.service.isActive,
      },
    });
  } catch (e) {
    console.error("GET /vendors/products/:id error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}

async function getProductLimits(req, res) {
  try {
    const slug = String(req.params.slug || "").trim().toLowerCase();
    const { service, error, status } = await getOwnedProductsServiceBySlug(slug, req.user.sub);

    if (error) return res.status(status).json({ error });

    const limitCheck = await checkProductLimitForService({
      serviceId: service.id,
      vendorId: service.vendorId,
    });

    return res.json({
      plan: limitCheck.plan,
      maxProducts: limitCheck.limit,
      currentProducts: limitCheck.current,
      canAdd: limitCheck.ok,
      remaining: productLimitState({ limit: limitCheck.limit, current: limitCheck.current }).remaining,
      overLimit: productLimitState({ limit: limitCheck.limit, current: limitCheck.current }).overLimit,
      override: limitCheck.override,
    });
  } catch (e) {
    console.error("GET /vendors/store/:slug/products/limits error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}

async function getProductPricing(req, res) {
  try {
    const slug = String(req.params.slug || "").trim().toLowerCase();
    const { service, error, status } = await getOwnedProductsServiceBySlug(slug, req.user.sub);

    if (error) return res.status(status).json({ error });

    const plan = await getActivePlanForVendor(service.vendorId);
    const commissionBps = plan?.commissionBps != null ? Number(plan.commissionBps) : 0;

    return res.json({
      plan: {
        code: plan?.code || "basic",
        name: plan?.name || "Basic",
      },
      commissionBps: Number.isFinite(commissionBps) ? commissionBps : 0,
    });
  } catch (e) {
    console.error("GET /vendors/store/:slug/products/pricing error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}
function calcMedian(values) {
  if (!values.length) return 0;

  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);

  return sorted.length % 2 === 0
    ? Math.round((sorted[mid - 1] + sorted[mid]) / 2)
    : sorted[mid];
}

function normalizeText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function parseDimensionScore(dimensions = "") {
  const nums = String(dimensions || "")
    .match(/\d+([.,]\d+)?/g)
    ?.map((n) => Number(String(n).replace(",", ".")))
    .filter((n) => Number.isFinite(n) && n > 0);

  if (!nums?.length) return null;

  return nums.reduce((a, b) => a * b, 1);
}

function similarityScore(product, target) {
  let score = 0;

  if (product.category === target.category) score += 50;

  const pMaterial = normalizeText(product.materialMain);
  const tMaterial = normalizeText(target.materialMain);
  if (pMaterial && tMaterial && pMaterial.includes(tMaterial)) score += 15;
  else if (pMaterial && tMaterial && tMaterial.includes(pMaterial)) score += 15;

  const pTechnique = normalizeText(product.technique);
  const tTechnique = normalizeText(target.technique);
  if (pTechnique && tTechnique && pTechnique.includes(tTechnique)) score += 10;
  else if (pTechnique && tTechnique && tTechnique.includes(pTechnique)) score += 10;

  const pDim = parseDimensionScore(product.dimensions);
  const tDim = parseDimensionScore(target.dimensions);

  if (pDim && tDim) {
    const ratio = Math.min(pDim, tDim) / Math.max(pDim, tDim);

    if (ratio > 0.75) score += 20;
    else if (ratio > 0.5) score += 12;
    else if (ratio > 0.3) score += 6;
  }

  return score;
}

async function suggestProductPrice(req, res) {
  try {
    const slug = String(req.params.slug || "").trim().toLowerCase();

    const { service, error, status } = await getOwnedProductsServiceBySlug(
      slug,
      req.user.sub
    );

    if (error) return res.status(status).json({ error });

    const {
      category,
      materialMain = "",
      technique = "",
      dimensions = "",
    } = req.body || {};

    if (!category) {
      return res.status(400).json({
        error: "category_required",
        message: "Alege o categorie înainte de recomandarea de preț.",
      });
    }

    const candidates = await prisma.product.findMany({
      where: {
        category: String(category),
        priceCents: { gt: 0 },
        moderationStatus: "APPROVED",
      },
      select: {
        priceCents: true,
        category: true,
        materialMain: true,
        technique: true,
        dimensions: true,
        title: true,
      },
      take: 120,
      orderBy: { createdAt: "desc" },
    });

    if (!candidates.length) {
      return res.json({
        ok: true,
        hasEnoughData: false,
        confidence: "low",
        shouldWarn: false,
        message:
          "Nu avem încă suficiente produse similare pentru o recomandare sigură.",
      });
    }

    const target = {
      category: String(category),
      materialMain,
      technique,
      dimensions,
    };

    const scored = candidates
      .map((p) => ({
        ...p,
        score: similarityScore(p, target),
        price: Math.round(p.priceCents / 100),
      }))
      .filter((p) => p.score >= 50)
      .sort((a, b) => b.score - a.score)
      .slice(0, 40);

    const used = scored.length >= 3 ? scored : candidates.map((p) => ({
      ...p,
      score: 50,
      price: Math.round(p.priceCents / 100),
    }));

    const prices = used.map((p) => p.price).filter((p) => p > 0);

    const min = Math.min(...prices);
    const max = Math.max(...prices);
    const avg = Math.round(prices.reduce((a, b) => a + b, 0) / prices.length);
    const median = calcMedian(prices);

    const recommendedMin = Math.max(1, Math.round(median * 0.85));
    const recommendedMax = Math.round(median * 1.25);

    const confidence =
      scored.length >= 8 ? "high" : scored.length >= 3 ? "medium" : "low";

    return res.json({
      ok: true,
      hasEnoughData: used.length >= 3,
      confidence,
      basedOn: used.length,
      shouldWarn: confidence !== "low",
      platformStats: {
        min,
        max,
        avg,
        median,
      },
      recommendation: {
        min: recommendedMin,
        max: recommendedMax,
        competitive: median,
        premium: Math.round(median * 1.2),
      },
      warningRules: {
        tooLowBelow: Math.round(recommendedMin * 0.75),
        tooHighAbove: Math.round(recommendedMax * 1.4),
      },
      message:
        confidence === "low"
          ? "Recomandarea este orientativă, pentru că nu avem destule produse foarte similare."
          : `Preț recomandat: ${recommendedMin} - ${recommendedMax} RON, bazat pe ${used.length} produse similare.`,
    });
  } catch (e) {
    console.error(
      "POST /vendors/store/:slug/products/price-suggestion error:",
      e
    );

    return res.status(500).json({ error: "server_error" });
  }
}

async function createProduct(req, res) {
  try {
    const slug = String(
      req.params.slug || ""
    )
      .trim()
      .toLowerCase();

    const {
      service,
      error,
      status,
    } =
      await getOwnedProductsServiceBySlug(
        slug,
        req.user.sub
      );

    if (error) {
      return res
        .status(status)
        .json({ error });
    }

    /*
     * Idempotența (header Idempotency-Key): o retrimitere a ACELEIAȘI
     * operațiuni întoarce produsul deja creat, înaintea oricărei validări
     * (ex. limita de produse, atinsă chiar de produsul creat prima dată).
     */
    let idempotency = null;
    const idempotencyHeader = readIdempotencyKey(req);
    if (idempotencyHeader && (await createIdempotencyActive(prisma))) {
      if (idempotencyHeader.invalid) {
        return res.status(400).json({ error: "invalid_idempotency_key", message: IDEMPOTENCY_MESSAGES.invalid });
      }
      idempotency = {
        vendorId: service.vendorId,
        key: idempotencyHeader.key,
        requestHash: hashCreateRequest(req.body),
      };
      if (await replayCreateRequest(res, idempotency)) return;
    }

    const limitCheck =
      await checkProductLimitForService({
        serviceId: service.id,
        vendorId: service.vendorId,
      });

    if (!limitCheck.ok) {
      return res.status(402).json(productLimitErrorBody(limitCheck));
    }

    const {
      title,
      description = "",
      price,
      images = [],
      videoUrl = null,
      videoMuted = false,
      currency = "RON",
      category = null,
      color = null,

      availability,
      leadTimeDays,
      readyQty,
      nextShipDate,

      acceptsCustom = false,

      orderMode =
        "READY_TO_BUY",
      optionsSchema = [],
      customSchema = [],
      repeatedGroups = [],
      quoteSchema = [],

      materialMain,
      technique,
      styleTags,
      occasionTags,
      dimensions,
      careInstructions,
      specialNotes,
    } = req.body || {};

    if (
      !title ||
      typeof title !== "string" ||
      !title.trim()
    ) {
      return res
        .status(400)
        .json(productValidationBody("invalid_title"));
    }

    const imgs =
      normalizeProductImages(images);

    const normalizedVideoUrl =
      typeof videoUrl === "string" &&
      /^https?:\/\//i.test(
        videoUrl.trim()
      )
        ? videoUrl.trim()
        : null;

    const normalizedVideoMuted =
      normalizedVideoUrl
        ? !!videoMuted
        : false;

    // categoria PRINCIPALĂ e obligatorie (coloana rămâne nullable în DB)
    const cat =
      category != null
        ? String(category).trim()
        : "";

    if (!cat && marketplaceCategoryRequired(service)) {
      return res
        .status(400)
        .json({
          error:
            "category_required",
          message:
            "Alege categoria principală a produsului.",
        });
    }

    if (cat && !CATEGORY_SET.has(cat)) {
      return res
        .status(400)
        .json(productValidationBody("invalid_category"));
    }

    // categorii SUPLIMENTARE: max 3, fără duplicate, fără principala
    const additionalNorm =
      normalizeAdditionalCategories(
        req.body?.additionalCategories,
        cat
      );

    if (!additionalNorm.ok) {
      return res
        .status(400)
        .json(productValidationBody(additionalNorm.error, { detail: additionalNorm.detail }));
    }

    let colorCode = null;

    if (
      color != null &&
      String(color).trim() !== ""
    ) {
      const c =
        String(color).trim();

      if (COLOR_SET.has(c)) {
        colorCode = c;
      } else {
        console.warn(
          "Unknown color code from payload:",
          c
        );

        colorCode = null;
      }
    }

    const availNorm =
      normalizeAvailabilityPayload(
        {
          availability,
          leadTimeDays,
          readyQty,
          nextShipDate,
        },
        null
      );

    if (availNorm.error) {
      return res
        .status(400)
        .json(productValidationBody(availNorm.error));
    }

    const orderConfig =
      normalizeOrderConfiguration({
        orderMode,
        optionsSchema,
        customSchema,
        repeatedGroups,
        quoteSchema,
      });

    if (orderConfig.error) {
      return res
        .status(400)
        .json(productValidationBody(orderConfig.error, { message: orderConfig.message, errors: orderConfig.errors }));
    }

    /*
     * IMPORTANT:
     * Toate produsele trebuie să aibă
     * un preț mai mare decât 0.
     *
     * Pentru QUOTE_ONLY acesta reprezintă
     * prețul orientativ / "de la".
     */
    const priceNum =
      Number(price);

    if (
      !Number.isFinite(priceNum) ||
      priceNum <= 0
    ) {
      return res
        .status(400)
        .json({
          error: "invalid_price",

          message:
            orderConfig.orderMode ===
            "QUOTE_ONLY"
              ? "Introdu un preț orientativ mai mare decât 0."
              : "Introdu un preț valid mai mare decât 0.",
        });
    }

    const priceCents =
      Math.round(
        priceNum * 100
      );

    if (imgs.length === 0) {
      return res
        .status(400)
        .json({
          error:
            "product_image_required",

          message:
            "Adaugă cel puțin o imagine validă.",
        });
    }

    // doar fotografii încărcate de vânzător (sau folosite deja pe produsele lui)
    if (
      !(await enforceVendorProductImageUrls(res, {
        images: imgs,
        userId: req.user.sub,
        vendorId: service.vendorId || service.vendor?.id || null,
        db: prisma,
      }))
    ) {
      return;
    }

    const gpsrValidation =
      validateGpsrConsistency(req.body || {}, null);

    if (!gpsrValidation.ok) {
      return res
        .status(400)
        .json({
          error: gpsrValidation.error,
          message: gpsrValidation.message,
        });
    }

    const gpsrPatch =
      pickGpsrPatchFromBody(req.body || {});

    // profilul logistic (produsul ambalat): DOAR formatul e validat; greutatea
    // nu e obligatorie (se confirmă la generarea AWB-ului)
    const shippingValidation = validateShippingProfile(req.body || {});
    if (!shippingValidation.ok) {
      return res.status(400).json({
        error: shippingValidation.error,
        field: shippingValidation.field,
        message: shippingValidation.message,
      });
    }
    const shippingPatch = shippingValidation.data;

    console.info(
      "[PRODUCT CREATE]",
      {
        title,
        imagesReceived:
          images?.length || 0,
        imagesSaved:
          imgs.length,
        orderMode:
          orderConfig.orderMode,
        priceCents,
      }
    );

    /*
     * Contact info guard (lib/contactInfoGuard.js): date de contact
     * externe în textele publice -> 422 structurat, NIMIC salvat.
     */
    const contactIssues = checkPublicFields({
      entityType: "PRODUCT",
      entityId: null,
      fields: Object.fromEntries(
        GUARDED_FIELDS.PRODUCT.map((field) => [
          field,
          req.body?.[field],
        ])
      ),
    });

    if (contactIssues.length) {
      return res
        .status(422)
        .json(
          buildContactInfoErrorBody(
            contactIssues
          )
        );
    }

    /*
     * Declarația GPSR per produs: obligatorie când produsul e trimis spre
     * publicare (nu la salvarea privată). Se înregistrează în ACEEAȘI
     * tranzacție cu produsul; vânzătorul, utilizatorul, versiunea și ora
     * vin de pe server (lib/gpsrDeclaration.js).
     */
    const wantsPublic = req.body?.isActive !== false && !req.body?.isHidden;
    const gpsrConfirmation = parseGpsrConfirmation(req.body);
    if (gpsrConfirmation.staleVersion || (wantsPublic && !gpsrConfirmation.provided)) {
      return res.status(409).json(gpsrConfirmationErrorBody(gpsrConfirmation));
    }
    const vendorGpsr = await loadVendorGpsr(service.vendorId);

    // moderarea AI în coadă (asincron) doar cu flag + tabele; altfel, sincron ca înainte
    const queueModeration = await shouldQueueModeration(prisma);

    let created;
    try {
    created = await prisma.$transaction(async (tx) => {
    // limita de produse: verificată din nou sub blocarea magazinului (cereri simultane)
    await assertProductCreationAllowed(tx, { serviceId: service.id, vendorId: service.vendorId });
    const product =
      await tx.product.create({
        data: {
          serviceId:
            service.id,

          title:
            title.trim(),

          description:
            String(
              description || ""
            ),

          /*
           * Pentru QUOTE_ONLY acesta este
           * prețul orientativ.
           */
          priceCents,

          currency:
            String(
              currency || "RON"
            ),

          images: imgs,

          videoUrl:
            normalizedVideoUrl,

          videoMuted:
            normalizedVideoMuted,

          isActive:
            req.body.isActive !==
            false,

          isHidden:
            !!req.body.isHidden,

          moderationStatus:
            "PENDING",

          moderationMessage:
            null,

          submittedAt:
            new Date(),

          reviewedAt: null,

          reviewedByUserId:
            null,

          approvedAt: null,

          category: cat || null,

          additionalCategories: {
            create: additionalNorm.value.map(
              (key, position) => ({
                category: key,
                position,
              })
            ),
          },

          color:
            colorCode,

          availability:
            availNorm.availability,

          leadTimeDays:
            availNorm.leadTimeDays,

          readyQty:
            availNorm.readyQty,

          nextShipDate:
            availNorm.nextShipDate,

          acceptsCustom:
            !!acceptsCustom,

          orderMode:
            orderConfig.orderMode,

          optionsSchema:
            orderConfig.optionsSchema,

          customSchema:
            orderConfig.customSchema,

          repeatedGroups:
            orderConfig.repeatedGroups,

          quoteSchema:
            orderConfig.quoteSchema,

          materialMain:
            materialMain
              ? String(
                  materialMain
                ).trim()
              : null,

          technique:
            technique
              ? String(
                  technique
                ).trim()
              : null,

          styleTags:
            normalizeTags(
              styleTags
            ),

          occasionTags:
            normalizeTags(
              occasionTags
            ),

          dimensions:
            dimensions
              ? String(
                  dimensions
                ).trim()
              : null,

          careInstructions:
            careInstructions
              ? String(
                  careInstructions
                )
              : null,

          specialNotes:
            specialNotes
              ? String(
                  specialNotes
                )
              : null,

          ...gpsrPatch,
          ...shippingPatch,
        },
      });

      if (gpsrConfirmation.provided) {
        await recordGpsrDeclaration(tx, {
          product,
          vendor: { ...(vendorGpsr || {}), id: service.vendorId },
          userId: req.user.sub,
          source: gpsrConfirmation.source,
        });
      }
      // cheia operațiunii: în aceeași tranzacție (cererea concurentă primește P2002 și nu creează nimic)
      if (idempotency) {
        await recordCreateRequest(tx, { ...idempotency, productId: product.id });
      }
      // jobul de moderare: există doar dacă există și produsul
      if (queueModeration) {
        await enqueueModerationJob(tx, { product, reason: "create" });
      }
      return product;
    });
    } catch (txError) {
      if (txError instanceof ProductLimitError) return res.status(402).json(productLimitErrorBody(txError.info));
      // altă cerere cu aceeași cheie a creat deja produsul -> același răspuns ca la o retrimitere
      if (idempotency && isCreateRequestConflict(txError) && (await replayCreateRequest(res, idempotency))) {
        return;
      }
      throw txError;
    }

    /*
     * Moderare AI automată: produsul e deja salvat (PENDING, nepublic);
     * aici primește verdictul (APPROVED / rămâne PENDING pentru admin /
     * CHANGES_REQUESTED cu imaginile problematice). Orice eroare AI ->
     * rămâne PENDING, ca înainte. Fără declarație GPSR validă, nu se aprobă.
     * Cu coada activă, verdictul vine ulterior (procesorul), fără ca
     * răspunsul să aștepte OpenAI.
     */

    const moderated = queueModeration
      ? created
      : await moderateSavedProduct({
          prisma,
          product: { ...created, service: { vendor: vendorGpsr } },
          client: openai,
        });

    if (queueModeration) kickProductModerationWorker();

    // titlul pentru feed-ul Google - în fundal, nu blochează salvarea
    queueFeedTitleRefresh(created.id);

    return res
      .status(201)
      .json({
        ...mapProduct(moderated, vendorGpsr),
        additionalCategories:
          additionalNorm.value,
        ...(queueModeration ? { moderationQueued: true } : {}),
      });
  } catch (e) {
    return sendProductServerError(
      res,
      "POST /vendors/store/:slug/products",
      e,
      "A apărut o eroare pe server și nu am putut confirma salvarea produsului."
    );
  }
}
async function updateProduct(
  req,
  res
) {
  try {
    const id =
      String(req.params.id);

    const product =
      await prisma.product.findUnique(
        {
          where: { id },

          include: {
            additionalCategories: true,
            service: {
              include: {
                vendor: true,
                type: true,
              },
            },
          },
        }
      );

    if (!product) {
      return res
        .status(404)
        .json({
          error: "not_found",
        });
    }

    if (
      product.service?.vendor
        ?.userId !== req.user.sub
    ) {
      return res
        .status(403)
        .json({
          error: "forbidden",
        });
    }

    if (
      product.service?.type
        ?.code !== "products"
    ) {
      return res
        .status(400)
        .json({
          error:
            "not_a_products_store",
        });
    }

    /*
     * Produs salvat privat pentru ajutorul echipei Artfest: nu poate deveni vizibil
     * cât timp solicitarea e deschisă. Editarea conținutului continuă: o salvare din
     * editor nu pierde datele, doar cererea de vizibilitate e ignorată.
     */
    let visibilityHeld = false;

    if (isHeldPrivate(product) && requestsVisibility(req.body)) {
      const otherFields = Object.keys(req.body || {}).filter(
        (key) => key !== "isActive" && key !== "isHidden"
      );

      if (!otherFields.length) {
        return res.status(409).json(HELD_PRIVATE_ERROR);
      }

      delete req.body.isActive;
      delete req.body.isHidden;
      visibilityHeld = true;
    }

    const patch = {};

    if (
      typeof req.body.title ===
      "string"
    ) {
      if (
        !req.body.title.trim()
      ) {
        return res
          .status(400)
          .json(productValidationBody("invalid_title"));
      }

      patch.title =
        req.body.title.trim();
    }

    if (
      typeof req.body
        .description === "string"
    ) {
      patch.description =
        req.body.description;
    }

    /*
     * Stabilim modul final al produsului,
     * inclusiv când orderMode nu este trimis
     * explicit în request.
     */
    const requestedOrderMode =
      normalizeOrderModePayload(
        req.body.orderMode ??
          product.orderMode
      );

    if (!requestedOrderMode) {
      return res
        .status(400)
        .json(productValidationBody("invalid_order_mode"));
    }

    /*
     * PREȚ
     *
     * QUOTE_ONLY nu mai primește priceCents = 0.
     * Prețul este păstrat ca preț orientativ.
     */
    if (
      req.body.price !==
      undefined
    ) {
      const priceNum =
        Number(req.body.price);

      if (
        !Number.isFinite(
          priceNum
        ) ||
        priceNum <= 0
      ) {
        return res
          .status(400)
          .json({
            error:
              "invalid_price",

            message:
              requestedOrderMode ===
              "QUOTE_ONLY"
                ? "Introdu un preț orientativ mai mare decât 0."
                : "Introdu un preț valid mai mare decât 0.",
          });
      }

      patch.priceCents =
        Math.round(
          priceNum * 100
        );
    }

    /*
     * Dacă produsul devine QUOTE_ONLY,
     * dar request-ul nu conține price,
     * verificăm prețul existent.
     *
     * Astfel nu putem ajunge la un
     * QUOTE_ONLY cu preț 0.
     */
    if (
      requestedOrderMode ===
        "QUOTE_ONLY" &&
      req.body.price ===
        undefined &&
      (!product.priceCents ||
        product.priceCents <= 0)
    ) {
      return res
        .status(400)
        .json({
          error:
            "quote_price_required",

          message:
            "Introdu un preț orientativ pentru produsul cu cerere de ofertă.",
        });
    }

    if (
      Array.isArray(
        req.body.images
      )
    ) {
      patch.images =
        normalizeProductImages(
          req.body.images
        );
    }

    if (
      Array.isArray(
        req.body.images
      ) &&
      patch.images.length === 0
    ) {
      return res
        .status(400)
        .json({
          error:
            "product_image_required",

          message:
            "Produsul trebuie să aibă cel puțin o imagine validă.",
        });
    }

    // fotografiile existente rămân valabile; cele noi trebuie încărcate de vânzător
    if (
      Array.isArray(req.body.images) &&
      !(await enforceVendorProductImageUrls(res, {
        images: patch.images,
        userId: req.user.sub,
        vendorId: product.service?.vendorId || product.service?.vendor?.id || null,
        existingImages: product.images || [],
        db: prisma,
      }))
    ) {
      return;
    }

    if (
      req.body.videoUrl !==
      undefined
    ) {
      const v =
        req.body.videoUrl;

      patch.videoUrl =
        typeof v === "string" &&
        /^https?:\/\//i.test(
          v.trim()
        )
          ? v.trim()
          : null;

      if (
        patch.videoUrl === null
      ) {
        patch.videoMuted =
          false;
      }
    }

    if (
      req.body.videoMuted !==
        undefined &&
      patch.videoUrl !== null
    ) {
      patch.videoMuted =
        !!req.body.videoMuted;
    }

    if (
      req.body.category !==
      undefined
    ) {
      const v =
        req.body.category;

      // categoria PRINCIPALĂ nu mai poate fi ștearsă la editare (magazin exclusiv independent: opțională)
      if (
        (v == null ||
        String(v).trim() === "") &&
        marketplaceCategoryRequired(product.service)
      ) {
        return res
          .status(400)
          .json({
            error:
              "category_required",
            message:
              "Alege categoria principală a produsului.",
          });
      }

      const c =
        v == null ? "" : String(v).trim();

      if (
        c &&
        !CATEGORY_SET.has(c)
      ) {
        return res
          .status(400)
          .json(productValidationBody("invalid_category"));
      }

      patch.category = c || null;
    }

    /*
     * Categorii SUPLIMENTARE (planAdditionalCategoriesWrite, comun cu
     * adminul): câmp absent = păstrăm; [] = golim; listă identică = nicio
     * scriere; noua principală era suplimentară = scoatem doar pe ea.
     */
    const effectivePrimary =
      patch.category !== undefined
        ? patch.category
        : product.category;

    if (
      req.body.additionalCategories !==
        undefined &&
      !effectivePrimary &&
      marketplaceCategoryRequired(product.service)
    ) {
      return res
        .status(400)
        .json({
          error:
            "category_required",
          message:
            "Alege categoria principală a produsului.",
        });
    }

    const additionalPlan =
      planAdditionalCategoriesWrite({
        input:
          req.body.additionalCategories,
        primaryCategory:
          effectivePrimary,
        newPrimaryCategory:
          patch.category,
        existingKeys:
          additionalCategoryKeys(product),
      });

    if (!additionalPlan.ok) {
      return res
        .status(400)
        .json(productValidationBody(additionalPlan.error, { detail: additionalPlan.detail }));
    }

    if (additionalPlan.write) {
      patch.additionalCategories =
        additionalPlan.write;
    }

    if (
      req.body.color !==
      undefined
    ) {
      const v =
        req.body.color;

      if (
        v == null ||
        String(v).trim() === ""
      ) {
        patch.color = null;
      } else {
        const c =
          String(v).trim();

        patch.color =
          COLOR_SET.has(c)
            ? c
            : null;
      }
    }

    if (
      req.body.materialMain !==
      undefined
    ) {
      const v =
        req.body.materialMain;

      patch.materialMain =
        v == null ||
        String(v).trim() === ""
          ? null
          : String(v).trim();
    }

    if (
      req.body.technique !==
      undefined
    ) {
      const v =
        req.body.technique;

      patch.technique =
        v == null ||
        String(v).trim() === ""
          ? null
          : String(v).trim();
    }

    if (
      req.body.styleTags !==
      undefined
    ) {
      patch.styleTags =
        normalizeTags(
          req.body.styleTags
        );
    }

    if (
      req.body
        .occasionTags !==
      undefined
    ) {
      patch.occasionTags =
        normalizeTags(
          req.body
            .occasionTags
        );
    }

    if (
      req.body.dimensions !==
      undefined
    ) {
      const v =
        req.body.dimensions;

      patch.dimensions =
        v == null ||
        String(v).trim() === ""
          ? null
          : String(v).trim();
    }

    if (
      req.body
        .careInstructions !==
      undefined
    ) {
      const v =
        req.body
          .careInstructions;

      patch.careInstructions =
        v == null ||
        String(v).trim() === ""
          ? null
          : String(v);
    }

    if (
      req.body.specialNotes !==
      undefined
    ) {
      const v =
        req.body.specialNotes;

      patch.specialNotes =
        v == null ||
        String(v).trim() === ""
          ? null
          : String(v);
    }

    const gpsrValidation =
      validateGpsrConsistency(
        req.body || {},
        product
      );

    if (!gpsrValidation.ok) {
      return res
        .status(400)
        .json({
          error: gpsrValidation.error,
          message: gpsrValidation.message,
        });
    }

    Object.assign(
      patch,
      pickGpsrPatchFromBody(req.body || {})
    );

    // profilul logistic: doar formatul; lipsa greutății nu blochează un
    // produs existent (checkout-ul folosește tariful de rezervă)
    const shippingValidation = validateShippingProfile(req.body || {}, product);
    if (!shippingValidation.ok) {
      return res.status(400).json({
        error: shippingValidation.error,
        field: shippingValidation.field,
        message: shippingValidation.message,
      });
    }
    Object.assign(patch, shippingValidation.data);

    const availNorm =
      normalizeAvailabilityPayload(
        req.body,
        product
      );

    if (availNorm.error) {
      return res
        .status(400)
        .json(productValidationBody(availNorm.error));
    }

    patch.availability =
      availNorm.availability;

    patch.leadTimeDays =
      availNorm.leadTimeDays;

    patch.readyQty =
      availNorm.readyQty;

    // stoc pe variante: readyQty e totalul calculat din variante (inventoryService); dacă nu s-a schimbat nu
    // se rescrie, altfel orice salvare (ex. doar titlul) era respinsă de garda de stoc (409 variant_stock_managed).
    // O modificare reală a totalului rămâne refuzată, cu același mesaj.
    if (product?.stockScope === "VARIANT" && patch.readyQty === (product.readyQty ?? null)) {
      delete patch.readyQty;
    }

    patch.nextShipDate =
      availNorm.nextShipDate;

    // Disponibilitatea (stare, termen, stoc, dată de expediere) se scrie DOAR dacă cererea o conține. Editorul
    // nou trimite doar câmpurile schimbate; fără această condiție, salvarea altui câmp (ex. titlul) recalcula
    // grupul din valorile existente și normaliza datele vechi (ex. precomandă: leadTimeDays / readyQty -> null).
    if (!["availability", "leadTimeDays", "readyQty", "nextShipDate"].some((key) => req.body?.[key] !== undefined)) {
      delete patch.availability;
      delete patch.leadTimeDays;
      delete patch.readyQty;
      delete patch.nextShipDate;
    }

    if (
      typeof req.body
        .acceptsCustom ===
      "boolean"
    ) {
      patch.acceptsCustom =
        req.body.acceptsCustom;
    }

    const hasOrderConfigurationUpdate =
      req.body.orderMode !==
        undefined ||
      req.body.optionsSchema !==
        undefined ||
      req.body.customSchema !==
        undefined ||
      req.body.repeatedGroups !==
        undefined ||
      req.body.quoteSchema !==
        undefined;

    if (
      hasOrderConfigurationUpdate
    ) {
      const orderConfig =
        normalizeOrderConfiguration(
          {
            orderMode:
              req.body
                .orderMode ??
              product.orderMode,

            optionsSchema:
              req.body
                .optionsSchema !==
              undefined
                ? carryCombinationOverrides(
                    req.body
                      .optionsSchema,
                    product.optionsSchema
                  )
                : product.optionsSchema,

            customSchema:
              req.body
                .customSchema ??
              product.customSchema,

            repeatedGroups:
              req.body
                .repeatedGroups ??
              product.repeatedGroups,

            quoteSchema:
              req.body
                .quoteSchema ??
              product.quoteSchema,
          }
        );

      if (
        orderConfig.error
      ) {
        return res
          .status(400)
          .json(productValidationBody(orderConfig.error, { message: orderConfig.message, errors: orderConfig.errors }));
      }

      patch.orderMode =
        orderConfig.orderMode;

      patch.optionsSchema =
        orderConfig.optionsSchema;

      patch.customSchema =
        orderConfig.customSchema;

      patch.repeatedGroups =
        orderConfig.repeatedGroups;

      patch.quoteSchema =
        orderConfig.quoteSchema;
    }

    /*
     * VISIBILITY CONTROL
     */
    if (
      typeof req.body
        .isActive ===
      "boolean"
    ) {
      patch.isActive =
        req.body.isActive;
    }

    if (
      typeof req.body
        .isHidden ===
      "boolean"
    ) {
      patch.isHidden =
        req.body.isHidden;
    }

    /*
     * MODERATION ONLY IF CONTENT CHANGED
     */
    const contentFieldsChanged =
      req.body.title !==
        undefined ||
      req.body.description !==
        undefined ||
      req.body.price !==
        undefined ||
      req.body.images !==
        undefined ||
      req.body.category !==
        undefined ||
      req.body.color !==
        undefined ||
      req.body.materialMain !==
        undefined ||
      req.body.technique !==
        undefined ||
      req.body.styleTags !==
        undefined ||
      req.body.occasionTags !==
        undefined ||
      req.body.dimensions !==
        undefined ||
      req.body.careInstructions !==
        undefined ||
      req.body.specialNotes !==
        undefined ||
      req.body.orderMode !==
        undefined ||
      req.body.optionsSchema !==
        undefined ||
      req.body.customSchema !==
        undefined ||
      req.body.repeatedGroups !==
        undefined ||
      req.body.quoteSchema !==
        undefined;

    /*
     * Frontendul retrimite des tot payload-ul (inclusiv câmpuri
     * neschimbate, ex. la o modificare de stoc). Un produs deja APPROVED
     * nu mai e retrimis la verificare dacă niciun câmp de conținut nu
     * s-a schimbat efectiv. Altfel -> moderare (AI cu cache).
     */
    const keepExistingApproval =
      contentFieldsChanged &&
      product.moderationStatus ===
        "APPROVED" &&
      !hasActualContentChange(
        product,
        patch,
        MODERATED_CONTENT_FIELDS
      );

    /*
     * „Modificări solicitate” de admin, încă neconfirmate: vendorul poate
     * salva de mai multe ori, produsul rămâne CHANGES_REQUESTED (cu
     * mesajul adminului) până la „Am făcut modificările”, care îl
     * retrimite la verificare (confirmProductChanges).
     */
    const awaitingVendorChanges =
      product.moderationStatus ===
        "CHANGES_REQUESTED" &&
      isAwaitingVendorChanges(product);

    const shouldModerate =
      contentFieldsChanged &&
      !keepExistingApproval &&
      !awaitingVendorChanges;

    // un produs respins / cu modificări cerute de un ADMIN nu se poate
    // auto-aproba la nicio retrimitere până nu îl aprobă un admin
    // (inclusiv un produs aprobat, rămas vizibil, cu solicitare deschisă)
    const previouslyRejectedByAdmin =
      isAdminReviewRequired(product) ||
      isAwaitingVendorChanges(product);

    if (
      shouldModerate
    ) {
      patch.moderationStatus =
        "PENDING";

      patch.moderationMessage =
        null;

      patch.submittedAt =
        new Date();

      patch.reviewedAt = null;

      patch.reviewedByUserId =
        null;

      patch.approvedAt = null;
    }

    console.info(
      "[PRODUCT UPDATE]",
      {
        productId: id,

        imagesReceived:
          req.body.images
            ?.length || 0,

        imagesSaved:
          patch.images
            ?.length ??
          product.images
            ?.length ??
          0,

        requestedOrderMode,

        priceCents:
          patch.priceCents ??
          product.priceCents,
      }
    );

    /*
     * Contact info guard - doar câmpurile care CHIAR se schimbă (un
     * text vechi retrimis neschimbat nu blochează, ex., o editare de
     * stoc; conținutul vechi e tratat prin audit + notificare).
     */
    const contactIssues = checkPublicFields({
      entityType: "PRODUCT",
      entityId: id,
      fields: pickChangedGuardedFields(
        "PRODUCT",
        req.body || {},
        product
      ),
    });

    if (contactIssues.length) {
      return res
        .status(422)
        .json(
          buildContactInfoErrorBody(
            contactIssues
          )
        );
    }

    /*
     * Declarația GPSR per produs: cerută DOAR dacă produsul rămâne / devine
     * vizibil și (a) se schimbă datele producătorului sau de siguranță, ori
     * (b) devine vizibil acum, fără o declarație pentru datele curente
     * (produsele vechi, create înainte de regulă, nu sunt blocate la (b)).
     * Editările minore (preț, stoc, text etc.) nu cer nimic.
     * O confirmare trimisă se înregistrează în aceeași tranzacție cu salvarea.
     */
    const gpsrVendor = product.service?.vendor ?? null;
    const gpsrAfter = { ...product, ...patch };
    const fpBefore = gpsrFingerprints(product, gpsrVendor);
    const fpAfter = gpsrFingerprints(gpsrAfter, gpsrVendor);
    const gpsrDataChanged =
      fpBefore.manufacturerHash !== fpAfter.manufacturerHash || fpBefore.safetyHash !== fpAfter.safetyHash;
    const visibleBefore = product.isActive !== false && !product.isHidden;
    const visibleAfter = gpsrAfter.isActive !== false && !gpsrAfter.isHidden;
    const gpsrConfirmation = parseGpsrConfirmation(req.body);

    if (gpsrConfirmation.staleVersion) {
      return res.status(409).json(gpsrConfirmationErrorBody(gpsrConfirmation));
    }

    if (
      visibleAfter &&
      !gpsrConfirmation.provided &&
      (gpsrDataChanged || (!visibleBefore && isGpsrDeclarationRequired(product)))
    ) {
      const declarations = await prisma.productGpsrDeclaration.findMany({
        where: { productId: id, noticeVersion: CURRENT_GPSR_NOTICE_VERSION },
        select: { noticeVersion: true, manufacturerHash: true, safetyHash: true },
      });
      if (!hasCurrentGpsrDeclaration({ product: gpsrAfter, vendor: gpsrVendor, declarations })) {
        return res.status(409).json(
          gpsrConfirmationErrorBody(gpsrConfirmation, { reason: gpsrDataChanged ? "gpsr_data_changed" : "publication" })
        );
      }
    }

    let gpsrDeclarationRecorded = false;

    /*
     * Reevaluare LOCALĂ (cache AI) când vendorul completează GPSR-ul unui
     * produs PENDING oprit exclusiv de GPSR - calculată ÎNAINTE de salvare
     * (depinde doar de starea veche + patch), ca să poată intra în coadă
     * în aceeași tranzacție.
     */
    const gpsrReevaluation =
      !shouldModerate &&
      needsGpsrReevaluation(
        product,
        pickGpsrPatchFromBody(
          req.body || {}
        )
      );

    // moderarea în coadă (asincron) doar cu flag + tabele; altfel, sincron ca înainte
    const queueModeration = await shouldQueueModeration(prisma);
    let moderationQueued = false;

    // Târg Artfest: preț blocat după termen / unicat rezervat la târg
    const updated =
      await guardedProductUpdate(id, patch, async (outerDb) => {
        // salvarea + declarația GPSR + jobul de moderare: atomic (tranzacție proprie dacă nu suntem deja într-una)
        if ((gpsrConfirmation.provided || queueModeration) && typeof outerDb.$transaction === "function") {
          return outerDb.$transaction((tx) => writeWithDeclaration(tx));
        }
        return writeWithDeclaration(outerDb);
      });

    async function writeWithDeclaration(db) {
        const saved = await db.product.update(
          {
            where: { id },
            data: patch,
            include: {
              additionalCategories: true,
            },
          }
        );
        if (gpsrConfirmation.provided && gpsrVendor?.id) {
          const result = await recordGpsrDeclaration(db, {
            product: saved,
            vendor: gpsrVendor,
            userId: req.user.sub,
            source: gpsrConfirmation.source,
          });
          gpsrDeclarationRecorded = result.created || Boolean(result.declaration);
        }
        // coada: jobul în ACEEAȘI tranzacție cu salvarea (aceleași declanșatoare ca moderarea sincronă)
        if (
          queueModeration &&
          (shouldModerate ||
            gpsrReevaluation ||
            (gpsrDeclarationRecorded && isBlockedOnlyByGpsrDeclaration(product.aiModeration)))
        ) {
          await enqueueModerationJob(db, {
            product: saved,
            reason: shouldModerate ? "update" : "gpsr",
            previouslyRejectedByAdmin,
          });
          moderationQueued = true;
        }
        return saved;
    }

    /*
     * Moderare AI doar dacă s-a schimbat conținut relevant. Imaginile
     * deja analizate (același URL) și clasificarea (același text +
     * aceeași imagine principală) sunt reutilizate din aiModeration,
     * fără apel AI nou.
     *
     * + reevaluare LOCALĂ când vendorul completează GPSR-ul unui produs
     * PENDING oprit exclusiv de GPSR (cache AI -> 0 apeluri OpenAI;
     * dacă acum e complet, devine APPROVED automat).
     * (gpsrReevaluation e calculat înainte de salvare, mai sus.)
     */

    // produs PENDING oprit doar de lipsa declarației: după confirmare se reevaluează (cache AI)
    const declarationReevaluation =
      !shouldModerate &&
      gpsrDeclarationRecorded &&
      isBlockedOnlyByGpsrDeclaration(product.aiModeration);

    const moderated =
      !moderationQueued &&
      (shouldModerate ||
        gpsrReevaluation ||
        declarationReevaluation)
        ? await moderateSavedProduct({
            prisma,
            product: updated,
            previous:
              product.aiModeration,
            previouslyRejectedByAdmin,
            client: openai,
          })
        : updated;

    // titlul pentru feed-ul Google: regenerat în fundal DOAR dacă datele
    // relevante s-au schimbat (hash) - nu blochează salvarea
    queueFeedTitleRefresh(updated.id);

    if (moderationQueued) kickProductModerationWorker();

    return res.json({
      ...mapProduct(moderated, product.service?.vendor ?? null),
      additionalCategories:
        additionalCategoryKeys(updated),
      ...(visibilityHeld ? { visibilityHeld: true } : {}),
      ...(moderationQueued ? { moderationQueued: true } : {}),
    });
  } catch (e) {
    if (sendFairLockError(res, e)) return;

    return sendProductServerError(
      res,
      "PUT /vendors/products/:id",
      e,
      "A apărut o eroare pe server și nu am putut confirma salvarea modificărilor."
    );
  }
}

async function deleteProduct(req, res) {
  try {
    const id = String(req.params.id);

    const product = await prisma.product.findUnique({
      where: { id },
      include: {
        service: {
          include: {
            vendor: true,
            type: true,
          },
        },
      },
    });

    if (!product) return res.status(404).json({ error: "not_found" });

    if (product.service?.vendor?.userId !== req.user.sub) {
      return res.status(403).json({ error: "forbidden" });
    }

    if (product.service?.type?.code !== "products") {
      return res.status(400).json({ error: "not_a_products_store" });
    }

    // Târg Artfest: produsul din inventarul activ nu se șterge
    await guardedProductDelete(id, (db) => db.product.delete({ where: { id } }));

    return res.json({ ok: true, deletedId: id });
  } catch (e) {
    if (sendFairLockError(res, e)) return;
    console.error("DELETE /vendors/products/:id error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}

/*
 * GET /api/vendor(s)/contact-info/issues - READ-ONLY. Lista LIVE a
 * textelor publice ale vendorului AUTENTIFICAT (magazine + produse) care
 * conțin date de contact externe - folosită de Asistent ca să le
 * parcurgă pe rând. Vendorul se deduce din sesiune, niciodată din
 * request. Nu modifică nimic.
 */
async function listContactInfoIssues(req, res) {
  try {
    const vendor = await prisma.vendor.findUnique({
      where: { userId: req.user.sub },
      select: { id: true },
    });

    if (!vendor) {
      return res.status(404).json({ error: "vendor_profile_missing" });
    }

    const issues = await scanVendorContactIssues({ vendorId: vendor.id });

    return res.json({ ok: true, vendorId: vendor.id, issues });
  } catch (e) {
    console.error("GET /vendors/contact-info/issues error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}

/* ================= Modificări solicitate (vendor) ================= */

/*
 * Pagina „Modificări solicitate” + „Am făcut modificările”. Datele vin
 * din câmpurile existente - vezi services/productChangeRequest.js.
 * Doar vendorul proprietar (403 pentru oricine altcineva).
 */
async function loadOwnedProductForChanges(id, userId) {
  const product = await prisma.product.findUnique({
    where: { id: String(id || "") },
    include: {
      service: {
        include: {
          vendor: true,
          type: true,
          profile: true,
        },
      },
    },
  });

  if (!product) return { status: 404, error: "not_found" };

  if (product.service?.vendor?.userId !== userId) {
    return { status: 403, error: "forbidden" };
  }

  if (product.service?.type?.code !== "products") {
    return { status: 400, error: "not_a_products_store" };
  }

  return { product };
}

async function buildChangeRequestPayload(product) {
  const changeRequest = summarizeChangeRequest(product);

  const history = await buildChangeRequestHistory(prisma, {
    vendorId: product.service?.vendorId,
    product,
  });

  return {
    product: {
      id: product.id,
      title: product.title,
      image: Array.isArray(product.images) && product.images.length ? product.images[0] : null,
      moderationStatus: product.moderationStatus,
      stage: changeRequest?.stage || product.moderationStatus,
      isHidden: !!product.isHidden,
      isActive: !!product.isActive,
      storeSlug: product.service?.profile?.slug || null,
      storeName: product.service?.profile?.displayName || product.service?.vendor?.displayName || "",
      // GPSR „Eu sunt producătorul”: editorul citește sursa centrală
      // (GET /api/vendors/me/gpsr-manufacturer), nu datele magazinului
      // solicitările vechi (fără motive) au doar textul acesta
      moderationMessage: product.moderationMessage || null,
      moderationReport: buildVendorModerationReport(
        product.aiModeration,
        product.moderationStatus,
        product.reviewedByUserId,
        product
      ),
    },
    changeRequest,
    canConfirm: isAwaitingVendorChanges(product),
    history,
  };
}

async function getProductChangeRequest(req, res) {
  try {
    const { product, status, error } = await loadOwnedProductForChanges(req.params.id, req.user.sub);
    if (error) return res.status(status).json({ error });

    return res.json(await buildChangeRequestPayload(product));
  } catch (e) {
    console.error("GET /vendors/products/:id/change-request error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}

/*
 * „Am făcut modificările” - idempotent:
 *  - CHANGES_REQUESTED -> PENDING (+ aiModeration.adminReviewRequired),
 *    cu verificarea automată a imaginilor care nu a rulat la salvări;
 *  - produs rămas vizibil (APPROVED) / deja PENDING -> statusul rămâne;
 *  - confirmarea e scrisă pe solicitare + pe notificarea ei (istoric);
 *  - adminii primesc câte o notificare (dedupe per solicitare).
 * Dacă verificarea automată blochează (ex. telefon într-o imagine),
 * solicitarea rămâne deschisă și adminul NU e notificat.
 */
async function confirmProductChanges(req, res) {
  try {
    const { product, status, error } = await loadOwnedProductForChanges(req.params.id, req.user.sub);
    if (error) return res.status(status).json({ error });

    const changeRequest = getChangeRequest(product);

    if (!changeRequest || changeRequest.resolvedAt) {
      return res.status(409).json({
        error: "no_open_change_request",
        message: "Nu există modificări solicitate deschise pentru acest produs.",
      });
    }

    if (changeRequest.confirmedAt) {
      return res.json({ ok: true, alreadyConfirmed: true, ...(await buildChangeRequestPayload(product)) });
    }

    const now = new Date();
    const confirmed = { ...changeRequest, confirmedAt: now.toISOString() };
    const resubmit = product.moderationStatus === "CHANGES_REQUESTED";

    // updatedAt = blocare optimistă: din două click-uri simultane câștigă unul
    const confirmWrite = {
      where: { id: product.id, updatedAt: product.updatedAt },
      data: {
        aiModeration: {
          ...(product.aiModeration && typeof product.aiModeration === "object" ? product.aiModeration : {}),
          adminReviewRequired: true,
          changeRequest: confirmed,
        },
        ...(resubmit
          ? {
              moderationStatus: "PENDING",
              submittedAt: now,
              reviewedAt: null,
              reviewedByUserId: null,
              approvedAt: null,
            }
          : {}),
      },
    };

    /*
     * Coada activă: confirmarea + jobul de verificare (reason "resubmit") în
     * ACEEAȘI tranzacție; răspunsul nu mai așteaptă AI. Procesorul aplică
     * aceleași reguli ca mai jos: blocare -> solicitarea se redeschide, fără
     * notificarea adminilor; altfel -> confirmarea pe notificare + adminii
     * notificați (services/productModerationQueue.js).
     */
    if (resubmit && (await shouldQueueModeration(prisma))) {
      const queued = await prisma.$transaction(async (tx) => {
        const written = await tx.product.updateMany(confirmWrite);
        if (written.count === 0) return false;
        const saved = await tx.product.findUnique({ where: { id: product.id } });
        await enqueueModerationJob(tx, { product: saved, reason: "resubmit", previouslyRejectedByAdmin: true });
        return true;
      });

      if (queued) {
        kickProductModerationWorker();
        const current = (await loadOwnedProductForChanges(product.id, req.user.sub)).product;
        return res.json({ ok: true, verificationPending: true, ...(await buildChangeRequestPayload(current)) });
      }

      const { product: fresh } = await loadOwnedProductForChanges(product.id, req.user.sub);
      return res.json({
        ok: true,
        alreadyConfirmed: Boolean(getChangeRequest(fresh)?.confirmedAt),
        ...(await buildChangeRequestPayload(fresh)),
      });
    }

    const result = await prisma.product.updateMany(confirmWrite);

    if (result.count === 0) {
      const { product: fresh } = await loadOwnedProductForChanges(product.id, req.user.sub);

      return res.json({
        ok: true,
        alreadyConfirmed: Boolean(getChangeRequest(fresh)?.confirmedAt),
        ...(await buildChangeRequestPayload(fresh)),
      });
    }

    let current = (await loadOwnedProductForChanges(product.id, req.user.sub)).product;

    if (resubmit) {
      await moderateSavedProduct({
        prisma,
        product: current,
        previous: product.aiModeration,
        previouslyRejectedByAdmin: true,
        client: openai,
      });

      current = (await loadOwnedProductForChanges(product.id, req.user.sub)).product;

      if (current.moderationStatus === "CHANGES_REQUESTED") {
        // blocat de verificarea automată -> solicitarea rămâne deschisă
        await prisma.product.update({
          where: { id: product.id },
          data: {
            aiModeration: {
              ...current.aiModeration,
              changeRequest: { ...confirmed, confirmedAt: null },
            },
          },
        });

        current = (await loadOwnedProductForChanges(product.id, req.user.sub)).product;

        return res.json({ ok: false, blocked: true, ...(await buildChangeRequestPayload(current)) });
      }
    }

    const notification = await prisma.notification.findUnique({
      where: { dedupeKey: changeRequestNotificationKey(product.id, changeRequest.id) },
      select: { id: true, meta: true },
    });

    if (notification) {
      await prisma.notification.update({
        where: { id: notification.id },
        data: { meta: { ...(notification.meta || {}), confirmedAt: confirmed.confirmedAt } },
      });
    }

    await notifyAdminsProductChangesDone({
      product: current,
      changeRequest: confirmed,
      storeName: current.service?.profile?.displayName || current.service?.vendor?.displayName || "",
    }).catch((e) => {
      console.error("notify admins product changes done error:", e);
    });

    return res.json({ ok: true, ...(await buildChangeRequestPayload(current)) });
  } catch (e) {
    console.error("POST /vendors/products/:id/changes-done error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}

/* ================= Verificare solicitată de vendor ================= */

/*
 * „Trimite la verificare Artfest” - opțional, separat de moderare (nu
 * schimbă moderationStatus). Vezi services/productReviewRequest.js.
 */
function reviewRequestPayload(product) {
  const blocker = isReviewRequestOpen(product)
    ? null
    : reviewRequestBlocker({ awaitingVendorChanges: isAwaitingVendorChanges(product) });

  return {
    reviewRequest: summarizeReviewRequest(product),
    canRequest: !isReviewRequestOpen(product) && !blocker,
    blocker: blocker?.message || null,
  };
}

async function getProductReviewRequest(req, res) {
  try {
    const { product, status, error } = await loadOwnedProductForChanges(req.params.id, req.user.sub);
    if (error) return res.status(status).json({ error });

    return res.json({ ok: true, ...reviewRequestPayload(product) });
  } catch (e) {
    console.error("GET /vendors/products/:id/review-request error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}

/*
 * Idempotent: cât timp există o solicitare deschisă, un nou click (sau un
 * dublu-click simultan) o întoarce pe cea existentă - o singură solicitare,
 * o singură notificare per admin.
 */
async function createProductReviewRequest(req, res) {
  try {
    const note = String(req.body?.note ?? "").trim();

    if (note.length > REVIEW_REQUEST_NOTE_MAX) {
      return res.status(400).json({
        error: "review_note_too_long",
        message: `Mesajul poate avea cel mult ${REVIEW_REQUEST_NOTE_MAX} de caractere.`,
      });
    }

    let { product, status, error } = await loadOwnedProductForChanges(req.params.id, req.user.sub);
    if (error) return res.status(status).json({ error });

    // o reîncercare dacă produsul a fost salvat între timp (updatedAt diferit)
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (isReviewRequestOpen(product)) {
        return res.json({ ok: true, alreadyRequested: true, ...reviewRequestPayload(product) });
      }

      const blocker = reviewRequestBlocker({ awaitingVendorChanges: isAwaitingVendorChanges(product) });
      if (blocker) return res.status(409).json(blocker);

      const reviewRequest = createReviewRequest({
        note,
        vendorUserId: req.user.sub,
        // doar pentru cererea explicită din Smart Listing și doar dacă produsul e deja privat
        holdPrivate: req.body?.holdPrivate === true && isProductFullyPrivate(product),
      });

      // updatedAt = blocare optimistă: din două click-uri simultane câștigă unul
      const result = await prisma.product.updateMany({
        where: { id: product.id, updatedAt: product.updatedAt },
        data: { aiModeration: withReviewRequest(product.aiModeration, reviewRequest) },
      });

      const fresh = (await loadOwnedProductForChanges(product.id, req.user.sub)).product;

      if (result.count === 0) {
        product = fresh;
        continue;
      }

      await notifyAdminsProductReviewRequested({
        product: fresh,
        reviewRequest: getReviewRequest(fresh),
        storeName: fresh.service?.profile?.displayName || fresh.service?.vendor?.displayName || "",
      }).catch((e) => {
        console.error("notify admins product review requested error:", e);
      });

      return res.status(201).json({ ok: true, ...reviewRequestPayload(fresh) });
    }

    return res.status(409).json({
      error: "product_busy",
      message: "Produsul tocmai a fost modificat. Încearcă din nou.",
    });
  } catch (e) {
    console.error("POST /vendors/products/:id/review-request error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}

/*
 * Verificarea AI de dinainte de publicare - DOAR recomandări subiective
 * (descriere neclară, categorie posibil nepotrivită, contradicții,
 * informații lipsă). Verificările structurale sunt deterministe, în
 * editor (frontend/src/utils/productPublishCheck.js). Nu aruncă: AI
 * indisponibil -> { available: false }, editorul continuă fără ea.
 */
async function publishAiCheck(req, res) {
  try {
    const vendor = await prisma.vendor.findUnique({
      where: { userId: req.user.sub },
      select: { id: true },
    });

    if (!vendor) {
      return res.status(404).json({ error: "vendor_profile_missing" });
    }

    const ai = await runPublishAiCheck({
      vendorId: vendor.id,
      draft: req.body?.draft,
      client: openai,
    });

    return res.json({ ok: true, ai });
  } catch (e) {
    console.error("POST /vendors/products/publish-check/ai error:", e);
    return res.json({ ok: true, ai: { available: false, reason: "error", recommendations: [] } });
  }
}

/* ================= Mount routes ================= */

router.get("/public/store/:slug/products", publicListProducts);

/*
 * Simularea comenzii din editor: configurația din formular (nesalvată) + produsul salvat (stocul pe
 * variante, starea publicării), prin regulile reale ale coșului. Produsul, dacă e trimis, trebuie să fie
 * al vânzătorului. Nicio scriere.
 */
async function simulateOrder(req, res) {
  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    let saved = {};
    const productId = typeof body.productId === "string" ? body.productId.trim() : "";
    if (productId) {
      const product = await prisma.product.findUnique({
        where: { id: productId },
        select: {
          id: true,
          priceCents: true,
          orderMode: true,
          availability: true,
          readyQty: true,
          leadTimeDays: true,
          stockScope: true,
          variantPoolQty: true,
          optionsSchema: true,
          customSchema: true,
          repeatedGroups: true,
          isActive: true,
          isHidden: true,
          moderationStatus: true,
          service: { select: { vendor: { select: { userId: true } } } },
        },
      });
      if (!product) return res.status(404).json({ error: "not_found" });
      if (product.service?.vendor?.userId !== req.user.sub) return res.status(403).json({ error: "forbidden" });
      const { service, ...rest } = product;
      saved = rest;
    }
    const draft = body.draft && typeof body.draft === "object" ? body.draft : {};
    const choice = body.choice && typeof body.choice === "object" ? body.choice : {};
    const result = await simulateProductOrder({ saved, draft, choice, db: prisma });
    return res.json(result);
  } catch (error) {
    console.error("[product order simulation]", error?.message || error);
    return res.status(500).json({ error: "simulation_failed", message: "Verificarea nu a reușit. Încearcă din nou." });
  }
}

function registerProductRoutes(prefix) {
  router.get(
    `/${prefix}/store/:slug/products`,
    authRequired,
    enforceTokenVersion,
    vendorAccessRequired,
    listVendorProducts
  );

  router.get(`/${prefix}/products/:id`, authRequired, enforceTokenVersion, vendorAccessRequired, getProduct);

  router.get(
    `/${prefix}/products/:id/change-request`,
    authRequired,
    enforceTokenVersion,
    vendorAccessRequired,
    getProductChangeRequest
  );

  router.post(
    `/${prefix}/products/:id/changes-done`,
    authRequired,
    enforceTokenVersion,
    vendorAccessRequired,
    confirmProductChanges
  );

  router.get(
    `/${prefix}/products/:id/review-request`,
    authRequired,
    enforceTokenVersion,
    vendorAccessRequired,
    getProductReviewRequest
  );

  router.post(
    `/${prefix}/products/:id/review-request`,
    authRequired,
    enforceTokenVersion,
    vendorAccessRequired,
    createProductReviewRequest
  );

  router.post(
    `/${prefix}/products/publish-check/ai`,
    authRequired,
    enforceTokenVersion,
    vendorAccessRequired,
    publishAiCheck
  );

  router.get(
    `/${prefix}/contact-info/issues`,
    authRequired,
    enforceTokenVersion,
    vendorAccessRequired,
    listContactInfoIssues
  );

  router.post(`/${prefix}/store/:slug/products`, authRequired, enforceTokenVersion, vendorAccessRequired, createProduct);

  router.get(
    `/${prefix}/store/:slug/products/limits`,
    authRequired,
    enforceTokenVersion,
    vendorAccessRequired,
    getProductLimits
  );

  router.get(
    `/${prefix}/store/:slug/products/pricing`,
    authRequired,
    enforceTokenVersion,
    vendorAccessRequired,
    getProductPricing
  );
router.post(
  `/${prefix}/store/:slug/products/price-suggestion`,
  authRequired,
  enforceTokenVersion,
  vendorAccessRequired,
  suggestProductPrice
);
  // „Încearcă produsul ca un client”: doar citire (nu creează coș, comenzi sau rezervări)
  router.post(`/${prefix}/products/order-simulation`, authRequired, enforceTokenVersion, vendorAccessRequired, simulateOrder);

  router.put(`/${prefix}/products/:id`, authRequired, enforceTokenVersion, vendorAccessRequired, updateProduct);

  router.delete(`/${prefix}/products/:id`, authRequired, enforceTokenVersion, vendorAccessRequired, deleteProduct);
}

registerProductRoutes("vendors");
registerProductRoutes("vendor");

router.get("/products/:id", authRequired, enforceTokenVersion, vendorAccessRequired, getProduct);

export default router;