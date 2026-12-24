import { Router } from "express";
import { prisma } from "../db.js";
import { marketplaceEligibleClause, marketplaceVendorEligibleClause } from "../lib/marketplaceVisibility.js";

import {
  CATEGORIES,
  CATEGORY_SET,
  CATEGORIES_DETAILED,
} from "../constants/categories.js";

import {
  normalizeCityName,
  hasRomanianDiacritics,
} from "../utils/cityUtils.js";

import {
  applyPromotionsToProducts,
} from "../services/productPromotionPrice.js";

const router = Router();

/* =========================================================
   HELPERS
========================================================= */

function buildStoreOrderBy(sort) {
  switch (
    String(sort || "new")
      .trim()
      .toLowerCase()
  ) {
    case "name_asc":
      return [
        {
          displayName:
            "asc",
        },
        {
          createdAt:
            "desc",
        },
        {
          id:
            "desc",
        },
      ];

    case "name_desc":
      return [
        {
          displayName:
            "desc",
        },
        {
          createdAt:
            "desc",
        },
        {
          id:
            "desc",
        },
      ];

    case "popular":
      return [
        {
          createdAt:
            "desc",
        },
        {
          id:
            "desc",
        },
      ];

    case "new":
    default:
      return [
        {
          createdAt:
            "desc",
        },
        {
          id:
            "desc",
        },
      ];
  }
}

function pickBetterLabel(
  existing,
  candidate
) {
  if (!existing) {
    return candidate;
  }

  if (!candidate) {
    return existing;
  }

  if (
    hasRomanianDiacritics(
      candidate
    ) &&
    !hasRomanianDiacritics(
      existing
    )
  ) {
    return candidate;
  }

  return existing;
}

function publicSellerTypeFromBilling(
  billing
) {
  const hasBusinessBillingData =
    Boolean(
      billing?.legalType ||
        billing?.companyName ||
        billing?.cui ||
        billing?.regCom ||
        billing?.vatStatus
    );

  const sellerType =
    billing?.sellerType ||
    (
      hasBusinessBillingData
        ? "verified_business"
        : null
    );

  if (
    sellerType ===
    "independent_creator"
  ) {
    return {
      sellerType:
        "independent_creator",

      sellerTypeLabel:
        "Creator independent la început de drum",
    };
  }

  if (
    sellerType ===
    "verified_business"
  ) {
    return {
      sellerType:
        "verified_business",

      sellerTypeLabel:
        "Business verificat",
    };
  }

  return {
    sellerType:
      null,

    sellerTypeLabel:
      null,
  };
}

function buildCityMetaFromProfile(
  profile,
  dictMap
) {
  const service =
    profile.service;

  const vendor =
    service?.vendor;

  const rawCity =
    String(
      profile.city ||
        service?.city ||
        vendor?.city ||
        ""
    ).trim();

  const slugFromProfile =
    profile.citySlug ||
    service?.citySlug ||
    vendor?.citySlug ||
    (
      rawCity
        ? normalizeCityName(
            rawCity
          )
        : null
    );

  const citySlug =
    slugFromProfile ||
    null;

  let cityLabel =
    null;

  if (citySlug) {
    const fromDict =
      String(
        dictMap.get(
          citySlug
        ) ||
          ""
      ).trim();

    if (fromDict) {
      cityLabel =
        fromDict;
    }
  }

  if (!cityLabel) {
    cityLabel =
      rawCity ||
      null;
  }

  return {
    city:
      cityLabel,

    citySlug,
  };
}

function hasNumericValue(
  value
) {
  return (
    value !== null &&
    value !== undefined &&
    value !== "" &&
    Number.isFinite(
      Number(value)
    )
  );
}

/* =========================================================
   CACHE ORAȘE
========================================================= */

let cityDictionaryCache = {
  at:
    0,

  map:
    new Map(),
};

const DICT_TTL_MS =
  5 * 60 * 1000;

async function getCityDictMapCached() {
  const now =
    Date.now();

  if (
    cityDictionaryCache
      .map.size &&
    now -
      cityDictionaryCache.at <
      DICT_TTL_MS
  ) {
    return cityDictionaryCache
      .map;
  }

  const dictionaryRows =
    await prisma.cityDictionary.findMany({
      select: {
        slug:
          true,

        canonicalLabel:
          true,
      },
    });

  const dictionaryMap =
    new Map(
      dictionaryRows.map(
        (row) => [
          row.slug,
          row.canonicalLabel,
        ]
      )
    );

  cityDictionaryCache = {
    at:
      now,

    map:
      dictionaryMap,
  };

  return dictionaryMap;
}

