import { ProductLimitError, createProductWithinLimit, productLimitErrorBody } from "../services/productLimits.js";
import { Router } from "express";
import { prisma } from "../db.js";
import { isHeldPrivate, requestsVisibility } from "../services/productReviewRequest.js";
import { authRequired, enforceTokenVersion } from "../api/auth.js";
import { vendorAccessRequired } from "../middleware/vendorAccessRequired.js";
import {
  applyPromotionsToProducts,
} from "../services/productPromotionPrice.js";
import {
  buildContactInfoErrorBody,
  checkPublicFields,
  pickChangedGuardedFields,
} from "../lib/contactInfoGuard.js";
import {
  guardedProductDelete,
  guardedProductUpdate,
  sendFairLockError,
} from "../services/fairProductLock.js";
/* Utils */
const error = (res, code, status = 400, extra = {}) =>
  res.status(status).json({ error: code, message: code, ...extra });

const clean = (v) => (typeof v === "string" ? v.trim() : v);
const cleanOrNull = (v) => {
  const c = clean(v);
  return c ? c : null;
};

const slugify = (s = "") =>
  String(s)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/(^-|-$)/g, "");

function publicSellerTypeFromBilling(billing) {
  const hasBusinessBillingData = !!(
    billing?.legalType ||
    billing?.companyName ||
    billing?.cui ||
    billing?.regCom ||
    billing?.vatStatus
  );

  const sellerType =
    billing?.sellerType ||
    (hasBusinessBillingData ? "verified_business" : null);

  if (sellerType === "independent_creator") {
    return {
      sellerType: "independent_creator",
      sellerTypeLabel: "Creator independent la început de drum",
    };
  }

  if (sellerType === "verified_business") {
    return {
      sellerType: "verified_business",
      sellerTypeLabel: "Business verificat",
    };
  }

  return {
    sellerType: null,
    sellerTypeLabel: null,
  };
}

const buildOrderBy = (sort) => {
  switch ((sort || "new").toLowerCase()) {
    case "price_asc":
      return [{ priceCents: "asc" }, { createdAt: "desc" }];
    case "price_desc":
      return [{ priceCents: "desc" }, { createdAt: "desc" }];
    case "popular":
      return [{ createdAt: "desc" }];
    case "new":
    default:
      return [{ createdAt: "desc" }];
  }
};

function normalizeAvailabilityPayload(body, current = null) {
  const raw =
    body?.availability != null
      ? String(body.availability).toUpperCase()
      : current?.availability
      ? String(current.availability).toUpperCase()
      : "READY";

  if (!["READY", "MADE_TO_ORDER", "PREORDER", "SOLD_OUT"].includes(raw)) {
    return { error: "invalid_availability" };
  }

  const out = {
    availability: raw,
    leadTimeDays: null,
    readyQty: 0,
    nextShipDate: null,
  };

  if (raw === "MADE_TO_ORDER") {
    const lt =
      body?.leadTimeDays != null
        ? Number(body.leadTimeDays)
        : current?.leadTimeDays ?? null;
    if (!Number.isFinite(lt) || lt <= 0) return { error: "invalid_lead_time" };
    out.leadTimeDays = Math.floor(lt);
  }

  if (raw === "READY") {
    const rq =
      body?.readyQty != null ? Number(body.readyQty) : current?.readyQty ?? 0;
    if (!Number.isFinite(rq) || rq < 0) return { error: "invalid_ready_qty" };
    out.readyQty = Math.floor(rq);
  }

  if (raw === "PREORDER") {
    const rawDate =
      body?.nextShipDate != null ? body.nextShipDate : current?.nextShipDate;
    if (!rawDate) return { error: "next_ship_date_required" };
    const dt = new Date(rawDate);
    if (Number.isNaN(dt.getTime())) return { error: "invalid_next_ship_date" };
    out.nextShipDate = dt;
  }

  return { ok: true, ...out };
}

const router = Router();

/*
 * Fostă implementare LOCALĂ a vendorAccessRequired, cu același bug
 * (accepta orice JWT cu role=VENDOR fără verificare de isActive) -
 * eliminată (audit 2026-09-16), reutilizează versiunea întărită din
 * middleware/vendorAccessRequired.js, importată mai sus.
 */
