// src/routes/vendorCatalogProductsRoutes.js

import { ProductLimitError, createProductWithinLimit, productLimitErrorBody } from "../services/productLimits.js";
import express from "express";

import {
  prisma,
} from "../db.js";
import { HELD_PRIVATE_ERROR, isHeldPrivate } from "../services/productReviewRequest.js";
import { queueFeedTitleRefresh } from "../services/feedTitleService.js";
import { gpsrDeclarationAllowsPublication } from "../lib/gpsrDeclaration.js";

import {
  authRequired,
  enforceTokenVersion,
  requireRole,
} from "../api/auth.js";

import {
  getCatalogProductsRoute,
} from "../ai/manifests/catalogProducts.manifest.js";

import {
  isGpsrComplete,
  VENDOR_GPSR_SELECT,
} from "../lib/gpsrCompliance.js";
import {
  guardedProductDelete,
  guardedProductUpdate,
  sendFairLockError,
} from "../services/fairProductLock.js";

const router =
  express.Router();

/* =========================================================
   ACCESS
========================================================= */

const vendorAccess = [
  authRequired,

  enforceTokenVersion,

  requireRole(
    "VENDOR",
    "ADMIN"
  ),
];

router.use(
  ...vendorAccess
);

/* =========================================================
   HELPERS
========================================================= */

function normalizeIds(
  value
) {
  if (
    !Array.isArray(
      value
    )
  ) {
    return [];
  }

  return Array.from(
    new Set(
      value
        .map((id) =>
          String(
            id || ""
          ).trim()
        )
        .filter(Boolean)
    )
  ).slice(
    0,
    500
  );
}

/*
 * Produce un WHERE care permite
 * accesul doar la produsele vendorului
 * autentificat.
 */

/*
 * Produs nou (ex. duplicat) + titlul pentru feed-ul Google programat în
 * fundal (nu blochează; la eșec feed-ul folosește title).
 */
async function createProductWithFeedTitle(args) {
  // limita de produse a magazinului (services/productLimits.js), sub blocarea magazinului
  const product = await createProductWithinLimit({
    db: prisma,
    serviceId: args?.data?.serviceId,
    create: (tx) => tx.product.create(args),
  });
  queueFeedTitleRefresh(product.id);
  return product;
}

function ownedProductWhere(
  userId,
  ids = null
) {
  return {
    ...(ids
      ? {
          id: {
            in: ids,
          },
        }
      : {}),

    service: {
      vendor: {
        userId,
      },
    },
  };
}

function getMainImage(
  product
) {
  if (
    !Array.isArray(
      product.images
    )
  ) {
    return "";
  }

  return (
    product.images.find(
      Boolean
    ) || ""
  );
}

function optionValueLabel(
  value
) {
  if (
    typeof value ===
    "string"
  ) {
    return value;
  }

  return String(
    value?.label ||
      value?.name ||
      value?.value ||
      ""
  ).trim();
}

function getOptionsText(
  schema
) {
  if (
    !Array.isArray(
      schema
    )
  ) {
    return [];
  }

  return schema
    .map((option) => {
      const label =
        String(
          option?.label ||
            option?.name ||
            option?.key ||
            ""
        ).trim();

      if (!label) {
        return null;
      }

      const values =
        Array.isArray(
          option?.values
        )
          ? option.values
              .map(
                optionValueLabel
              )
              .filter(Boolean)
          : [];

      return values.length
        ? `${label}: ${values.join(
            ", "
          )}`
        : label;
    })
    .filter(Boolean);
}

function getFieldLabels(
  schema
) {
  if (
    !Array.isArray(
      schema
    )
  ) {
    return [];
  }

  return schema
    .map((field) =>
      String(
        field?.label ||
          field?.name ||
          field?.key ||
          ""
      ).trim()
    )
    .filter(Boolean);
}

