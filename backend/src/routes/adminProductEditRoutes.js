// src/routes/adminProductsEditRoutes.js

import { Router } from "express";
import { prisma } from "../db.js";
import { marketplaceCategoryRequired } from "../lib/marketplaceVisibility.js";
import {
  ADMIN_STORE_CATEGORY_RIGHTS,
  StoreCategoryError,
  createStoreCategory,
  deleteStoreCategory,
  getProductStoreCategories,
  listStoreCategories,
  reorderStoreCategories,
  setProductStoreCategories,
  storeVendorIdForAdmin,
  updateStoreCategory,
} from "../services/storeCategories/storeCategoryService.js";
import { queueFeedTitleRefresh } from "../services/feedTitleService.js";

import {
  authRequired,
  requireRole,
} from "../api/auth.js";

import {
  CATEGORY_SET,
  additionalCategoryKeys,
  planAdditionalCategoriesWrite,
} from "../constants/categories.js";

import {
  pickGpsrPatchFromBody,
  validateGpsrConsistency,
} from "../lib/gpsrCompliance.js";
import { validateShippingProfile } from "../lib/productShipping.js";
import { isHeldPrivate, requestsVisibility } from "../services/productReviewRequest.js";
import {
  guardedProductUpdate,
  sendFairLockError,
} from "../services/fairProductLock.js";
import {
  carryCombinationOverrides,
  normalizeOptionsSchemaPricing,
} from "../lib/variantPricing.js";

const router = Router();

/* =========================================================
   Doar ADMIN
========================================================= */

router.use(
  authRequired,
  requireRole("ADMIN")
);

/* =========================================================
   Helpers
========================================================= */

function normalizeText(value) {
  if (
    value === null ||
    value === undefined
  ) {
    return "";
  }

  return String(value).trim();
}

function normalizeNullableText(
  value
) {
  if (
    value === null ||
    value === undefined
  ) {
    return null;
  }

  const text =
    String(value).trim();

  return text || null;
}

function normalizeArray(value) {
  return Array.isArray(value)
    ? value
    : [];
}

function normalizeBoolean(
  value,
  fallback = false
) {
  if (
    value === undefined
  ) {
    return fallback;
  }

  return value === true;
}

// Câmpurile care declanșează regulile după orderMode / disponibilitate.
const ORDER_CONFIG_KEYS = [
  "orderMode",
  "optionsSchema",
  "customSchema",
  "repeatedGroups",
  "quoteSchema",
];

const AVAILABILITY_KEYS = [
  "availability",
  "leadTimeDays",
  "readyQty",
  "nextShipDate",
];

/*
 * Editorul Admin reutilizează ProductOrderModeSection (Vendor), care
 * folosește READY_TO_BUY / CUSTOMIZABLE în UI - enumul real e
 * DIRECT / OPTIONS / QUOTE_ONLY (la fel ca normalizeOrderModePayload
 * din vendorProductRoutes.js).
 */
export function normalizeAdminOrderMode(value) {
  const mode =
    normalizeText(value).toUpperCase();

  if (mode === "READY_TO_BUY") {
    return "DIRECT";
  }

  if (mode === "CUSTOMIZABLE") {
    return "OPTIONS";
  }

  return mode;
}

function normalizeDateOrNull(
  value
) {
  if (
    value === null ||
    value === undefined ||
    value === ""
  ) {
    return null;
  }

  const date =
    new Date(value);

  if (
    Number.isNaN(
      date.getTime()
    )
  ) {
    return null;
  }

  return date;
}

/* =========================================================
   PATCH /api/admin/products/:id

   Adminul poate corecta produsul unui vendor.

   NU schimbăm:
   - serviceId
   - vendorId
   - owner-ul produsului
   - moderationStatus
   - datele de aprobare
   - prețul / moneda (gestionate de vânzător)

   Acestea rămân exact cum sunt.
========================================================= */

