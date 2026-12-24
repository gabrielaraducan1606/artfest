import { ProductLimitError, assertProductCreationAllowed, productLimitErrorBody } from "../services/productLimits.js";
import { Router } from "express";
import { prisma } from "../db.js";
import { authRequired } from "../api/auth.js";
import {
  CATEGORY_SET,
  additionalCategoryKeys,
  productCategoryWhere,
} from "../constants/categories.js";
import { COLOR_SET } from "../constants/colors.js";
import { getActivePlanForVendor } from "../services/effectivePlan.js";
import { notifyVendorOnProductModeration } from "../services/notifications.js";
import { sendVendorProductChangesRequestedEmail } from "../lib/mailer.js";
import {
  CHANGE_REQUEST_NOTE_MAX,
  buildChangeRequestHistory,
  buildChangeRequestMessage,
  createChangeRequest,
  normalizeReasons,
  reasonLabels,
  resolveChangeRequestPatch,
  summarizeChangeRequest,
  vendorChangeRequestPath,
  withChangeRequest,
} from "../services/productChangeRequest.js";
import {
  OPEN_REVIEW_REQUEST_WHERE,
  getReviewRequest,
  resolveReviewRequestPatch,
  summarizeReviewRequest,
} from "../services/productReviewRequest.js";
import {
  isGpsrComplete,
  getGpsrMissingFields,
  buildGpsrIncompleteWhere,
  buildPublicGpsrInfo,
  getVendorGpsrManufacturer,
  VENDOR_GPSR_SELECT,
} from "../lib/gpsrCompliance.js";
import { gpsrDeclarationAllowsPublication } from "../lib/gpsrDeclaration.js";
import { adminGpsrFilterWhere } from "../services/gpsrAdmin.js";
import {
  guardedProductDelete,
  guardedProductUpdate,
  sendFairLockError,
} from "../services/fairProductLock.js";
import { simulateProductOrder } from "../services/productOrderSimulation.js";
const router = Router();

/* ================= Helpers comune ================= */

/*
 * (audit 2026-09-16) - fostă vendorAccessRequired locală, nefolosită
 * de nicio rută din acest fișier (doar adminRequired e aplicat mai
 * jos) - eliminată ca dead code, fără efect funcțional.
 */