router.use(authRequired, enforceTokenVersion, vendorAccessRequired);

/** GET /api/vendors/store */
router.get("/store", async (req, res) => {
  const meVendor =
    req.meVendor ||
    (await prisma.vendor.findUnique({ where: { userId: req.user.sub } }));

  if (!meVendor) return error(res, "vendor_profile_missing", 404);

  const profiles = await prisma.serviceProfile.findMany({
    where: { service: { vendorId: meVendor.id, type: { code: "products" } } },
    include: {
      service: {
        include: {
          vendor: {
            include: {
              billing: {
  select: {
    sellerType: true,
    legalType: true,
    companyName: true,
    cui: true,
    regCom: true,
    vatStatus: true,
  },
},
            },
          },
        },
      },
    },
    orderBy: { updatedAt: "desc" },
  });

  const items = profiles.map((p) => {
    const svc = p.service;
    const vendor = svc.vendor;
    const sellerTypeInfo = publicSellerTypeFromBilling(vendor.billing);
    const isActive = svc.status === "ACTIVE" && svc.isActive && vendor.isActive;

    return {
      serviceId: svc.id,
      slug: p.slug,
      shopName: p.displayName || vendor.displayName || "Magazin",
      shortDescription: p.shortDescription || "",
      sellerType: sellerTypeInfo.sellerType,
      sellerTypeLabel: sellerTypeInfo.sellerTypeLabel,
      status: isActive ? "active" : "inactive",
      city: p.city || vendor.city || "",
      phone: p.phone || vendor.phone || "",
      email: p.email || vendor.email || "",
      website: p.website || "",
      coverImageUrl: p.coverUrl || "",
      profileImageUrl: p.logoUrl || "",
      delivery: Array.isArray(p.delivery) ? p.delivery : [],
      updatedAt: p.updatedAt,
    };
  });

  res.json({ items });
});

/** GET /api/vendors/store/:slug */
router.get("/store/:slug", async (req, res) => {
  const slug = String(req.params.slug || "").trim().toLowerCase();
  if (!slug) return error(res, "invalid_slug", 400);

  const meVendor =
    req.meVendor ||
    (await prisma.vendor.findUnique({ where: { userId: req.user.sub } }));

  if (!meVendor) return error(res, "vendor_profile_missing", 404);

  const profile = await prisma.serviceProfile.findUnique({
    where: { slug },
    include: {
      service: {
        include: {
          type: true,
          vendor: {
            include: {
              billing: {
  select: {
    sellerType: true,
    legalType: true,
    companyName: true,
    cui: true,
    regCom: true,
    vatStatus: true,
  },
},
            },
          },
        },
      },
    },
  });

  if (
    !profile ||
    profile.service.vendorId !== meVendor.id ||
    profile.service.type?.code !== "products"
  ) {
    return error(res, "store_not_found_or_forbidden", 404);
  }

  const svc = profile.service;
  const vendor = svc.vendor;
  const sellerTypeInfo = publicSellerTypeFromBilling(vendor.billing);
  const isActive = svc.status === "ACTIVE" && svc.isActive && vendor.isActive;

  res.json({
    serviceId: svc.id,
    slug: profile.slug,
    shopName: profile.displayName || vendor.displayName || "Magazin",
    shortDescription: profile.shortDescription || "",
    sellerType: sellerTypeInfo.sellerType,
    sellerTypeLabel: sellerTypeInfo.sellerTypeLabel,
    tagline: profile.tagline || "",
    about: profile.about || "",
    city: profile.city || vendor.city || "",
    address: profile.address || "",
    phone: profile.phone || vendor.phone || "",
    email: profile.email || vendor.email || "",
    website: profile.website || "",
    coverImageUrl: profile.coverUrl || "",
    profileImageUrl: profile.logoUrl || "",
    delivery: Array.isArray(profile.delivery) ? profile.delivery : [],
    status: isActive ? "active" : "inactive",
    updatedAt: profile.updatedAt,
  });
});