function buildVariantsText(
  product
) {
  const parts = [
    ...getOptionsText(
      product.optionsSchema
    ),

    ...getFieldLabels(
      product.customSchema
    ),

    ...getFieldLabels(
      product.quoteSchema
    ),
  ];

  return parts.join(
    " · "
  );
}

function mapCatalogProduct(
  product
) {
  return {
    id:
      product.id,

    serviceId:
      product.serviceId,

    store:
      product.service
        ? {
            id:
              product.service.id,

            title:
              product.service.title,

            slug:
              product.service
                .profile
                ?.slug ||
              null,
          }
        : null,

    title:
      product.title ||
      "",

    image:
      getMainImage(
        product
      ),

    images:
      Array.isArray(
        product.images
      )
        ? product.images
        : [],

    price:
      product.priceCents !==
        null &&
      product.priceCents !==
        undefined
        ? Number(
            product.priceCents
          ) / 100
        : null,

    currency:
      product.currency ||
      "RON",

    stock:
      product.readyQty ??
      null,

    availability:
      product.availability ||
      null,

    orderMode:
      product.orderMode ||
      "DIRECT",

    category:
      product.category ||
      "",

    active:
      !!product.isActive,

    hidden:
      !!product.isHidden,

    moderationStatus:
      product.moderationStatus ||
      null,

    variants:
      buildVariantsText(
        product
      ),

    optionsSchema:
      Array.isArray(
        product.optionsSchema
      )
        ? product.optionsSchema
        : [],

    customSchema:
      Array.isArray(
        product.customSchema
      )
        ? product.customSchema
        : [],

    quoteSchema:
      Array.isArray(
        product.quoteSchema
      )
        ? product.quoteSchema
        : [],

    repeatedGroups:
      Array.isArray(
        product.repeatedGroups
      )
        ? product.repeatedGroups
        : [],

    createdAt:
      product.createdAt,

    updatedAt:
      product.updatedAt,

    gpsrComplete:
      isGpsrComplete(product, product.service?.vendor ?? null),
  };
}

/* =========================================================
   GET /
   LISTARE PRODUSE
========================================================= */

router.get(
  getCatalogProductsRoute(
    "list"
  ),

  async (
    req,
    res
  ) => {
    try {
      const [
        products,
        productStores,
      ] =
        await Promise.all([
          prisma.product.findMany({
            where:
              ownedProductWhere(
                req.user.sub
              ),

            orderBy: {
              createdAt:
                "desc",
            },

            select: {
              id: true,
              serviceId: true,
              title: true,
              priceCents: true,
              currency: true,
              images: true,
              readyQty: true,
              availability: true,
              orderMode: true,
              category: true,
              isActive: true,
              isHidden: true,
              moderationStatus: true,
              optionsSchema: true,
              customSchema: true,
              quoteSchema: true,
              repeatedGroups: true,
              createdAt: true,
              updatedAt: true,

              isOwnManufacturer: true,
              manufacturerName: true,
              manufacturerAddress: true,
              manufacturerEmail: true,
              manufacturerInEU: true,
              responsiblePersonName: true,
              responsiblePersonAddress: true,
              responsiblePersonEmail: true,
              safetyWarnings: true,
              isForChildren: true,

              service: {
                select: {
                  id: true,
                  title: true,

                  profile: {
                    select: {
                      slug: true,
                    },
                  },

                  // sursa centrală GPSR („Eu sunt producătorul”)
                  vendor: {
                    select: VENDOR_GPSR_SELECT,
                  },
                },
              },
            },
          }),

          /*
           * Încărcăm separat magazinele de produse ale
           * vendorului. Astfel putem adăuga primul produs
           * chiar dacă momentan catalogul este gol.
           *
           * IMPORTANT:
           * Modelul Prisma este VendorService,
           * deci folosim prisma.vendorService.
           */
          prisma.vendorService.findMany({
            where: {
              vendor: {
                userId:
                  req.user.sub,
              },

              type: {
                code:
                  "products",
              },
            },

            select: {
              id: true,
              title: true,

              profile: {
                select: {
                  slug: true,
                },
              },
            },
          }),
        ]);

      const items =
        products.map(
          mapCatalogProduct
        );

      const stores =
        productStores
          .map(
            (service) => ({
              id:
                service.id,

              title:
                service.title ||
                "",

              slug:
                service.profile
                  ?.slug ||
                null,
            })
          )
          .filter(
            (store) =>
              !!store.slug
          );

      const defaultStoreSlug =
        stores.length === 1
          ? stores[0].slug
          : null;

      const activeCount =
        items.filter(
          (product) =>
            product.active
        ).length;

      return res.json({
        items,

        total:
          items.length,

        activeCount,

        inactiveCount:
          items.length -
          activeCount,

        stores,

        defaultStoreSlug,
      });
    } catch (error) {
      console.error(
        "[catalog-products] list:",
        error
      );

      return res
        .status(500)
        .json({
          error:
            "catalog_products_load_failed",

          message:
            "Produsele nu au putut fi încărcate.",
        });
    }
  }
);