router.patch(
  "/products/:id",
  async (req, res) => {
    const productId =
      normalizeText(
        req.params.id
      );

    if (!productId) {
      return res
        .status(400)
        .json({
          error:
            "product_id_required",

          message:
            "ID-ul produsului lipsește.",
        });
    }

    try {
      /* -------------------------------------------------
         1. Produsul existent
      ------------------------------------------------- */

      const existing =
        await prisma.product.findUnique({
          where: {
            id: productId,
          },

          include: {
            additionalCategories: true,
            service: {
              include: {
                type: true,

                vendor: {
                  select: {
                    id: true,
                    displayName: true,
                  },
                },

                profile: true,
              },
            },
          },
        });

      if (!existing) {
        return res
          .status(404)
          .json({
            error:
              "product_not_found",

            message:
              "Produsul nu a fost găsit.",
          });
      }

      /*
       * Ajutorul Artfest: editorul nu publică. Publicarea rămâne acțiunea
       * „Aprobă”, iar solicitarea se poate închide cu „Marchează ajutorul finalizat”.
       */
      if (isHeldPrivate(existing) && requestsVisibility(req.body)) {
        return res.status(409).json({
          error: "help_request_open",
          message:
            "Produsul rămâne privat cât timp solicitarea de ajutor e deschisă. Marchează ajutorul finalizat sau folosește „Aprobă”.",
        });
      }

      /*
       * Protecție:
       * endpoint-ul este exclusiv
       * pentru produse.
       */
      if (
        existing.service
          ?.type?.code &&
        existing.service
          .type.code !==
          "products"
      ) {
        return res
          .status(400)
          .json({
            error:
              "not_a_product",

            message:
              "Elementul selectat nu este un produs.",
          });
      }

      const body =
        req.body || {};

      /*
       * Construim explicit obiectul
       * de update.
       *
       * Nu trimitem req.body direct
       * în Prisma.
       */
      const data = {};

      /* =================================================
         TITLU
      ================================================= */

      if (
        body.title !==
        undefined
      ) {
        const title =
          normalizeText(
            body.title
          );

        if (!title) {
          return res
            .status(400)
            .json({
              error:
                "invalid_title",

              message:
                "Titlul produsului este obligatoriu.",
            });
        }

        data.title =
          title;
      }

      /* =================================================
         DESCRIERE
      ================================================= */

      if (
        body.description !==
        undefined
      ) {
        data.description =
          String(
            body.description ||
              ""
          );
      }

      /* =================================================
         PREȚ
      ================================================= */

      /*
       * Prețul (și moneda) sunt gestionate DOAR de vânzător - Adminul
       * nu le poate modifica din acest editor. `price`, `priceCents`
       * și `currency` din body sunt ignorate intenționat, deci prețul
       * existent (inclusiv cel orientativ la QUOTE_ONLY) rămâne mereu
       * neatins, oricare ar fi celelalte câmpuri salvate.
       */
      if (
        body.price !== undefined ||
        body.priceCents !== undefined ||
        body.currency !== undefined
      ) {
        console.info(
          "[ADMIN PRODUCT UPDATE] price fields ignored",
          { productId }
        );
      }

      /* =================================================
         IMAGINI
      ================================================= */

      if (
        body.images !==
        undefined
      ) {
        if (
          !Array.isArray(
            body.images
          )
        ) {
          return res
            .status(400)
            .json({
              error:
                "invalid_images",

              message:
                "Lista de imagini nu este validă.",
            });
        }

        const images =
          body.images
            .map((image) =>
              normalizeText(
                image
              )
            )
            .filter(Boolean);

        if (
          images.length === 0
        ) {
          return res
            .status(400)
            .json({
              error:
                "product_image_required",

              message:
                "Produsul trebuie să aibă cel puțin o imagine.",
            });
        }

        data.images =
          images.slice(
            0,
            10
          );
      }

      /* =================================================
         CATEGORIE
      ================================================= */

      if (
        body.category !==
        undefined
      ) {
        const nextCategory =
          normalizeNullableText(
            body.category
          );

        // categoria PRINCIPALĂ e obligatorie și la editare - aceeași regulă ca la vânzător: opțională doar
        // pentru magazinele exclusiv independente (INDEPENDENT_ONLY); ELIGIBLE și PENDING_REVIEW o cer
        if (!nextCategory && marketplaceCategoryRequired(existing.service)) {
          return res.status(400).json({
            error: "category_required",
            message:
              "Alege categoria principală a produsului.",
          });
        }

        // o categorie NOUĂ trebuie să fie din catalog (cea existentă,
        // chiar legacy, poate fi retrimisă neschimbată)
        if (
          nextCategory &&
          nextCategory !== existing.category &&
          !CATEGORY_SET.has(nextCategory)
        ) {
          return res.status(400).json({
            error: "invalid_category",
          });
        }

        // produs independent fără categorie, retrimis fără categorie: nimic de scris (fără modificări implicite)
        if (nextCategory || existing.category) {
          data.category =
            nextCategory;
        }
      }

      /* =================================================
         CATEGORII SUPLIMENTARE (max 3, fără principala)
      ================================================= */

      const effectivePrimary =
        data.category !== undefined
          ? data.category
          : existing.category;

      // aceeași logică ca la vendor: absent = păstrăm; [] = golim;
      // identic = nicio scriere; principala nouă era suplimentară = o scoatem
      const additionalPlan =
        planAdditionalCategoriesWrite({
          input:
            body.additionalCategories,
          primaryCategory:
            effectivePrimary,
          newPrimaryCategory:
            data.category,
          existingKeys:
            additionalCategoryKeys(existing),
        });

      if (!additionalPlan.ok) {
        return res.status(400).json({
          error: additionalPlan.error,
          detail: additionalPlan.detail,
        });
      }

      if (additionalPlan.write) {
        data.additionalCategories =
          additionalPlan.write;
      }

      /* =================================================
         CULOARE / MATERIAL / TEHNICĂ ETC.
      ================================================= */

      if (
        body.color !==
        undefined
      ) {
        data.color =
          normalizeNullableText(
            body.color
          );
      }

      if (
        body.materialMain !==
        undefined
      ) {
        data.materialMain =
          normalizeNullableText(
            body.materialMain
          );
      }

      if (
        body.technique !==
        undefined
      ) {
        data.technique =
          normalizeNullableText(
            body.technique
          );
      }

      if (
  body.styleTags !==
  undefined
) {
  data.styleTags =
    Array.isArray(
      body.styleTags
    )
      ? body.styleTags
          .map((tag) =>
            String(
              tag || ""
            ).trim()
          )
          .filter(Boolean)
      : String(
          body.styleTags ||
            ""
        )
          .split(",")
          .map((tag) =>
            tag.trim()
          )
          .filter(Boolean);
}

if (
  body.occasionTags !==
  undefined
) {
  data.occasionTags =
    Array.isArray(
      body.occasionTags
    )
      ? body.occasionTags
          .map((tag) =>
            String(
              tag || ""
            ).trim()
          )
          .filter(Boolean)
      : String(
          body.occasionTags ||
            ""
        )
          .split(",")
          .map((tag) =>
            tag.trim()
          )
          .filter(Boolean);
}

      if (
        body.dimensions !==
        undefined
      ) {
        data.dimensions =
          normalizeNullableText(
            body.dimensions
          );
      }

      if (
        body.careInstructions !==
        undefined
      ) {
        data.careInstructions =
          normalizeNullableText(
            body.careInstructions
          );
      }

      if (
        body.specialNotes !==
        undefined
      ) {
        data.specialNotes =
          normalizeNullableText(
            body.specialNotes
          );
      }

      /* =================================================
         GPSR (Regulamentul UE 2023/988)

         Adminul poate corecta/completa aceste câmpuri
         (ex. la cererea vendorului prin suport), dar nu
         le completează automat - dacă nu sunt trimise
         explicit în body, rămân neatinse.
      ================================================= */

      const gpsrValidation =
        validateGpsrConsistency(
          body,
          existing
        );

      if (!gpsrValidation.ok) {
        return res
          .status(400)
          .json({
            error:
              gpsrValidation.error,

            message:
              gpsrValidation.message,
          });
      }

      Object.assign(
        data,
        pickGpsrPatchFromBody(body)
      );

      /* profil logistic (produsul ambalat): aceeași validare ca la vendor */
      const shippingValidation =
        validateShippingProfile(body, existing);

      if (!shippingValidation.ok) {
        return res.status(400).json({
          error: shippingValidation.error,
          field: shippingValidation.field,
          message: shippingValidation.message,
        });
      }

      Object.assign(data, shippingValidation.data);

      /* =================================================
         ACTIV / ASCUNS
      ================================================= */

      if (
        body.isActive !==
        undefined
      ) {
        data.isActive =
          normalizeBoolean(
            body.isActive,
            existing.isActive
          );
      }

      if (
        body.isHidden !==
        undefined
      ) {
        data.isHidden =
          normalizeBoolean(
            body.isHidden,
            existing.isHidden
          );
      }

      /* =================================================
         TIP COMANDĂ
      ================================================= */

      let finalOrderMode =
        String(
          existing.orderMode ||
           "DIRECT"
        ).toUpperCase();

      if (
        body.orderMode !==
        undefined
      ) {
        const orderMode =
          normalizeAdminOrderMode(
            body.orderMode
          );

        const allowedModes = [
          "DIRECT",
          "OPTIONS",
          "QUOTE_ONLY",
        ];

        if (
          !allowedModes.includes(
            orderMode
          )
        ) {
          return res
            .status(400)
            .json({
              error:
                "invalid_order_mode",

              message:
                "Tipul de comandă nu este valid.",
            });
        }

        finalOrderMode =
          orderMode;

        data.orderMode =
          orderMode;
      }

      /* =================================================
         SCHEME PERSONALIZARE
      ================================================= */

      if (
        body.optionsSchema !==
        undefined
      ) {
        /*
         * Adminul poate corecta diferențele de preț ale variantelor
         * (configurarea produsului), NU prețul de bază.
         */
        const pricedOptions =
          normalizeOptionsSchemaPricing(
            carryCombinationOverrides(
              normalizeArray(
                body.optionsSchema
              ),
              existing.optionsSchema
            ),
            {
              repeatedGroups:
                normalizeArray(
                  body.repeatedGroups ??
                    existing.repeatedGroups
                ),
            }
          );

        if (pricedOptions.error) {
          return res
            .status(400)
            .json({
              error:
                pricedOptions.error,

              message:
                pricedOptions.message,

              errors:
                pricedOptions.errors,
            });
        }

        data.optionsSchema =
          pricedOptions.optionsSchema;
      }

      if (
        body.customSchema !==
        undefined
      ) {
        data.customSchema =
          normalizeArray(
            body.customSchema
          );
      }

      if (
        body.repeatedGroups !==
        undefined
      ) {
        data.repeatedGroups =
          normalizeArray(
            body.repeatedGroups
          );
      }

      if (
        body.quoteSchema !==
        undefined
      ) {
        data.quoteSchema =
          normalizeArray(
            body.quoteSchema
          );
      }

      /* =================================================
         REGULI DUPĂ orderMode

         Doar când payload-ul atinge modul sau schemele.
         Editarea unui câmp simplu (ex. titlul) nu rescrie
         schemele / acceptsCustom ale produsului.
      ================================================= */

      const touchesOrderConfig =
        ORDER_CONFIG_KEYS.some(
          (key) =>
            body[key] !==
            undefined
        );

      if (
        touchesOrderConfig &&
        finalOrderMode ===
        "DIRECT"
      ) {
        data.acceptsCustom =
          false;

        data.optionsSchema =
          [];

        data.customSchema =
          [];

        data.repeatedGroups =
          [];

        data.quoteSchema =
          [];
      }

      if (
        touchesOrderConfig &&
        finalOrderMode ===
        "OPTIONS"
      ) {
        data.acceptsCustom =
          true;

        /*
         * Cererea de ofertă nu
         * aparține modului OPTIONS.
         */
        data.quoteSchema =
          [];
      }

      if (
        touchesOrderConfig &&
        finalOrderMode ===
        "QUOTE_ONLY"
      ) {
        data.acceptsCustom =
          true;

        /*
         * NU resetăm priceCents la 0 aici - trecerea pe QUOTE_ONLY
         * păstrează prețul orientativ existent (Adminul nu modifică
         * deloc prețul, vezi blocul PREȚ de mai sus).
         */

        data.optionsSchema =
          [];

        data.customSchema =
          [];

        data.repeatedGroups =
          [];
      }

      /*
       * Dacă frontend-ul trimite
       * explicit acceptsCustom,
       * îl respectăm doar dacă
       * modul permite asta.
       */
      if (
        body.acceptsCustom !==
          undefined &&
        finalOrderMode !==
        "DIRECT"
      ) {
        data.acceptsCustom =
          Boolean(
            body.acceptsCustom
          );
      }

      /* =================================================
         DISPONIBILITATE
      ================================================= */

      if (
        body.availability !==
        undefined
      ) {
        const availability =
          normalizeText(
            body.availability
          ).toUpperCase();

        const allowed =
          [
            "READY",
            "MADE_TO_ORDER",
            "PREORDER",
            "SOLD_OUT",
          ];

        if (
          !allowed.includes(
            availability
          )
        ) {
          return res
            .status(400)
            .json({
              error:
                "invalid_availability",

              message:
                "Disponibilitatea produsului nu este validă.",
            });
        }

        data.availability =
          availability;
      }

      /* =================================================
         TIMP EXECUȚIE
      ================================================= */

      if (
        body.leadTimeDays !==
        undefined
      ) {
        if (
          body.leadTimeDays ===
            null ||
          body.leadTimeDays ===
            ""
        ) {
          data.leadTimeDays =
            null;
        } else {
          const days =
            Number.parseInt(
              body.leadTimeDays,
              10
            );

          if (
            !Number.isFinite(
              days
            ) ||
            days < 1
          ) {
            return res
              .status(400)
              .json({
                error:
                  "invalid_lead_time",

                message:
                  "Timpul de execuție trebuie să fie de minimum o zi.",
              });
          }

          data.leadTimeDays =
            days;
        }
      }

      /* =================================================
         STOC
      ================================================= */

      if (
        body.readyQty !==
        undefined
      ) {
        if (
          body.readyQty ===
            null ||
          body.readyQty === ""
        ) {
          data.readyQty =
            null;
        } else {
          const qty =
            Number.parseInt(
              body.readyQty,
              10
            );

          if (
            !Number.isFinite(
              qty
            ) ||
            qty < 0
          ) {
            return res
              .status(400)
              .json({
                error:
                  "invalid_ready_qty",

                message:
                  "Cantitatea disponibilă nu este validă.",
              });
          }

          data.readyQty =
            qty;
        }
      }

      /* =================================================
         DATA PRECOMANDĂ
      ================================================= */

      if (
        body.nextShipDate !==
        undefined
      ) {
        if (
          body.nextShipDate ===
            null ||
          body.nextShipDate ===
            ""
        ) {
          data.nextShipDate =
            null;
        } else {
          const date =
            normalizeDateOrNull(
              body.nextShipDate
            );

          if (!date) {
            return res
              .status(400)
              .json({
                error:
                  "invalid_next_ship_date",

                message:
                  "Data estimată de livrare nu este validă.",
              });
          }

          data.nextShipDate =
            date;
        }
      }

      /* =================================================
         CURĂȚARE DUPĂ DISPONIBILITATE
      ================================================= */

      const finalAvailability =
        data.availability ||
        existing.availability ||
        "READY";

      // doar când payload-ul atinge disponibilitatea - altfel
      // editarea titlului ar rescrie stocul (ex. 0 -> null)
      const touchesAvailability =
        AVAILABILITY_KEYS.some(
          (key) =>
            body[key] !==
            undefined
        );

      if (
        touchesAvailability &&
        finalAvailability ===
        "READY"
      ) {
        data.leadTimeDays =
          null;

        data.nextShipDate =
          null;
      }

      if (
        touchesAvailability &&
        finalAvailability ===
        "MADE_TO_ORDER"
      ) {
        data.readyQty =
          null;

        data.nextShipDate =
          null;

        if (
          data.leadTimeDays ==
            null &&
          existing.leadTimeDays ==
            null
        ) {
          data.leadTimeDays =
            1;
        }
      }

      if (
        touchesAvailability &&
        finalAvailability ===
        "PREORDER"
      ) {
        data.readyQty =
          null;

        data.leadTimeDays =
          null;
      }

      if (
        touchesAvailability &&
        finalAvailability ===
        "SOLD_OUT"
      ) {
        data.readyQty =
          0;

        data.leadTimeDays =
          null;

        data.nextShipDate =
          null;
      }

      /* =================================================
         Nu avem nimic de modificat
      ================================================= */

      if (
        Object.keys(data)
          .length === 0
      ) {
        return res.json({
          ok: true,

          message:
            "Nu există modificări de salvat.",

          product:
            existing,
        });
      }

      /* =================================================
         UPDATE
      ================================================= */

      // Târg Artfest: preț blocat după termen / unicat rezervat la târg
      const updated =
        await guardedProductUpdate(productId, data, (db) =>
          db.product.update({
            where: {
              id: productId,
            },

            data,

            include: {
              additionalCategories: true,
              service: {
                include: {
                  type: true,

                  vendor: {
                    select: {
                      id: true,
                      displayName: true,
                    },
                  },

                  profile: true,
                },
              },
            },
          })
        );

      // titlul pentru feed-ul Google: în fundal, doar dacă datele s-au schimbat
      queueFeedTitleRefresh(updated.id);

      console.info(
        "[ADMIN PRODUCT UPDATE]",
        {
          productId:
            updated.id,

          adminUserId:
            req.user?.sub ||
            null,

          fields:
            Object.keys(data),
        }
      );

      return res.json({
        ok: true,

        message:
          "Produsul a fost actualizat.",

        product: {
          ...updated,

          // chei simple, ca în celelalte răspunsuri de produs
          additionalCategories:
            additionalCategoryKeys(updated),

          /*
           * Pentru formularul frontend
           * este mai comod să avem și
           * prețul în lei.
           */
          price:
            Number(
              updated.priceCents ||
                0
            ) / 100,

          ownerVendorId:
            updated.service
              ?.vendorId ||
            null,
        },
      });
    } catch (error) {
      if (sendFairLockError(res, error)) return;

      console.error(
        "PATCH /api/admin/products/:id error:",
        error
      );

      return res
        .status(500)
        .json({
          error:
            "admin_product_update_failed",

          message:
            "Produsul nu a putut fi actualizat.",
        });
    }
  }
);