/** PUT /api/vendors/store/:slug */
router.put("/store/:slug", async (req, res) => {
  const currSlug = String(req.params.slug || "").trim().toLowerCase();
  if (!currSlug) return error(res, "invalid_slug", 400);

  const meVendor =
    req.meVendor ||
    (await prisma.vendor.findUnique({ where: { userId: req.user.sub } }));

  if (!meVendor) return error(res, "vendor_profile_missing", 404);

  const profile = await prisma.serviceProfile.findUnique({
    where: { slug: currSlug },
    include: { service: { include: { type: true, vendor: true } } },
  });

  if (
    !profile ||
    profile.service.vendorId !== meVendor.id ||
    profile.service.type?.code !== "products"
  ) {
    return error(res, "store_not_found_or_forbidden", 404);
  }

  const {
    displayName,
    tagline,
    about,
    city,
    address,
    phone,
    email,
    website,
    shortDescription,
    coverUrl,
    logoUrl,
    delivery,
    nextSlug,
    mirrorVendor = true,
  } = req.body || {};

  const data = {
    ...(displayName !== undefined ? { displayName: cleanOrNull(displayName) } : {}),
    ...(tagline !== undefined ? { tagline: cleanOrNull(tagline) } : {}),
    ...(about !== undefined ? { about: cleanOrNull(about) } : {}),
    ...(city !== undefined ? { city: cleanOrNull(city) } : {}),
    ...(address !== undefined ? { address: cleanOrNull(address) } : {}),
    ...(phone !== undefined ? { phone: cleanOrNull(phone) } : {}),
    ...(email !== undefined ? { email: cleanOrNull(email) } : {}),
    ...(website !== undefined ? { website: cleanOrNull(website) } : {}),
    ...(shortDescription !== undefined
      ? { shortDescription: cleanOrNull(shortDescription) }
      : {}),
    ...(coverUrl !== undefined ? { coverUrl: cleanOrNull(coverUrl) } : {}),
    ...(logoUrl !== undefined ? { logoUrl: cleanOrNull(logoUrl) } : {}),
    ...(Array.isArray(delivery) ? { delivery } : {}),
  };

  // Contact info guard (lib/contactInfoGuard.js) - textele publice ale
  // magazinului, doar câmpurile care se schimbă; nimic nu se salvează
  // dacă există date de contact externe.
  const contactIssues = checkPublicFields({
    entityType: "STORE",
    entityId: profile.serviceId,
    fields: pickChangedGuardedFields("STORE", data, profile),
  });

  if (contactIssues.length) {
    return res.status(422).json(buildContactInfoErrorBody(contactIssues));
  }

  if (typeof nextSlug === "string" && nextSlug.trim()) {
    const s = slugify(nextSlug);
    if (!s) return error(res, "invalid_next_slug", 400);

    const clash = await prisma.serviceProfile.findFirst({
      where: { slug: s, NOT: { serviceId: profile.serviceId } },
    });

    if (clash) return error(res, "service_brand_unavailable", 409, { slug: s });
    data.slug = s;
  }

  const saved = await prisma.serviceProfile.update({
    where: { serviceId: profile.serviceId },
    data,
  });

  if (mirrorVendor) {
    const vendorPatch = {
      ...(data.city !== undefined ? { city: data.city ?? "" } : {}),
      ...(data.phone !== undefined ? { phone: data.phone ?? "" } : {}),
      ...(data.email !== undefined ? { email: data.email ?? "" } : {}),
      ...(data.address !== undefined ? { address: data.address ?? "" } : {}),
      ...(data.logoUrl !== undefined ? { logoUrl: data.logoUrl ?? "" } : {}),
      ...(data.coverUrl !== undefined ? { coverUrl: data.coverUrl ?? "" } : {}),
      ...(data.about !== undefined ? { about: data.about ?? "" } : {}),
      ...(data.displayName !== undefined
        ? { displayName: data.displayName ?? "" }
        : {}),
      ...(data.website !== undefined ? { website: data.website ?? "" } : {}),
    };

    if (Object.keys(vendorPatch).length) {
      await prisma.vendor
        .update({ where: { id: meVendor.id }, data: vendorPatch })
        .catch(() => null);
    }
  }

  res.json({ ok: true, profile: saved });
});