/* =========================================================
   PATCH /bulk-status

   BODY:
   {
     ids: ["id1", "id2"],
     active: true
   }
========================================================= */

router.patch(
  getCatalogProductsRoute(
    "bulkStatus"
  ),

  express.json(),

  async (
    req,
    res
  ) => {
    try {
      const ids =
        normalizeIds(
          req.body?.ids
        );

      const active =
        req.body?.active;

      if (!ids.length) {
        return res
          .status(400)
          .json({
            error:
              "ids_required",

            message:
              "Selectează cel puțin un produs.",
          });
      }

      if (
        typeof active !==
        "boolean"
      ) {
        return res
          .status(400)
          .json({
            error:
              "active_required",

            message:
              "Statusul produsului lipsește.",
          });
      }

      /*
       * Activare: produsele private pentru ajutorul Artfest rămân inactive.
       * Se caută pozitiv (un filtru NOT pe Json ar exclude și produsele
       * fără aiModeration), iar celelalte produse se actualizează ca înainte.
       */
      let allowedIds = ids;
      let skippedHeld = 0;

      if (active) {
        const marked =
          await prisma.product.findMany({
            where: {
              ...ownedProductWhere(
                req.user.sub,
                ids
              ),
              aiModeration: {
                path: ["reviewRequest", "holdPrivate"],
                equals: true,
              },
            },
            select: {
              id: true,
              aiModeration: true,
            },
          });

        const heldIds = new Set(
          marked
            .filter(isHeldPrivate)
            .map((product) => product.id)
        );

        allowedIds = ids.filter(
          (id) => !heldIds.has(id)
        );
        skippedHeld =
          ids.length - allowedIds.length;
      }

      /*
       * Declarația GPSR: produsele create după intrarea în vigoare a regulii,
       * fără declarație pentru datele curente, nu se activează în masă
       * (produsele vechi și cele deja active rămân ca înainte).
       */
      let skippedGpsr = 0;

      if (active && allowedIds.length) {
        const candidates =
          await prisma.product.findMany({
            where: ownedProductWhere(req.user.sub, allowedIds),
            select: {
              id: true,
              createdAt: true,
              isActive: true,
              isOwnManufacturer: true,
              manufacturerName: true,
              manufacturerAddress: true,
              manufacturerEmail: true,
              manufacturerInEU: true,
              responsiblePersonName: true,
              responsiblePersonAddress: true,
              responsiblePersonEmail: true,
              safetyWarnings: true,
              isForChildren: true,
              service: { select: { vendor: { select: { id: true, ...VENDOR_GPSR_SELECT } } } },
            },
          });

        const blocked = new Set();
        for (const product of candidates) {
          if (product.isActive) continue;
          const allowed = await gpsrDeclarationAllowsPublication(prisma, {
            product,
            vendor: product.service?.vendor ?? null,
          });
          if (!allowed) blocked.add(product.id);
        }

        allowedIds = allowedIds.filter((id) => !blocked.has(id));
        skippedGpsr = blocked.size;
      }

      const result =
        await prisma.product.updateMany({
          where:
            ownedProductWhere(
              req.user.sub,
              allowedIds
            ),

          data: {
            isActive:
              active,
          },
        });

      return res.json({
        ok: true,

        updated:
          result.count,

        ...(skippedHeld ? { skippedHeld } : {}),

        ...(skippedGpsr ? { skippedGpsr } : {}),

        active,
      });
    } catch (error) {
      console.error(
        "[catalog-products] bulk status:",
        error
      );

      return res
        .status(500)
        .json({
          error:
            "bulk_status_failed",

          message:
            "Statusul produselor nu a putut fi modificat.",
        });
    }
  }
);