/* =========================================================
   GET /api/public/stores
========================================================= */

router.get(
  "/stores",
  async (
    req,
    res,
    next
  ) => {
    try {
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
              req.query
                .limit ||
                "24",
              10
            )
          )
        );

      const skip =
        (
          page - 1
        ) * limit;

      const q =
        String(
          req.query.q ||
            ""
        ).trim();

      const citySlugParam =
        String(
          req.query.city ||
            ""
        ).trim();

      const sort =
        String(
          req.query.sort ||
            "new"
        ).trim();

      const baseWhere = {
        service: {
          is: {
            isActive:
              true,

            status:
              "ACTIVE",
            ...marketplaceEligibleClause(),

            vendor: {
              is: {
                isActive:
                  true,
              },
            },

            type: {
              is: {
                code:
                  "products",
              },
            },
          },
        },
      };

      const where = {
        ...baseWhere,

        ...(
          q
            ? {
                OR: [
                  {
                    displayName: {
                      contains:
                        q,

                      mode:
                        "insensitive",
                    },
                  },

                  {
                    about: {
                      contains:
                        q,

                      mode:
                        "insensitive",
                    },
                  },

                  {
                    shortDescription: {
                      contains:
                        q,

                      mode:
                        "insensitive",
                    },
                  },

                  {
                    service: {
                      is: {
                        vendor: {
                          is: {
                            displayName: {
                              contains:
                                q,

                              mode:
                                "insensitive",
                            },
                          },
                        },
                      },
                    },
                  },
                ],
              }
            : {}
        ),

        ...(
          citySlugParam
            ? {
                OR: [
                  {
                    citySlug:
                      citySlugParam,
                  },

                  {
                    service: {
                      is: {
                        citySlug:
                          citySlugParam,

                        vendor: {
                          is: {
                            citySlug:
                              citySlugParam,
                          },
                        },
                      },
                    },
                  },
                ],
              }
            : {}
        ),
      };

      const dictionaryMap =
        await getCityDictMapCached();

      const take =
        limit + 1;

      const [
        totalFirstPage,
        profilesRaw,
      ] =
        await Promise.all([
          page === 1
            ? prisma.serviceProfile.count({
                where,
              })
            : Promise.resolve(
                null
              ),

          prisma.serviceProfile.findMany({
            where,
            skip,
            take,

            orderBy:
              buildStoreOrderBy(
                sort
              ),

            include: {
              service: {
                include: {
                  vendor: {
                    include: {
                      billing: {
                        select: {
                          sellerType:
                            true,

                          legalType:
                            true,

                          companyName:
                            true,

                          cui:
                            true,

                          regCom:
                            true,

                          vatStatus:
                            true,
                        },
                      },
                    },
                  },

                  _count: {
                    select: {
                      products:
                        true,
                    },
                  },
                },
              },
            },
          }),
        ]);

      const hasMore =
        profilesRaw.length >
        limit;

      const profiles =
        hasMore
          ? profilesRaw.slice(
              0,
              limit
            )
          : profilesRaw;

      const items =
        profiles.map(
          (profile) => {
            const service =
              profile.service;

            const vendor =
              service?.vendor;

            const sellerTypeInfo =
              publicSellerTypeFromBilling(
                vendor?.billing
              );

            const storeName =
              profile.displayName ||
              vendor?.displayName ||
              "Magazin";

            const logoUrl =
              profile.logoUrl ||
              vendor?.logoUrl ||
              null;

            const {
              city,
              citySlug,
            } =
              buildCityMetaFromProfile(
                profile,
                dictionaryMap
              );

            const productsCount =
              service?._count
                ?.products ||
              0;

            const aboutRaw =
              profile
                .shortDescription ||
              profile.about ||
              vendor?.about ||
              null;

            const about =
              aboutRaw &&
              String(
                aboutRaw
              ).length >
                180
                ? `${String(
                    aboutRaw
                  )
                    .slice(
                      0,
                      179
                    )
                    .trimEnd()}…`
                : aboutRaw;

            return {
              id:
                service?.id,

              profileSlug:
                profile.slug ||
                null,

              storeName,

              displayName:
                storeName,

              city,
              citySlug,

              category:
                null,

              about,
              logoUrl,
              productsCount,

              sellerType:
                sellerTypeInfo
                  .sellerType,

              sellerTypeLabel:
                sellerTypeInfo
                  .sellerTypeLabel,
            };
          }
        );

      res.set(
        "Cache-Control",
        "public, max-age=5, stale-while-revalidate=30"
      );

      return res.json({
        total:
          page === 1
            ? totalFirstPage ??
              0
            : null,

        items,
        page,
        limit,
        hasMore,
      });
    } catch (error) {
      return next(
        error
      );
    }
  }
);