/** POST /api/vendors/store/:slug/activate */
router.post("/store/:slug/activate", async (req, res) => {
  const slug = String(req.params.slug || "").trim().toLowerCase();

  const meVendor =
    req.meVendor ||
    (await prisma.vendor.findUnique({ where: { userId: req.user.sub } }));

  if (!meVendor) return error(res, "vendor_profile_missing", 404);

  const profile = await prisma.serviceProfile.findUnique({
    where: { slug },
    include: { service: { include: { type: true, vendor: true } } },
  });

  if (
    !profile ||
    profile.service.vendorId !== meVendor.id ||
    profile.service.type?.code !== "products"
  ) {
    return error(res, "store_not_found_or_forbidden", 404);
  }

  const svc = await prisma.vendorService.update({
    where: { id: profile.serviceId },
    data: { status: "ACTIVE", isActive: true },
  });

  res.json({
    ok: true,
    service: { id: svc.id, status: svc.status, isActive: svc.isActive },
  });
});

/** POST /api/vendors/store/:slug/deactivate */
router.post("/store/:slug/deactivate", async (req, res) => {
  const slug = String(req.params.slug || "").trim().toLowerCase();

  const meVendor =
    req.meVendor ||
    (await prisma.vendor.findUnique({ where: { userId: req.user.sub } }));

  if (!meVendor) return error(res, "vendor_profile_missing", 404);

  const profile = await prisma.serviceProfile.findUnique({
    where: { slug },
    include: { service: { include: { type: true, vendor: true } } },
  });

  if (
    !profile ||
    profile.service.vendorId !== meVendor.id ||
    profile.service.type?.code !== "products"
  ) {
    return error(res, "store_not_found_or_forbidden", 404);
  }

  const svc = await prisma.vendorService.update({
    where: { id: profile.serviceId },
    data: { status: "INACTIVE", isActive: false },
  });

  res.json({
    ok: true,
    service: { id: svc.id, status: svc.status, isActive: svc.isActive },
  });
});