async function adminRequired(req, res, next) {
  try {
    const roleFromToken = String(req.user?.role || "").toUpperCase();

    if (roleFromToken === "ADMIN") return next();

    const userId = req.user?.sub || req.user?.id;

    if (!userId) {
      return res.status(403).json({ error: "forbidden" });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true },
    });

    if (String(user?.role || "").toUpperCase() === "ADMIN") {
      req.user.role = "ADMIN";
      return next();
    }

    return res.status(403).json({
      error: "forbidden",
      currentRole: user?.role || req.user?.role || null,
    });
  } catch (e) {
    console.error("adminRequired error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}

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

async function getProductsServiceBySlugForAdmin(slug) {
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

  return { service: svc, profile };
}

// `vendor` = sursa centrală GPSR (Vendor.gpsrManufacturer*), implicit p.service.vendor
function mapProduct(p, vendor = p?.service?.vendor ?? null) {
  return {
    id: p.id,
    title: p.title,
    description: p.description || "",
    price: Math.round(p.priceCents) / 100,
    images: Array.isArray(p.images) ? p.images : [],
    videoUrl: p.videoUrl || null,
    videoMuted: !!p.videoMuted,
    currency: p.currency || "RON",
    isActive: p.isActive,
    isHidden: !!p.isHidden,
    category: p.category || null,
    color: p.color || null,

    availability: p.availability ? String(p.availability).toUpperCase() : null,
    leadTimeDays: p.leadTimeDays ?? null,
    readyQty: p.readyQty ?? null,
    nextShipDate: p.nextShipDate ?? null,
    acceptsCustom: !!p.acceptsCustom,

    materialMain: p.materialMain || null,
    technique: p.technique || null,
    styleTags: Array.isArray(p.styleTags) ? p.styleTags : [],
    occasionTags: Array.isArray(p.occasionTags) ? p.occasionTags : [],

    dimensions: p.dimensions || null,
    // profil logistic (produsul ambalat) - editabil din Admin
    shippingWeightGrams: p.shippingWeightGrams ?? null,
    shippingLengthCm: p.shippingLengthCm ?? null,
    shippingWidthCm: p.shippingWidthCm ?? null,
    shippingHeightCm: p.shippingHeightCm ?? null,
    careInstructions: p.careInstructions || null,
    specialNotes: p.specialNotes || null,

    moderationStatus: p.moderationStatus || "PENDING",
    moderationMessage: p.moderationMessage || null,
    submittedAt: p.submittedAt || null,
    reviewedAt: p.reviewedAt || null,
    reviewedByUserId: p.reviewedByUserId || null,
    approvedAt: p.approvedAt || null,

    createdAt: p.createdAt,
    updatedAt: p.updatedAt,

    /*
     * GPSR (Regulamentul UE 2023/988) - vezi src/lib/gpsrCompliance.js.
     * Admin este read-only aici - nu completează date în locul
     * vendorului, doar vede starea.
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
  };
}

// produs proaspăt creat/actualizat (fără relații) + sursa centrală GPSR
async function mapProductWithVendorGpsr(p) {
  const row = await prisma.product.findUnique({
    where: { id: p.id },
    select: { service: { select: { vendor: { select: VENDOR_GPSR_SELECT } } } },
  });
  return mapProduct(p, row?.service?.vendor ?? null);
}

function mapAdminProduct(p) {
  const service = p.service;
  const vendor = service?.vendor;
  const profile = service?.profile;

  return {
    ...mapProduct(p),

    /*
     * GPSR - exact ce vede clientul pe pagina produsului (aceeași funcție
     * ca GET /api/public/products/:id) + sursa centrală a vendorului
     * pentru „Eu sunt producătorul”. Fără surse legacy (address/profil).
     */
    publicGpsr: buildPublicGpsrInfo(p, vendor),
    gpsrManufacturer: {
      name: vendor?.gpsrManufacturerName || "",
      address: vendor?.gpsrManufacturerAddress || "",
      email: vendor?.gpsrManufacturerEmail || "",
      complete: Boolean(getVendorGpsrManufacturer(vendor)),
    },

    // categoriile suplimentare (doar când relația e încărcată)
    ...(Array.isArray(p.additionalCategories)
      ? { additionalCategories: additionalCategoryKeys(p) }
      : {}),

    // verdict complet al moderării AI (per imagine, clasificare, motive
    // interne) - doar pentru admin, vezi services/productAiModeration.js
    aiModeration: p.aiModeration || null,

    // solicitarea de modificări curentă (stage REREVIEW = „De reverificat”)
    changeRequest: summarizeChangeRequest(p),

    // „Verificare solicitată de vendor” (voluntar, separat de moderare)
    reviewRequest: summarizeReviewRequest(p),

    service: {
      id: service?.id || null,
      vendorId: service?.vendorId || null,
      type: service?.type?.code || null,
      status: service?.status || null,
      isActive: !!service?.isActive,
      slug: profile?.slug || null,
      displayName: profile?.displayName || vendor?.displayName || "",
      city: profile?.city || service?.city || vendor?.city || "",
      email: profile?.email || vendor?.email || "",
      phone: profile?.phone || vendor?.phone || "",
      logoUrl: profile?.logoUrl || vendor?.logoUrl || "",
      coverUrl: profile?.coverUrl || vendor?.coverUrl || "",
      address: profile?.address || vendor?.address || "",
      website: profile?.website || vendor?.website || "",
    },

    vendor: {
      id: vendor?.id || service?.vendorId || null,
      userId: vendor?.userId || null,
      displayName: vendor?.displayName || profile?.displayName || "",
      email: vendor?.email || profile?.email || "",
      phone: vendor?.phone || profile?.phone || "",
      city: vendor?.city || profile?.city || service?.city || "",
      logoUrl: vendor?.logoUrl || profile?.logoUrl || "",
      coverUrl: vendor?.coverUrl || profile?.coverUrl || "",
      address: vendor?.address || profile?.address || "",
      website: vendor?.website || profile?.website || "",
      isActive: vendor?.isActive ?? false,
      createdAt: vendor?.createdAt || null,
      stripeConnectStatus: vendor?.stripeConnectStatus || null,
      stripeChargesEnabled: !!vendor?.stripeChargesEnabled,
      stripePayoutsEnabled: !!vendor?.stripePayoutsEnabled,
      stripeDetailsSubmitted: !!vendor?.stripeDetailsSubmitted,
    },
  };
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

/* ================= Subscription / plan helpers ================= */

async function resolveProductLimitForVendor({ vendorId }) {
  const [plan, vendor] = await Promise.all([
    getActivePlanForVendor(vendorId),
    prisma.vendor.findUnique({
      where: { id: vendorId },
      select: { productLimitOverride: true },
    }),
  ]);

  let limit;

  if (vendor?.productLimitOverride === -1) {
    limit = null;
  } else if (typeof vendor?.productLimitOverride === "number") {
    limit = vendor.productLimitOverride;
  } else {
    limit = plan?.maxProducts ?? null;
  }

  return {
    plan,
    limit,
    override: vendor?.productLimitOverride ?? null,
  };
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

    if (category) where.category = String(category);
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
      orderBy: buildProductOrderBy(sort),
      take: pageSize + 1,
      ...(cursorObj ? { cursor: cursorObj, skip: 1 } : {}),
    });

    const hasMore = items.length > pageSize;
    const slice = hasMore ? items.slice(0, pageSize) : items;

    res.set("Cache-Control", "public, max-age=0, must-revalidate");

    return res.json({
      items: slice.map(mapProduct),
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

    const items = await prisma.product.findMany({
      where,
      orderBy: buildProductOrderBy(sort),
      take: pageSize,
    });

    return res.json({
      store: {
        id: service.id,
        vendorId: service.vendorId,
        slug,
        status: service.status,
        isActive: !!service.isActive,
      },
      items: items.map(mapProduct),
      total: items.length,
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

    return res.json({
      ...mapProduct(p),
      ownerVendorId: p.service.vendorId,
      vendor: {
        id: p.service.vendor.id,
        displayName: p.service.profile?.displayName || p.service.vendor.displayName || "",
        slug: p.service.profile?.slug || null,
        city: p.service.profile?.city || p.service.vendor.city || "",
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

async function createProduct(req, res) {
  try {
    const slug = String(req.params.slug || "").trim().toLowerCase();
    const { service, error, status } = await getOwnedProductsServiceBySlug(slug, req.user.sub);

    if (error) return res.status(status).json({ error });

    const limitCheck = await checkProductLimitForService({
      serviceId: service.id,
      vendorId: service.vendorId,
    });

    if (!limitCheck.ok) {
      return res.status(402).json({ ...limitCheck, ...productLimitErrorBody(limitCheck) });
    }

    const {
      title,
      description = "",
      price,
      images = [],
      currency = "RON",
      category = null,
      color = null,
      availability,
      leadTimeDays,
      readyQty,
      nextShipDate,
      acceptsCustom = false,
      materialMain,
      technique,
      styleTags,
      occasionTags,
      dimensions,
      careInstructions,
      specialNotes,
    } = req.body || {};

    if (!title || typeof title !== "string" || !title.trim()) {
      return res.status(400).json({ error: "invalid_title" });
    }

    const priceNum = Number(price);
    if (!Number.isFinite(priceNum) || priceNum < 0) {
      return res.status(400).json({ error: "invalid_price" });
    }

    const priceCents = Math.round(priceNum * 100);
    const imgs = Array.isArray(images) ? images.slice(0, 12).map((s) => String(s)) : [];

    let cat = null;
    if (category != null && String(category).trim() !== "") {
      const c = String(category).trim();
      if (!CATEGORY_SET.has(c)) {
        return res.status(400).json({ error: "invalid_category" });
      }
      cat = c;
    }

    let colorCode = null;
    if (color != null && String(color).trim() !== "") {
      const c = String(color).trim();
      if (COLOR_SET.has(c)) {
        colorCode = c;
      } else {
        console.warn("Unknown color code from payload:", c);
        colorCode = null;
      }
    }

    const availNorm = normalizeAvailabilityPayload(
      { availability, leadTimeDays, readyQty, nextShipDate },
      null
    );

    if (availNorm.error) {
      return res.status(400).json({ error: availNorm.error });
    }

    let created;
    try {
    created = await prisma.$transaction(async (tx) => {
      await assertProductCreationAllowed(tx, { serviceId: service.id, vendorId: service.vendorId });
      return tx.product.create({
      data: {
        serviceId: service.id,
        title: title.trim(),
        description: String(description || ""),
        priceCents,
        currency: String(currency || "RON"),
        images: imgs,

        isActive: false,
        isHidden: true,
        moderationStatus: "PENDING",
        moderationMessage: null,
        submittedAt: new Date(),
        reviewedAt: null,
        reviewedByUserId: null,
        approvedAt: null,

        category: cat,
        color: colorCode,
        availability: availNorm.availability,
        leadTimeDays: availNorm.leadTimeDays,
        readyQty: availNorm.readyQty,
        nextShipDate: availNorm.nextShipDate,
        acceptsCustom: !!acceptsCustom,
        materialMain: materialMain ? String(materialMain).trim() : null,
        technique: technique ? String(technique).trim() : null,
        styleTags: normalizeTags(styleTags),
        occasionTags: normalizeTags(occasionTags),
        dimensions: dimensions ? String(dimensions).trim() : null,
        careInstructions: careInstructions ? String(careInstructions) : null,
        specialNotes: specialNotes ? String(specialNotes) : null,
      },
    });
    });
    } catch (limitError) {
      if (limitError instanceof ProductLimitError) return res.status(402).json(productLimitErrorBody(limitError.info));
      throw limitError;
    }

    return res.status(201).json(await mapProductWithVendorGpsr(created));
  } catch (e) {
    console.error("POST /vendors/store/:slug/products error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}

async function updateProduct(req, res) {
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

    const patch = {};

    if (typeof req.body.title === "string") {
      if (!req.body.title.trim()) return res.status(400).json({ error: "invalid_title" });
      patch.title = req.body.title.trim();
    }

    if (typeof req.body.description === "string") patch.description = req.body.description;

    if (req.body.price !== undefined) {
      const priceNum = Number(req.body.price);
      if (!Number.isFinite(priceNum) || priceNum < 0) {
        return res.status(400).json({ error: "invalid_price" });
      }
      patch.priceCents = Math.round(priceNum * 100);
    }

    if (Array.isArray(req.body.images)) {
      patch.images = req.body.images.slice(0, 12).map((s) => String(s));
    }

    if (req.body.category !== undefined) {
      const v = req.body.category;
      if (v == null || String(v).trim() === "") {
        patch.category = null;
      } else {
        const c = String(v).trim();
        if (!CATEGORY_SET.has(c)) return res.status(400).json({ error: "invalid_category" });
        patch.category = c;
      }
    }

    if (req.body.color !== undefined) {
      const v = req.body.color;
      if (v == null || String(v).trim() === "") {
        patch.color = null;
      } else {
        const c = String(v).trim();
        patch.color = COLOR_SET.has(c) ? c : null;
      }
    }

    if (req.body.materialMain !== undefined) {
      const v = req.body.materialMain;
      patch.materialMain = v == null || String(v).trim() === "" ? null : String(v).trim();
    }

    if (req.body.technique !== undefined) {
      const v = req.body.technique;
      patch.technique = v == null || String(v).trim() === "" ? null : String(v).trim();
    }

    if (req.body.styleTags !== undefined) patch.styleTags = normalizeTags(req.body.styleTags);
    if (req.body.occasionTags !== undefined) patch.occasionTags = normalizeTags(req.body.occasionTags);

    if (req.body.dimensions !== undefined) {
      const v = req.body.dimensions;
      patch.dimensions = v == null || String(v).trim() === "" ? null : String(v).trim();
    }

    if (req.body.careInstructions !== undefined) {
      const v = req.body.careInstructions;
      patch.careInstructions = v == null || String(v).trim() === "" ? null : String(v);
    }

    if (req.body.specialNotes !== undefined) {
      const v = req.body.specialNotes;
      patch.specialNotes = v == null || String(v).trim() === "" ? null : String(v);
    }

    const availNorm = normalizeAvailabilityPayload(req.body, product);
    if (availNorm.error) return res.status(400).json({ error: availNorm.error });

    patch.availability = availNorm.availability;
    patch.leadTimeDays = availNorm.leadTimeDays;
    patch.readyQty = availNorm.readyQty;
    patch.nextShipDate = availNorm.nextShipDate;

    if (typeof req.body.acceptsCustom === "boolean") patch.acceptsCustom = req.body.acceptsCustom;

    patch.isActive = false;
    patch.isHidden = true;
    patch.moderationStatus = "PENDING";
    patch.moderationMessage = null;
    patch.submittedAt = new Date();
    patch.reviewedAt = null;
    patch.reviewedByUserId = null;
    patch.approvedAt = null;

    // Târg Artfest: preț blocat după termen / unicat rezervat la târg
    const updated = await guardedProductUpdate(id, patch, (db) =>
      db.product.update({
        where: { id },
        data: patch,
      })
    );

    return res.json(await mapProductWithVendorGpsr(updated));
  } catch (e) {
    if (sendFairLockError(res, e)) return;
    console.error("PUT /vendors/products/:id error:", e);
    return res.status(500).json({ error: "server_error" });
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

/* ================= Admin handlers ================= */

async function adminListProducts(req, res) {
  try {
    const {
  q = "",
  category = "",
  availability = "",
  vendorId = "",
  serviceId = "",
  isActive,
  isHidden,
  serviceStatus = "",
  moderationStatus = "",
  gpsrIncomplete = "",
  reviewRequested = "",
  sort = "new",
  take = "500",
  skip = "0",
} = req.query || {};

    const where = {};

    const gpsrIncompleteFlag =
      String(gpsrIncomplete || "").trim().toLowerCase();

    if (gpsrIncompleteFlag === "true" || gpsrIncompleteFlag === "1") {
      /*
       * AND separat (nu Object.assign direct pe `where.OR`) - mai jos
       * `where.OR` mai e folosit și pentru căutarea text (`q`); combinarea
       * lor într-un singur array OR ar transforma "GPSR incomplet ȘI
       * căutare" în "GPSR incomplet SAU căutare", ceea ce e greșit.
       */
      where.AND = [...(where.AND || []), buildGpsrIncompleteWhere()];
    }

    // zona „Verificare solicitată de vendor” (aiModeration.reviewRequest deschis)
    const reviewRequestedFlag = String(reviewRequested || "").trim().toLowerCase();
    if (reviewRequestedFlag === "true" || reviewRequestedFlag === "1") {
      where.AND = [...(where.AND || []), OPEN_REVIEW_REQUEST_WHERE];
    }

    // filtrul GPSR: incomplet / confirmare lipsă / reconfirmare / confirmare înregistrată / ajutor
    const gpsrFilterWhere = await adminGpsrFilterWhere(prisma, req.query?.gpsr);
    if (gpsrFilterWhere) {
      where.AND = [...(where.AND || []), gpsrFilterWhere];
    }

    if (serviceId) {
      where.serviceId = String(serviceId).trim();
    }

    if (vendorId || serviceStatus) {
      where.service = {};

      if (vendorId) {
        where.service.vendorId = String(vendorId).trim();
      }

      const svcStatus = String(serviceStatus || "").trim().toUpperCase();
      if (svcStatus) {
        where.service.status = svcStatus;
      }
    }

    applyProductFilters(where, {
      q,
      category,
      availability,
      isActive,
      isHidden,
      moderationStatus,
    });

    if (q) {
      const qstr = String(q).trim();

      where.OR = [
        ...(where.OR || []),
        { id: { contains: qstr, mode: "insensitive" } },
        {
          service: {
            is: {
              OR: [
                {
                  vendor: {
                    is: {
                      displayName: {
                        contains: qstr,
                        mode: "insensitive",
                      },
                    },
                  },
                },
                {
                  profile: {
                    is: {
                      displayName: {
                        contains: qstr,
                        mode: "insensitive",
                      },
                    },
                  },
                },
                {
                  profile: {
                    is: {
                      slug: {
                        contains: qstr,
                        mode: "insensitive",
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      ];
    }

   const pageSize = Math.max(1, Math.min(500, Number(take) || 500));
    const offset = Math.max(0, Number(skip) || 0);

    const [items, total] = await Promise.all([
      prisma.product.findMany({
        where,
        orderBy: buildProductOrderBy(sort),
        skip: offset,
        take: pageSize,
        include: {
          additionalCategories: true,
          service: {
            include: {
              vendor: true,
              profile: true,
              type: true,
            },
          },
        },
      }),
      prisma.product.count({ where }),
    ]);

    return res.json({
      items: items.map(mapAdminProduct),
      total,
      take: pageSize,
      skip: offset,
    });
  } catch (e) {
    console.error("GET /admin/products error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}

/*
 * Aprobare / respingere: închide solicitarea de modificări deschisă și
 * verificarea cerută de vendor. undefined = aiModeration rămâne neatins.
 */
function closeOpenRequests(product, resolution, adminUserId, now) {
  const afterChangeRequest = resolveChangeRequestPatch(product, resolution, now);
  const base = afterChangeRequest || product.aiModeration;
  return resolveReviewRequestPatch(base, { resolution, adminUserId, now }) || afterChangeRequest;
}

/*
 * „Marchează ajutorul finalizat”: închide DOAR solicitarea. Nu atinge moderarea,
 * vizibilitatea, prețul sau variantele și nu trimite notificări; produsul urmează
 * apoi fluxul normal de publicare. Blocare optimistă pe updatedAt, ca la vendor.
 */
async function adminResolveReviewRequest(req, res) {
  try {
    const id = String(req.params.id);
    const product = await prisma.product.findUnique({ where: { id } });

    if (!product) return res.status(404).json({ error: "not_found" });

    if (!getReviewRequest(product) || getReviewRequest(product).status !== "OPEN") {
      return res.status(409).json({
        error: "review_request_not_open",
        message: "Solicitarea nu mai este deschisă.",
      });
    }

    const aiModeration = resolveReviewRequestPatch(product.aiModeration, {
      resolution: "HANDLED",
      adminUserId: req.user.sub,
    });

    const { count } = await prisma.product.updateMany({
      where: { id, updatedAt: product.updatedAt },
      data: { aiModeration },
    });

    if (count !== 1) {
      return res.status(409).json({
        error: "product_busy",
        message: "Produsul tocmai a fost modificat. Încearcă din nou.",
      });
    }

    const updated = await prisma.product.findUnique({
      where: { id },
      include: { service: { include: { vendor: true, profile: true, type: true } } },
    });

    return res.json({ ok: true, product: mapAdminProduct(updated) });
  } catch (e) {
    console.error("PATCH /admin/products/:id/review-request/resolve error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}

async function adminApproveProduct(req, res) {
  try {
    const id = String(req.params.id || "").trim();

    const product = await prisma.product.findUnique({
      where: { id },
      include: { service: { include: { type: true } } },
    });

    if (!product) return res.status(404).json({ error: "not_found" });
    if (product.service?.type?.code !== "products") {
      return res.status(400).json({ error: "not_a_products_store" });
    }

    // Declarația GPSR a vânzătorului (produse create după intrarea în vigoare):
    // Adminul nu poate publica în locul vânzătorului fără confirmarea acestuia.
    const gpsrVendor = await prisma.vendor.findUnique({
      where: { id: product.service?.vendorId || "" },
      select: { id: true, ...VENDOR_GPSR_SELECT },
    });
    if (!(await gpsrDeclarationAllowsPublication(prisma, { product, vendor: gpsrVendor }))) {
      return res.status(409).json({
        error: "gpsr_declaration_missing",
        message:
          "Vânzătorul nu a confirmat încă informațiile GPSR pentru datele actuale ale produsului. Cere-i să deschidă produsul, să bifeze confirmarea și să salveze.",
      });
    }

    const now = new Date();
    // solicitarea de modificări deschisă (dacă există) se închide la aprobare,
    // la fel și verificarea cerută de vendor
    const reviewRequest = getReviewRequest(product);
    const aiModerationPatch = closeOpenRequests(product, "APPROVED", req.user.sub, now);
    const changeRequestPatch = resolveChangeRequestPatch(product, "APPROVED", now);

    const updated = await prisma.product.update({
      where: { id },
      data: {
        moderationStatus: "APPROVED",
        moderationMessage: null,
        reviewedAt: now,
        reviewedByUserId: req.user.sub,
        approvedAt: now,
        isActive: true,
        isHidden: false,
        ...(aiModerationPatch ? { aiModeration: aiModerationPatch } : {}),
      },
      include: { service: { include: { vendor: true, profile: true, type: true } } },
    });

    await notifyVendorOnProductModeration(updated.id, "APPROVED", null, {
      approvedAt: now,
      link: changeRequestPatch ? vendorChangeRequestPath(updated.id) : undefined,
      reviewRequest: reviewRequest?.status === "OPEN" ? reviewRequest : null,
    }).catch((e) => {
      console.error("notify product approved error:", e);
    });

    return res.json({ ok: true, product: mapAdminProduct(updated) });
  } catch (e) {
    console.error("PATCH /admin/products/:id/approve error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}

// emailul solicitării - același destinatar ca la cererile de ofertă
async function sendChangeRequestEmail(product, changeRequest) {
  const vendor = await prisma.vendor.findUnique({
    where: { id: product.service?.vendorId },
    select: {
      displayName: true,
      user: { select: { email: true } },
      billing: { select: { email: true, vendorName: true } },
    },
  });

  const to = vendor?.billing?.email || vendor?.user?.email || null;
  if (!to) return;

  await sendVendorProductChangesRequestedEmail({
    to,
    vendorName: vendor?.billing?.vendorName || vendor?.displayName || "Vânzător",
    productId: product.id,
    productTitle: product.title,
    reasons: reasonLabels(changeRequest.reasons),
    note: changeRequest.note,
  });
}

/*
 * „Cere modificări” - motive (multi-select) + observații + opțiunea
 * explicită „Ascunde temporar produsul”. Vezi services/productChangeRequest.js.
 *
 * Vizibilitate: site-ul public arată DOAR produse APPROVED. Un produs
 * aprobat, fără „Ascunde temporar”, rămâne APPROVED (vizibil) cu
 * solicitarea deschisă; altfel devine CHANGES_REQUESTED. moderationMessage
 * nu se scrie pe un produs vizibil (apare în răspunsurile publice).
 *
 * Trimite O notificare + UN email per solicitare. `message` (text liber,
 * vechiul format) e acceptat în continuare ca observație.
 */
async function adminRequestProductChanges(req, res) {
  try {
    const id = String(req.params.id || "").trim();
    const reasons = normalizeReasons(req.body?.reasons);
    const note = String(req.body?.note ?? req.body?.message ?? "").trim();
    const hideProduct = req.body?.hideProduct === true;

    if (!reasons.length && !note) {
      return res.status(400).json({
        error: "moderation_message_required",
        message: "Alege cel puțin un motiv sau scrie o observație.",
      });
    }

    if (reasons.includes("OTHER") && !note) {
      return res.status(400).json({
        error: "moderation_note_required",
        message: "Pentru „Alt motiv”, scrie ce trebuie modificat.",
      });
    }

    if (note.length > CHANGE_REQUEST_NOTE_MAX) {
      return res.status(400).json({
        error: "moderation_note_too_long",
        message: `Observațiile pot avea cel mult ${CHANGE_REQUEST_NOTE_MAX} de caractere.`,
      });
    }

    const product = await prisma.product.findUnique({
      where: { id },
      include: { service: { include: { type: true } } },
    });

    if (!product) return res.status(404).json({ error: "not_found" });
    if (product.service?.type?.code !== "products") {
      return res.status(400).json({ error: "not_a_products_store" });
    }

    const now = new Date();
    const changeRequest = createChangeRequest({
      reasons,
      note,
      hideProduct,
      adminUserId: req.user.sub,
      now,
    });
    const message = buildChangeRequestMessage({ reasons, note });
    const keepVisible = !hideProduct && product.moderationStatus === "APPROVED";

    const updated = await prisma.product.update({
      where: { id },
      data: {
        // verificarea cerută de vendor (dacă e deschisă) continuă în acest workflow
        aiModeration: withChangeRequest(
          resolveReviewRequestPatch(product.aiModeration, {
            resolution: "CHANGES_REQUESTED",
            adminUserId: req.user.sub,
            now,
          }) || product.aiModeration,
          changeRequest
        ),
        reviewedAt: now,
        reviewedByUserId: req.user.sub,
        ...(keepVisible
          ? {}
          : {
              moderationStatus: "CHANGES_REQUESTED",
              moderationMessage: message,
              approvedAt: null,
            }),
        ...(hideProduct ? { isActive: false, isHidden: true } : {}),
      },
      include: { service: { include: { vendor: true, profile: true, type: true } } },
    });

    await notifyVendorOnProductModeration(updated.id, "CHANGES_REQUESTED", message, {
      changeRequest,
    }).catch((e) => {
      console.error("notify product changes requested error:", e);
    });

    await sendChangeRequestEmail(updated, changeRequest).catch((e) => {
      console.error("email product changes requested error:", e);
    });

    return res.json({ ok: true, product: mapAdminProduct(updated) });
  } catch (e) {
    console.error("PATCH /admin/products/:id/request-changes error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}

async function adminRejectProduct(req, res) {
  try {
    const id = String(req.params.id || "").trim();
    const message = String(req.body?.message || "").trim();

    if (!message) {
      return res.status(400).json({
        error: "moderation_message_required",
        message: "Trebuie să trimiți motivul respingerii.",
      });
    }

    const product = await prisma.product.findUnique({
      where: { id },
      include: { service: { include: { type: true } } },
    });

    if (!product) return res.status(404).json({ error: "not_found" });
    if (product.service?.type?.code !== "products") {
      return res.status(400).json({ error: "not_a_products_store" });
    }

    const now = new Date();
    const aiModerationPatch = closeOpenRequests(product, "REJECTED", req.user.sub, now);

    const updated = await prisma.product.update({
      where: { id },
      data: {
        moderationStatus: "REJECTED",
        moderationMessage: message,
        reviewedAt: now,
        reviewedByUserId: req.user.sub,
        approvedAt: null,
        isActive: false,
        isHidden: true,
        ...(aiModerationPatch ? { aiModeration: aiModerationPatch } : {}),
      },
      include: { service: { include: { vendor: true, profile: true, type: true } } },
    });
await notifyVendorOnProductModeration(updated.id, "REJECTED", message).catch((e) => {
  console.error("notify product rejected error:", e);
});
    return res.json({ ok: true, product: mapAdminProduct(updated) });
  } catch (e) {
    console.error("PATCH /admin/products/:id/reject error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}

async function adminListStoreProducts(req, res) {
  try {
    const slug = String(req.params.slug || "").trim().toLowerCase();
    const { service, error, status } = await getProductsServiceBySlugForAdmin(slug);

    if (error) return res.status(status).json({ error });

    const { sort = "new", take = "100" } = req.query || {};
    const where = { serviceId: service.id };

    applyProductFilters(where, req.query);

    const pageSize = Math.max(1, Math.min(200, Number(take) || 100));

    const items = await prisma.product.findMany({
      where,
      orderBy: buildProductOrderBy(sort),
      take: pageSize,
    });

    return res.json({
      store: {
        id: service.id,
        vendorId: service.vendorId,
        slug,
        status: service.status,
        isActive: !!service.isActive,
        displayName: service.profile?.displayName || service.vendor?.displayName || "",
      },
      items: items.map(mapProduct),
      total: items.length,
    });
  } catch (e) {
    console.error("GET /admin/store/:slug/products error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}

/*
 * Câmpurile de configurare a comenzii, necesare editorului Admin
 * (AdminProductEditModal.jsx). Lista (mapAdminProduct) nu le conține -
 * editorul încarcă mereu produsul complet de aici, altfel ar porni cu
 * DIRECT + scheme goale și le-ar șterge la salvare. Schemele sunt
 * întoarse EXACT cum sunt salvate (fără normalizare - ex. `required`).
 */
export function adminProductEditorFields(p) {
  return {
    orderMode: p.orderMode || "DIRECT",
    optionsSchema: Array.isArray(p.optionsSchema) ? p.optionsSchema : [],
    customSchema: Array.isArray(p.customSchema) ? p.customSchema : [],
    repeatedGroups: Array.isArray(p.repeatedGroups) ? p.repeatedGroups : [],
    quoteSchema: Array.isArray(p.quoteSchema) ? p.quoteSchema : [],
  };
}

async function adminGetProduct(req, res) {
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
    if (p.service?.type?.code !== "products") {
      return res.status(400).json({ error: "not_a_products_store" });
    }

    return res.json({
      ...mapAdminProduct(p),
      ...adminProductEditorFields(p),
      ownerVendorId: p.service.vendorId,
    });
  } catch (e) {
    console.error("GET /admin/products/:id error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}

// solicitarea curentă + istoricul (din notificările vendorului)
async function adminGetProductChangeHistory(req, res) {
  try {
    const id = String(req.params.id || "").trim();

    const product = await prisma.product.findUnique({
      where: { id },
      select: {
        id: true,
        moderationStatus: true,
        aiModeration: true,
        service: { select: { vendorId: true } },
      },
    });

    if (!product) return res.status(404).json({ error: "not_found" });

    const history = await buildChangeRequestHistory(prisma, {
      vendorId: product.service?.vendorId,
      product,
    });

    return res.json({
      changeRequest: summarizeChangeRequest(product),
      history,
    });
  } catch (e) {
    console.error("GET /admin/products/:id/change-history error:", e);
    return res.status(500).json({ error: "server_error" });
  }
}

/* ================= Mount routes ================= */

router.get("/products", authRequired, adminRequired, adminListProducts);

router.get(
  "/products/:id/change-history",
  authRequired,
  adminRequired,
  adminGetProductChangeHistory
);

router.patch(
  "/products/:id/review-request/resolve",
  authRequired,
  adminRequired,
  adminResolveReviewRequest
);

/*
 * „Încearcă produsul ca un client” din editorul Admin: configurația din editor (nesalvată) + produsul salvat,
 * prin regulile reale ale coșului. Doar citire: fără coș, comenzi sau rezervări.
 */
async function adminSimulateProductOrder(req, res) {
  try {
    const id = String(req.params.id || "").trim();
    const product = await prisma.product.findUnique({
      where: { id },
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
      },
    });
    if (!product) return res.status(404).json({ error: "not_found" });
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const draft = body.draft && typeof body.draft === "object" ? { ...body.draft } : {};
    // prețul e gestionat de vânzător: simularea Admin folosește prețul salvat
    delete draft.price;
    delete draft.priceCents;
    const result = await simulateProductOrder({ saved: product, draft, choice: body.choice || {}, db: prisma });
    return res.json(result);
  } catch (e) {
    console.error("POST /admin/products/:id/order-simulation error:", e?.message || e);
    return res.status(500).json({ error: "simulation_failed", message: "Verificarea nu a reușit. Încearcă din nou." });
  }
}

router.post(
  "/products/:id/order-simulation",
  authRequired,
  adminRequired,
  adminSimulateProductOrder
);

router.patch(
  "/products/:id/approve",
  authRequired,
  adminRequired,
  adminApproveProduct
);

router.patch(
  "/products/:id/request-changes",
  authRequired,
  adminRequired,
  adminRequestProductChanges
);

router.patch(
  "/products/:id/reject",
  authRequired,
  adminRequired,
  adminRejectProduct
);

router.get(
  "/products/:id",
  authRequired,
  adminRequired,
  adminGetProduct
);

router.get(
  "/store/:slug/products",
  authRequired,
  adminRequired,
  adminListStoreProducts
);

export default router;