/* =========================================================
   GET /api/public/stores/suggest
========================================================= */

router.get(
  "/stores/suggest",
  async (
    req,
    res,
    next
  ) => {
    try {
      const q =
        String(
          req.query.q ||
            ""
        ).trim();

      if (
        !q ||
        q.length <
          2
      ) {
        return res.json({
          stores:
            [],
        });
      }

      const dictionaryMap =
        await getCityDictMapCached();

      const profiles =
        await prisma.serviceProfile.findMany({
          where: {
            service: {
              is: {
                isActive:
                  true,

                status:
                  "ACTIVE",
                ...marketplaceEligibleClause(),

                vendor: {
                  is: {
                    isActive:
                      true,
                  },
                },

                type: {
                  is: {
                    code:
                      "products",
                  },
                },
              },
            },

            OR: [
              {
                displayName: {
                  contains:
                    q,

                  mode:
                    "insensitive",
                },
              },

              {
                about: {
                  contains:
                    q,

                  mode:
                    "insensitive",
                },
              },

              {
                shortDescription: {
                  contains:
                    q,

                  mode:
                    "insensitive",
                },
              },

              {
                service: {
                  is: {
                    vendor: {
                      is: {
                        displayName: {
                          contains:
                            q,

                          mode:
                            "insensitive",
                        },
                      },
                    },
                  },
                },
              },
            ],
          },

          take:
            10,

          orderBy: [
            {
              displayName:
                "asc",
            },

            {
              createdAt:
                "desc",
            },

            {
              id:
                "desc",
            },
          ],

          include: {
            service: {
              include: {
                vendor: {
                  include: {
                    billing: {
                      select: {
                        sellerType:
                          true,

                        legalType:
                          true,

                        companyName:
                          true,

                        cui:
                          true,

                        regCom:
                          true,

                        vatStatus:
                          true,
                      },
                    },
                  },
                },
              },
            },
          },
        });

      const stores =
        profiles.map(
          (profile) => {
            const service =
              profile.service;

            const vendor =
              service?.vendor;

            const sellerTypeInfo =
              publicSellerTypeFromBilling(
                vendor?.billing
              );

            const storeName =
              profile.displayName ||
              vendor?.displayName ||
              "Magazin";

            const logoUrl =
              profile.logoUrl ||
              vendor?.logoUrl ||
              null;

            const {
              city,
              citySlug,
            } =
              buildCityMetaFromProfile(
                profile,
                dictionaryMap
              );

            return {
              id:
                service?.id,

              profileSlug:
                profile.slug ||
                null,

              storeName,

              displayName:
                storeName,

              city,
              citySlug,
              logoUrl,

              sellerType:
                sellerTypeInfo
                  .sellerType,

              sellerTypeLabel:
                sellerTypeInfo
                  .sellerTypeLabel,
            };
          }
        );

      res.set(
        "Cache-Control",
        "public, max-age=15, stale-while-revalidate=60"
      );

      return res.json({
        stores,
      });
    } catch (error) {
      return next(
        error
      );
    }
  }
);

/* =========================================================
   /store/:slug, /store/:slug/initial, /store/:slug/products
   Definite DOAR în publicProductRoutes.js (montat înaintea acestui router pe /api/public).
   Copiile de aici erau inaccesibile (umbrite) și au fost eliminate: o singură implementare,
   cu regula de eligibilitate marketplace (lib/marketplaceVisibility.js).
========================================================= */

/* =========================================================
   GET /api/public/stores/cities
========================================================= */