/** GET /api/vendors/store/:slug/products */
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
        return error(
          res,
          "invalid_slug",
          400
        );
      }

      const meVendor =
        req.meVendor ||
        (await prisma.vendor.findUnique({
          where: {
            userId:
              req.user.sub,
          },
        }));

      if (!meVendor) {
        return error(
          res,
          "vendor_profile_missing",
          404
        );
      }

      const profile =
        await prisma.serviceProfile.findUnique({
          where: {
            slug,
          },

          include: {
            service: {
              include: {
                type:
                  true,

                vendor:
                  true,
              },
            },
          },
        });

      if (
        !profile ||
        profile.service.vendorId !==
          meVendor.id ||
        profile.service.type?.code !==
          "products"
      ) {
        return error(
          res,
          "store_not_found_or_forbidden",
          404
        );
      }

      const page =
        Math.max(
          1,
          parseInt(
            req.query.page ||
              "1",
            10
          )
        );

      const limit =
        Math.min(
          60,
          Math.max(
            1,
            parseInt(
              req.query.limit ||
                "60",
              10
            )
          )
        );

      const skip =
        (page - 1) *
        limit;

      const sort =
        String(
          req.query.sort ||
            "new"
        ).trim();

      const status =
        String(
          req.query.status ||
            "all"
        ).trim();

      const where = {
        serviceId:
          profile.serviceId,

        ...(status === "active"
          ? {
              isActive:
                true,
            }
          : {}),

        ...(status === "inactive"
          ? {
              isActive:
                false,
            }
          : {}),
      };

      const [
        total,
        products,
      ] =
        await Promise.all([
          prisma.product.count({
            where,
          }),

          prisma.product.findMany({
            where,
            skip,
            take:
              limit,

            orderBy:
              buildOrderBy(
                sort
              ),
          }),
        ]);

      /*
       * Aplică:
       * - Produsul zilei;
       * - Artizanul săptămânii;
       * - promoțiile de colecție.
       *
       * Pentru Artizanul săptămânii,
       * serviciul verifică serviceId și perioada
       * startsAt <= acum < endsAt.
       */
      let promotedProducts =
        products;

      try {
        promotedProducts =
          await applyPromotionsToProducts(
            products
          );
          
      } catch (
        promotionError
      ) {
        console.error(
          "[vendor store products] promotion pricing failed:",
          promotionError
        );
      }

      const items =
        promotedProducts.map(
          (product) => {
            const hasNumber = (
              value
            ) =>
              value !== null &&
              value !==
                undefined &&
              value !== "" &&
              Number.isFinite(
                Number(value)
              );

            const finalPriceCents =
              hasNumber(
                product
                  .finalPriceCents
              )
                ? Number(
                    product
                      .finalPriceCents
                  )
                : hasNumber(
                      product
                        .discountedPriceCents
                    )
                  ? Number(
                      product
                        .discountedPriceCents
                    )
                  : hasNumber(
                        product
                          .priceCents
                      )
                    ? Number(
                        product
                          .priceCents
                      )
                    : null;

            const originalPriceCents =
              hasNumber(
                product
                  .originalPriceCents
              )
                ? Number(
                    product
                      .originalPriceCents
                  )
                : finalPriceCents;

            const totalDiscountPercent =
              Number(
                product
                  .totalDiscountPercent ??
                  product
                    .discountPercent ??
                  product
                    .discount
                    ?.totalDiscountPercent ??
                  0
              );

            const hasDiscount =
              product
                .hasDiscount ===
                true &&
              finalPriceCents !==
                null &&
              originalPriceCents !==
                null &&
              finalPriceCents <
                originalPriceCents &&
              totalDiscountPercent >
                0;

            return {
              id:
                product.id,

              title:
                product.title,

              description:
                product.description ||
                "",

              /*
               * Preț final redus.
               */
              price:
                finalPriceCents !==
                null
                  ? finalPriceCents /
                    100
                  : null,

              priceCents:
                finalPriceCents,

              finalPrice:
                finalPriceCents !==
                null
                  ? finalPriceCents /
                    100
                  : null,

              finalPriceCents,

              discountedPriceCents:
                finalPriceCents,

              /*
               * Prețul normal se trimite numai
               * când există reducere.
               */
              originalPrice:
                hasDiscount
                  ? originalPriceCents /
                    100
                  : null,

              originalPriceCents:
                hasDiscount
                  ? originalPriceCents
                  : null,

              hasDiscount,

              discountPercent:
                hasDiscount
                  ? totalDiscountPercent
                  : 0,

              totalDiscountPercent:
                hasDiscount
                  ? totalDiscountPercent
                  : 0,

              platformDiscountPercent:
                hasDiscount
                  ? Number(
                      product
                        .platformDiscountPercent ??
                        product
                          .discount
                          ?.platformDiscountPercent ??
                        0
                    )
                  : 0,

              vendorDiscountPercent:
                hasDiscount
                  ? Number(
                      product
                        .vendorDiscountPercent ??
                        product
                          .discount
                          ?.vendorDiscountPercent ??
                        0
                    )
                  : 0,

              hasActiveHomepageDiscount:
                hasDiscount &&
                (
                  product
                    .hasActiveHomepageDiscount ===
                    true ||
                  product
                    .discount
                    ?.active ===
                    true
                ),

              promoLabel:
                hasDiscount
                  ? product
                      .promoLabel ||
                    product
                      .discount
                      ?.label ||
                    "Reducere"
                  : null,

              promoFundingSource:
                hasDiscount
                  ? product
                      .promoFundingSource ||
                    product
                      .discount
                      ?.fundingSource ||
                    null
                  : null,

              promoCollectionId:
                hasDiscount
                  ? product
                      .promoCollectionId ||
                    product
                      .discount
                      ?.collectionId ||
                    null
                  : null,

              discount:
                hasDiscount
                  ? product
                      .discount ||
                    null
                  : null,

              images:
                Array.isArray(
                  product.images
                )
                  ? product.images
                  : [],

              currency:
                product.currency ||
                "RON",

              category:
                product.category ||
                null,

              isActive:
                product.isActive,

              isHidden:
                Boolean(
                  product.isHidden
                ),

              moderationStatus:
                product
                  .moderationStatus ||
                "PENDING",

              moderationMessage:
                product
                  .moderationMessage ||
                null,

              availability:
                product
                  .availability ||
                "READY",

              leadTimeDays:
                product
                  .leadTimeDays ??
                null,

              readyQty:
                product
                  .readyQty ??
                0,

              nextShipDate:
                product
                  .nextShipDate ||
                null,

              acceptsCustom:
                Boolean(
                  product
                    .acceptsCustom
                ),

              orderMode:
                product
                  .orderMode ||
                "READY_TO_BUY",

              optionsSchema:
                Array.isArray(
                  product
                    .optionsSchema
                )
                  ? product
                      .optionsSchema
                  : [],

              customSchema:
                Array.isArray(
                  product
                    .customSchema
                )
                  ? product
                      .customSchema
                  : [],

              quoteSchema:
                Array.isArray(
                  product
                    .quoteSchema
                )
                  ? product
                      .quoteSchema
                  : [],

              color:
                product.color ||
                null,

              materialMain:
                product
                  .materialMain ||
                null,

              technique:
                product
                  .technique ||
                null,

              styleTags:
                Array.isArray(
                  product
                    .styleTags
                )
                  ? product
                      .styleTags
                  : [],

              occasionTags:
                Array.isArray(
                  product
                    .occasionTags
                )
                  ? product
                      .occasionTags
                  : [],

              dimensions:
                product
                  .dimensions ||
                null,

              careInstructions:
                product
                  .careInstructions ||
                null,

              specialNotes:
                product
                  .specialNotes ||
                null,

              createdAt:
                product.createdAt,

              updatedAt:
                product.updatedAt,
            };
          }
        );

      return res.json({
        total,
        page,
        limit,
        items,
      });
    } catch (routeError) {
      console.error(
        "[vendor store products]",
        routeError
      );

      return res.status(
        500
      ).json({
        error:
          "server_error",

        message:
          "Nu am putut încărca produsele magazinului.",
      });
    }
  }
);