/* =========================================================
   DELETE /bulk

   BODY:
   {
     ids: ["id1", "id2"]
   }
========================================================= */

router.delete(
  getCatalogProductsRoute(
    "bulkDelete"
  ),

  express.json(),

  async (
    req,
    res
  ) => {
    try {
      const ids =
        normalizeIds(
          req.body?.ids
        );

      if (!ids.length) {
        return res
          .status(400)
          .json({
            error:
              "ids_required",

            message:
              "Selectează cel puțin un produs.",
          });
      }

      // Târg Artfest: produsele din inventarul activ nu se șterg
      const result =
        await guardedProductDelete(ids, (db) =>
          db.product.deleteMany({
            where:
              ownedProductWhere(
                req.user.sub,
                ids
              ),
          })
        );

      return res.json({
        ok: true,

        deleted:
          result.count,
      });
    } catch (error) {
      if (sendFairLockError(res, error)) return;

      console.error(
        "[catalog-products] bulk delete:",
        error
      );

      return res
        .status(500)
        .json({
          error:
            "bulk_delete_failed",

          message:
            "Produsele nu au putut fi șterse.",
        });
    }
  }
);

/* =========================================================
   PATCH /bulk-price

   BODY:
   {
     ids: ["id1", "id2"],
     price: 45.50
   }
========================================================= */

router.patch(
  getCatalogProductsRoute(
    "bulkPrice"
  ),

  express.json(),

  async (
    req,
    res
  ) => {
    try {
      const ids =
        normalizeIds(
          req.body?.ids
        );

      const price =
        Number(
          req.body?.price
        );

      if (!ids.length) {
        return res
          .status(400)
          .json({
            error:
              "ids_required",

            message:
              "Selectează cel puțin un produs.",
          });
      }

      if (
        !Number.isFinite(
          price
        ) ||
        price < 0
      ) {
        return res
          .status(400)
          .json({
            error:
              "invalid_price",

            message:
              "Introdu un preț valid.",
          });
      }

      const priceCents =
        Math.round(
          price * 100
        );

      // Târg Artfest: preț blocat după termen pentru produsele din inventar
      const result =
        await guardedProductUpdate(ids, { priceCents }, (db) =>
          db.product.updateMany({
            where:
              ownedProductWhere(
                req.user.sub,
                ids
              ),

            data: {
              priceCents,
            },
          })
        );

      return res.json({
        ok: true,

        updated:
          result.count,

        price,

        priceCents,
      });
    } catch (error) {
      if (sendFairLockError(res, error)) return;

      console.error(
        "[catalog-products] bulk price:",
        error
      );

      return res
        .status(500)
        .json({
          error:
            "bulk_price_failed",

          message:
            "Prețul produselor nu a putut fi modificat.",
        });
    }
  }
);

/* =========================================================
   PATCH /bulk-category

   BODY:
   {
     ids: ["id1", "id2"],
     category: "Cadouri"
   }
========================================================= */