router.get(
  "/stores/cities",
  async (
    _req,
    res,
    next
  ) => {
    try {
      const dictionaryMap =
        await getCityDictMapCached();

      const profileCities =
        await prisma.serviceProfile.findMany({
          where: {
            service: {
              is: {
                isActive:
                  true,

                status:
                  "ACTIVE",
                ...marketplaceEligibleClause(),

                vendor: {
                  is: {
                    isActive:
                      true,
                  },
                },

                type: {
                  is: {
                    code:
                      "products",
                  },
                },
              },
            },

            OR: [
              {
                city: {
                  not:
                    null,
                },
              },

              {
                citySlug: {
                  not:
                    null,
                },
              },
            ],
          },

          select: {
            city:
              true,

            citySlug:
              true,
          },
        });

      const vendorCities =
        await prisma.vendor.findMany({
          where: {
            isActive:
              true,

            // doar furnizori cu un magazin vizibil în marketplace
            ...marketplaceVendorEligibleClause(),

            OR: [
              {
                city: {
                  not:
                    null,
                },
              },

              {
                citySlug: {
                  not:
                    null,
                },
              },
            ],
          },

          select: {
            city:
              true,

            citySlug:
              true,
          },
        });

      const allCities = [
        ...profileCities,
        ...vendorCities,
      ];

      const citiesMap =
        new Map();

      for (
        const row of
        allCities
      ) {
        const rawLabel =
          String(
            row.city ||
              ""
          ).trim();

        if (!rawLabel) {
          continue;
        }

        const citySlug =
          row.citySlug ||
          normalizeCityName(
            rawLabel
          );

        if (!citySlug) {
          continue;
        }

        const fromDictionary =
          String(
            dictionaryMap.get(
              citySlug
            ) ||
              ""
          ).trim();

        if (
          fromDictionary
        ) {
          citiesMap.set(
            citySlug,
            fromDictionary
          );

          continue;
        }

        const existing =
          citiesMap.get(
            citySlug
          ) ||
          null;

        const better =
          pickBetterLabel(
            existing,
            rawLabel
          );

        citiesMap.set(
          citySlug,
          better
        );
      }

      const cities =
        Array.from(
          citiesMap.entries()
        )
          .map(
            ([
              citySlug,
              label,
            ]) => ({
              slug:
                citySlug,

              label,
            })
          )
          .sort(
            (
              first,
              second
            ) =>
              first.label.localeCompare(
                second.label,
                "ro-RO",
                {
                  sensitivity:
                    "base",
                }
              )
          );

      res.set(
        "Cache-Control",
        "public, max-age=3600, stale-while-revalidate=86400"
      );

      return res.json({
        cities,
      });
    } catch (error) {
      return next(
        error
      );
    }
  }
);

/* =========================================================
   CATEGORII PUBLICE
========================================================= */

router.get(
  "/categories",
  (
    _req,
    res
  ) => {
    return res.json(
      CATEGORIES
    );
  }
);

router.get(
  "/categories/detailed",
  (
    _req,
    res
  ) => {
    return res.json(
      CATEGORIES_DETAILED
    );
  }
);

/* =========================================================
   STATISTICI CATEGORII
========================================================= */

router.get(
  "/products/categories/stats",
  async (
    _req,
    res,
    next
  ) => {
    try {
      const groupedProducts =
        await prisma.product.groupBy({
          by: [
            "category",
          ],

          where: {
            isActive:
              true,

            isHidden:
              false,

            moderationStatus:
              "APPROVED",

            category: {
              not:
                null,
            },

            service: {
              is: {
                isActive:
                  true,

                status:
                  "ACTIVE",
                ...marketplaceEligibleClause(),

                vendor: {
                  is: {
                    isActive:
                      true,
                  },
                },

                type: {
                  is: {
                    code:
                      "products",
                  },
                },
              },
            },
          },

          _count: {
            category:
              true,
          },
        });

      const output =
        groupedProducts
          .filter(
            (row) =>
              row.category &&
              CATEGORY_SET.has(
                row.category
              )
          )
          .map(
            (row) => ({
              category:
                row.category,

              count:
                row._count
                  .category,
            })
          )
          .sort(
            (
              first,
              second
            ) =>
              second.count -
              first.count
          );

      return res.json(
        output
      );
    } catch (error) {
      return next(
        error
      );
    }
  }
);

export default router;