/** POST /api/vendors/store/:slug/products */
router.post("/store/:slug/products", async (req, res) => {
  const slug = String(req.params.slug || "").trim().toLowerCase();

  const {
    title,
    description,
    price,
    images,
    videoUrl,
    category,
    availability = "READY",
    leadTimeDays,
    readyQty,
    nextShipDate,
    acceptsCustom = false,
    isHidden = false,
    isActive = true,
    currency = "RON",
  } = req.body || {};

  if (!slug) return error(res, "invalid_slug", 400);
  if (!title || typeof title !== "string" || !title.trim()) {
    return error(res, "invalid_title", 400);
  }

  const priceNum = Number(price);
  if (!Number.isFinite(priceNum) || priceNum < 0) {
    return error(res, "invalid_price", 400);
  }

  const meVendor =
    req.meVendor ||
    (await prisma.vendor.findUnique({ where: { userId: req.user.sub } }));

  if (!meVendor) return error(res, "vendor_profile_missing", 404);

  const profile = await prisma.serviceProfile.findUnique({
    where: { slug },
    include: { service: { include: { type: true } } },
  });

  if (
    !profile ||
    profile.service.vendorId !== meVendor.id ||
    profile.service.type?.code !== "products"
  ) {
    return error(res, "service_not_found_or_forbidden", 404);
  }

  const imgs = Array.isArray(images)
    ? images.filter((u) => typeof u === "string" && u.trim())
    : [];

  const normalizedVideoUrl =
    typeof videoUrl === "string" && /^https?:\/\//i.test(videoUrl.trim())
      ? videoUrl.trim()
      : null;

  const avail = normalizeAvailabilityPayload(
    { availability, leadTimeDays, readyQty, nextShipDate },
    null
  );

  if (avail.error) return error(res, avail.error, 400);

  let created;
  try {
  created = await createProductWithinLimit({
    db: prisma,
    serviceId: profile.serviceId,
    create: (tx) => tx.product.create({
    data: {
      serviceId: profile.serviceId,
      title: title.trim(),
      description: (description || "").trim(),
      priceCents: Math.round(priceNum * 100),
      images: imgs,
      videoUrl: normalizedVideoUrl,
      currency: currency || "RON",
      isActive: !!isActive,
      isHidden: !!isHidden,
      category: category ? String(category).trim().slice(0, 64) : null,
      availability: avail.availability,
      leadTimeDays: avail.leadTimeDays,
      readyQty: avail.readyQty,
      nextShipDate: avail.nextShipDate,
      acceptsCustom: !!acceptsCustom,
    },
  }),
  });
  } catch (limitError) {
    if (limitError instanceof ProductLimitError) return res.status(402).json(productLimitErrorBody(limitError.info));
    throw limitError;
  }

  res.json({
    id: created.id,
    title: created.title,
    description: created.description || "",
    price: created.priceCents / 100,
    images: created.images || [],
    videoUrl: created.videoUrl || null,
    currency: created.currency,
    category: created.category || null,
    isActive: created.isActive,
    isHidden: !!created.isHidden,
    availability: created.availability,
    leadTimeDays: created.leadTimeDays ?? null,
    readyQty: created.readyQty ?? 0,
    nextShipDate: created.nextShipDate || null,
    acceptsCustom: !!created.acceptsCustom,
    createdAt: created.createdAt,
    updatedAt: created.updatedAt,
  });
});