router.patch(
  getCatalogProductsRoute(
    "bulkCategory"
  ),

  express.json(),

  async (
    req,
    res
  ) => {
    try {
      const ids =
        normalizeIds(
          req.body?.ids
        );

      const category =
        String(
          req.body?.category ||
            ""
        )
          .trim()
          .slice(
            0,
            150
          );

      if (!ids.length) {
        return res
          .status(400)
          .json({
            error:
              "ids_required",

            message:
              "Selectează cel puțin un produs.",
          });
      }

      if (!category) {
        return res
          .status(400)
          .json({
            error:
              "category_required",

            message:
              "Introdu categoria.",
          });
      }

      const ownedWhere =
        ownedProductWhere(
          req.user.sub,
          ids
        );

      const [result] =
        await prisma.$transaction([
        prisma.product.updateMany({
          where:
            ownedWhere,

          data: {
            category,

            /*
             * Categoria modifică
             * informația publică,
             * deci produsul intră
             * din nou în moderare.
             */
            moderationStatus:
              "PENDING",

            moderationMessage:
              null,

            submittedAt:
              new Date(),

            reviewedAt:
              null,

            reviewedByUserId:
              null,

            approvedAt:
              null,
          },
        }),

        /*
         * Noua categorie PRINCIPALĂ nu poate
         * rămâne și SUPLIMENTARĂ.
         */
        prisma.productAdditionalCategory.deleteMany({
          where: {
            category,
            product: ownedWhere,
          },
        }),
      ]);

      // categoria schimbată -> titlurile pentru feed se regenerează în fundal
      for (const productId of ids) {
        queueFeedTitleRefresh(productId);
      }

      return res.json({
        ok: true,

        updated:
          result.count,

        category,

        moderationStatus:
          "PENDING",
      });
    } catch (error) {
      console.error(
        "[catalog-products] bulk category:",
        error
      );

      return res
        .status(500)
        .json({
          error:
            "bulk_category_failed",

          message:
            "Categoria nu a putut fi modificată.",
        });
    }
  }
);

/* =========================================================
   POST /:productId/duplicate

   Creează o copie a produsului.

   Reguli:
   - produsul trebuie să aparțină vendorului;
   - copia rămâne în același magazin;
   - păstrează imaginile;
   - păstrează variantele;
   - păstrează personalizarea;
   - copia este INACTIVĂ;
   - copia intră în moderare.
========================================================= */