/* =========================================================
   Categorii individuale ale magazinului (vizualizare / corectură Admin)
   Doar legăturile produs - categorie din ACELAȘI magazin; produsul
   (categoria Artfest, stocul, moderarea) rămâne neatins. Fără drept de
   plan: Adminul poate corecta și configurația păstrată a unui magazin Basic.
========================================================= */

const storeCategoryError = (res, error, label) => {
  if (error instanceof StoreCategoryError) {
    const { status, code, message, ...extra } = error;
    return res.status(status).json({ error: code, message, ...extra });
  }
  console.error(label, error?.message || error);
  return res.status(500).json({ error: "internal_error" });
};

// Administrarea categoriilor individuale ale unui magazin, din Admin (corectură, fără drept de plan).
const adminStoreCategory = (run, status = 200) => async (req, res) => {
  try {
    const vendorId = await storeVendorIdForAdmin(prisma, req.params.serviceId);
    // imaginea: doar fișiere încărcate de Adminul care salvează (sau valoarea deja salvată)
    const ctx = { vendorId, serviceId: req.params.serviceId, rights: ADMIN_STORE_CATEGORY_RIGHTS, uploaderId: req.user?.sub || null };
    return res.status(status).json(await run(ctx, req));
  } catch (error) {
    return storeCategoryError(res, error, `${req.method} /admin/store-categories`);
  }
};
router.get("/store-categories/stores/:serviceId", adminStoreCategory((ctx) => listStoreCategories(ctx)));
router.post(
  "/store-categories/stores/:serviceId",
  adminStoreCategory((ctx, req) => createStoreCategory({ ...ctx, body: req.body || {} }).then((item) => ({ item })), 201)
);
router.patch(
  "/store-categories/stores/:serviceId/:categoryId",
  adminStoreCategory((ctx, req) => updateStoreCategory({ ...ctx, categoryId: req.params.categoryId, body: req.body || {} }).then((item) => ({ item })))
);
router.delete(
  "/store-categories/stores/:serviceId/:categoryId",
  adminStoreCategory((ctx, req) => deleteStoreCategory({ ...ctx, categoryId: req.params.categoryId }))
);
router.post(
  "/store-categories/stores/:serviceId/reorder",
  adminStoreCategory((ctx, req) => reorderStoreCategories({ ...ctx, body: req.body || {} }))
);

router.get("/products/:id/store-categories", async (req, res) => {
  try {
    return res.json(await getProductStoreCategories({ productId: req.params.id, actor: { admin: true } }));
  } catch (error) {
    return storeCategoryError(res, error, "GET /admin/products/:id/store-categories");
  }
});

router.put("/products/:id/store-categories", async (req, res) => {
  try {
    return res.json(
      await setProductStoreCategories({ productId: req.params.id, categoryIds: req.body?.storeCategoryIds, actor: { admin: true } })
    );
  } catch (error) {
    return storeCategoryError(res, error, "PUT /admin/products/:id/store-categories");
  }
});

export default router;