/** PUT /api/vendors/products/:id */
router.put("/products/:id", async (req, res) => {
  const { id } = req.params;

  const {
    title,
    description,
    price,
    images,
    videoUrl,
    isActive,
    category,
    isHidden,
    availability,
    leadTimeDays,
    readyQty,
    nextShipDate,
    acceptsCustom,
    currency,
  } = req.body || {};

  const meVendor =
    req.meVendor ||
    (await prisma.vendor.findUnique({ where: { userId: req.user.sub } }));

  if (!meVendor) return error(res, "vendor_profile_missing", 404);

  const prod = await prisma.product.findUnique({
    where: { id },
    include: { service: { select: { vendorId: true, type: true } } },
  });

  if (
    !prod ||
    prod.service.vendorId !== meVendor.id ||
    prod.service.type?.code !== "products"
  ) {
    return error(res, "product_not_found_or_forbidden", 404);
  }

  const data = {};

  if (typeof title === "string") data.title = title.trim();
  if (typeof description === "string") data.description = description.trim();

  if (price !== undefined) {
    const priceNum = Number(price);
    if (!Number.isFinite(priceNum) || priceNum < 0) {
      return error(res, "invalid_price", 400);
    }
    data.priceCents = Math.round(priceNum * 100);
  }

  if (Array.isArray(images)) {
    data.images = images.filter((u) => typeof u === "string" && u.trim());
  }

  if (videoUrl !== undefined) {
    data.videoUrl =
      typeof videoUrl === "string" && /^https?:\/\//i.test(videoUrl.trim())
        ? videoUrl.trim()
        : null;
  }

  // produs privat pentru ajutorul Artfest: nu devine vizibil prin această rută
  const visibilityHeld = isHeldPrivate(prod) && requestsVisibility({ isActive, isHidden });
  if (isActive !== undefined && !visibilityHeld) data.isActive = !!isActive;
  if (isHidden !== undefined && !visibilityHeld) data.isHidden = !!isHidden;

  if (category !== undefined) {
    data.category = category ? String(category).trim().slice(0, 64) : null;
  }

  if (typeof currency === "string" && currency.trim()) {
    data.currency = currency.trim();
  }

  const avail = normalizeAvailabilityPayload(
    { availability, leadTimeDays, readyQty, nextShipDate },
    prod
  );

  if (avail.error) return error(res, avail.error, 400);

  data.availability = avail.availability;
  data.leadTimeDays = avail.leadTimeDays;
  data.readyQty = avail.readyQty;
  data.nextShipDate = avail.nextShipDate;

  if (typeof acceptsCustom === "boolean") {
    data.acceptsCustom = acceptsCustom;
  }

  // Târg Artfest: preț blocat după termen / unicat rezervat la târg
  let updated;
  try {
    updated = await guardedProductUpdate(id, data, (db) => db.product.update({ where: { id }, data }));
  } catch (e) {
    if (sendFairLockError(res, e)) return;
    throw e;
  }

  res.json({
    id: updated.id,
    title: updated.title,
    description: updated.description || "",
    price: updated.priceCents / 100,
    images: updated.images || [],
    videoUrl: updated.videoUrl || null,
    currency: updated.currency,
    isActive: updated.isActive,
    isHidden: !!updated.isHidden,
    category: updated.category || null,
    availability: updated.availability || "READY",
    leadTimeDays: updated.leadTimeDays ?? null,
    readyQty: updated.readyQty ?? 0,
    nextShipDate: updated.nextShipDate || null,
    acceptsCustom: !!updated.acceptsCustom,
    updatedAt: updated.updatedAt,
  });
});