router.post(
  getCatalogProductsRoute(
    "duplicate"
  ),

  async (
    req,
    res
  ) => {
    try {
      const productId =
        String(
          req.params
            ?.productId ||
            ""
        ).trim();

      if (!productId) {
        return res
          .status(400)
          .json({
            error:
              "product_id_required",

            message:
              "Produsul nu a fost specificat.",
          });
      }

      /*
       * Încărcăm produsul numai dacă
       * aparține vendorului autentificat.
       */
      const source =
        await prisma.product.findFirst({
          where: {
            id:
              productId,

            service: {
              vendor: {
                userId:
                  req.user.sub,
              },
            },
          },

          select: {
            id: true,

            serviceId: true,

            title: true,

            description: true,

            priceCents: true,

            currency: true,

            images: true,

            category: true,

            additionalCategories: {
              select: {
                category: true,
                position: true,
              },
            },

            color: true,

            materialMain:
              true,

            technique:
              true,

            styleTags:
              true,

            occasionTags:
              true,

            dimensions:
              true,
            shippingWeightGrams: true,
            shippingLengthCm: true,
            shippingWidthCm: true,
            shippingHeightCm: true,

            careInstructions:
              true,

            specialNotes:
              true,

            availability:
              true,

            readyQty:
              true,

            leadTimeDays:
              true,

            nextShipDate:
              true,

            acceptsCustom:
              true,

            orderMode:
              true,

            optionsSchema:
              true,

            customSchema:
              true,

            repeatedGroups:
              true,

            quoteSchema:
              true,

            aiModeration:
              true,
          },
        });

      if (!source) {
        return res
          .status(404)
          .json({
            error:
              "product_not_found",

            message:
              "Produsul nu a fost găsit sau nu îți aparține.",
          });
      }

      // o copie nu moștenește marcajul și ar ocoli protecția
      if (isHeldPrivate(source)) {
        return res
          .status(409)
          .json(HELD_PRIVATE_ERROR);
      }

      const baseTitle =
        String(
          source.title ||
            "Produs"
        ).trim();

      /*
       * Păstrăm o limită rezonabilă
       * pentru titlul copiei.
       */
      const duplicatedTitle =
        `${baseTitle} - copie`
          .slice(
            0,
            250
          );

      const duplicated =
        await createProductWithFeedTitle({
          data: {
            /*
             * Același magazin.
             */
            serviceId:
              source.serviceId,

            title:
              duplicatedTitle,

            description:
              source.description,

            priceCents:
              source.priceCents,

            currency:
              source.currency ||
              "RON",

            images:
              Array.isArray(
                source.images
              )
                ? source.images
                : [],

            category:
              source.category,

            // copia păstrează și categoriile suplimentare
            additionalCategories: {
              create:
                (source.additionalCategories || []).map(
                  (row) => ({
                    category: row.category,
                    position: row.position,
                  })
                ),
            },

            color:
              source.color,

            materialMain:
              source.materialMain,

            technique:
              source.technique,

            styleTags:
              Array.isArray(
                source.styleTags
              )
                ? source.styleTags
                : [],

            occasionTags:
              Array.isArray(
                source.occasionTags
              )
                ? source.occasionTags
                : [],

            dimensions:
              source.dimensions,

            // același ambalaj -> același profil logistic
            shippingWeightGrams:
              source.shippingWeightGrams,
            shippingLengthCm:
              source.shippingLengthCm,
            shippingWidthCm:
              source.shippingWidthCm,
            shippingHeightCm:
              source.shippingHeightCm,

            careInstructions:
              source.careInstructions,

            specialNotes:
              source.specialNotes,

            availability:
              source.availability,

            readyQty:
              source.readyQty,

            leadTimeDays:
              source.leadTimeDays,

            nextShipDate:
              source.nextShipDate,

            acceptsCustom:
              !!source.acceptsCustom,

            orderMode:
              source.orderMode,

            /*
             * Copiem structurile JSON.
             */
            optionsSchema:
              source.optionsSchema,

            customSchema:
              source.customSchema,

            repeatedGroups:
              source.repeatedGroups,

            quoteSchema:
              source.quoteSchema,

            /*
             * Copia NU este publicată automat.
             */
            isActive:
              false,

            isHidden:
              false,

            /*
             * Copia intră în moderare.
             */
            moderationStatus:
              "PENDING",

            moderationMessage:
              null,

            submittedAt:
              new Date(),

            reviewedAt:
              null,

            reviewedByUserId:
              null,

            approvedAt:
              null,
          },
        });

      return res
        .status(201)
        .json({
          ok: true,

          message:
            "Produsul a fost duplicat. Copia este momentan inactivă.",

          product: {
            id:
              duplicated.id,

            title:
              duplicated.title,

            serviceId:
              duplicated.serviceId,

            isActive:
              duplicated.isActive,

            moderationStatus:
              duplicated.moderationStatus,
          },
        });
    } catch (error) {
      if (error instanceof ProductLimitError) return res.status(402).json(productLimitErrorBody(error.info));
      console.error(
        "[catalog-products] duplicate:",
        error
      );

      return res
        .status(500)
        .json({
          error:
            "product_duplicate_failed",

          message:
            "Produsul nu a putut fi duplicat.",
        });
    }
  }
);

export default router;