/** DELETE /api/vendors/products/:id */
router.delete("/products/:id", async (req, res) => {
  const { id } = req.params;

  const meVendor =
    req.meVendor ||
    (await prisma.vendor.findUnique({ where: { userId: req.user.sub } }));

  if (!meVendor) return error(res, "vendor_profile_missing", 404);

  const prod = await prisma.product.findUnique({
    where: { id },
    include: { service: { select: { vendorId: true, type: true } } },
  });

  if (
    !prod ||
    prod.service.vendorId !== meVendor.id ||
    prod.service.type?.code !== "products"
  ) {
    return error(res, "product_not_found_or_forbidden", 404);
  }

  // Târg Artfest: produsul din inventarul activ nu se șterge
  try {
    await guardedProductDelete(id, (db) => db.product.delete({ where: { id } }));
  } catch (e) {
    if (sendFairLockError(res, e)) return;
    throw e;
  }
  res.json({ ok: true, deletedId: id });
});

/** GET /api/vendors/products/:id */
router.get("/products/:id", async (req, res) => {
  const { id } = req.params;

  const meVendor =
    req.meVendor ||
    (await prisma.vendor.findUnique({ where: { userId: req.user.sub } }));

  if (!meVendor) return error(res, "vendor_profile_missing", 404);

  const p = await prisma.product.findUnique({
    where: { id },
    include: {
      service: {
        include: {
          vendor: {
            include: {
             billing: {
  select: {
    sellerType: true,
    legalType: true,
    companyName: true,
    cui: true,
    regCom: true,
    vatStatus: true,
  },
},
            },
          },
          type: true,
          profile: true,
        },
      },
    },
  });

  if (
    !p ||
    p.service.vendorId !== meVendor.id ||
    p.service.type?.code !== "products"
  ) {
    return error(res, "product_not_found_or_forbidden", 404);
  }

  const sellerTypeInfo = publicSellerTypeFromBilling(p.service.vendor.billing);

  res.json({
    id: p.id,
    title: p.title,
    description: p.description || "",
    price: Math.round(p.priceCents) / 100,
    images: Array.isArray(p.images) ? p.images : [],
    videoUrl: p.videoUrl || null,
    currency: p.currency || "RON",
    category: p.category || null,
    isActive: p.isActive,
    isHidden: !!p.isHidden,
    availability: p.availability || "READY",
    leadTimeDays: p.leadTimeDays ?? null,
    readyQty: p.readyQty ?? 0,
    nextShipDate: p.nextShipDate || null,
    acceptsCustom: !!p.acceptsCustom,
    ownerVendorId: p.service.vendorId,
    vendor: {
      id: p.service.vendor.id,
      displayName:
        p.service.profile?.displayName || p.service.vendor.displayName || "",
      slug: p.service.profile?.slug || null,
      city: p.service.profile?.city || p.service.vendor.city || "",
      sellerType: sellerTypeInfo.sellerType,
      sellerTypeLabel: sellerTypeInfo.sellerTypeLabel,
    },
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  });
});

export default router;