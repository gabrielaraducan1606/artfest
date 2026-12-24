// src/routes/subscriptionRoutes.js

import { Router } from "express";
import { prisma } from "../db.js";
import { authRequired, enforceTokenVersion } from "../api/auth.js";
import { z } from "zod";
import { vendorAccessRequired } from "../middleware/vendorAccessRequired.js";
import { currentSubscriptionWhere } from "../services/effectivePlan.js";
import { publicCommissionPolicy, resolveCommissionPolicy } from "../services/commissionPolicy.js";
import { getBillingDetails } from "../services/subscriptionBillingDetails.js";
import { getPublicOfferState } from "../services/launchOffer.js";
import {
  SubscriptionError,
  canPurchase,
  cancelScheduledChange,
  cancelSubscription,
  changeSubscription,
  createPaymentMethodSession,
  createSubscriptionCheckoutSession,
  getSubscriptionOverview,
  listSubscriptionPayments,
  previewSubscriptionChange,
  reactivateSubscription,
  refreshVendorSubscription,
} from "../payments/stripe.subscriptions.js";

const router = Router();

const BILLING_ACTIVATION_AT = new Date(
  process.env.BILLING_ACTIVATION_AT ||
    "2026-05-17T00:00:00.000Z"
);

const PLAN_SELECT = {
  id: true,
  code: true,
  name: true,
  priceCents: true,
  currency: true,
  interval: true,
  features: true,
  entitlements: true,
  popular: true,
  trialDays: true,
  maxProducts: true,
  commissionBps: true,
  isActive: true,
  meta: true,
};

const PLAN_SELECT_INTERNAL = {
  ...PLAN_SELECT,
  stripePriceMonthId: true,
  stripePriceYearId: true,
};

const sendError = (
  res,
  code,
  status = 400,
  extra = {}
) =>
  res.status(status).json({
    ok: false,
    error: code,
    message: code,
    ...extra,
  });

const asyncHandler =
  (fn) =>
  (req, res, next) =>
    Promise.resolve(fn(req, res, next)).catch(next);

function isBillingLocked(now = new Date()) {
  return now < BILLING_ACTIVATION_AT;
}

async function getVendorByUserSub(userSub) {
  return prisma.vendor.findUnique({
    where: {
      userId: userSub,
    },
  });
}

/*
 * =========================================================
 * Abonamentul activ curent
 * =========================================================
 */

async function getCurrentVendorSubscription(
  vendorId,
  { includePlan = true } = {}
) {
  return prisma.vendorSubscription.findFirst({
    where: currentSubscriptionWhere(vendorId),

    include: includePlan
      ? {
          plan: true,
        }
      : undefined,

    orderBy: [
      {
        startAt: "desc",
      },
      {
        createdAt: "desc",
      },
    ],
  });
}

/*
 * =========================================================
 * Ultimul abonament
 * =========================================================
 */

async function getLatestVendorSubscription(
  vendorId,
  { includePlan = true } = {}
) {
  return prisma.vendorSubscription.findFirst({
    where: {
      vendorId,
    },

    include: includePlan
      ? {
          plan: true,
        }
      : undefined,

    orderBy: [
      {
        createdAt: "desc",
      },
    ],
  });
}

/*
 * =========================================================
 * Creează automat Basic pentru vendor
 * =========================================================
 */

export async function ensureBasicSubscriptionForVendor(
  vendorId
) {
  if (!vendorId) {
    return null;
  }

  /*
   * Dacă există deja un abonament activ,
   * nu mai creăm altul.
   */
  const existing =
    await getCurrentVendorSubscription(
      vendorId,
      {
        includePlan: true,
      }
    );

  if (existing) {
    return existing;
  }

  /*
   * Luăm Basic.
   */
  const basicPlan =
    await prisma.subscriptionPlan.findUnique({
      where: {
        code: "basic",
      },
    });

  if (
    !basicPlan ||
    basicPlan.isActive === false
  ) {
    return null;
  }

  const now = new Date();

  const endAt = new Date(now);

  /*
   * Basic gratuit valabil pe termen lung.
   */
  endAt.setFullYear(
    endAt.getFullYear() + 10
  );

  /*
   * Abonamentele Stripe NU se închid de aici: ar rămâne încasate în Stripe. Le închide doar
   * sincronizarea (payments/stripeSubscriptionSync.js).
   */
  return prisma.vendorSubscription.create({
    data: {
      vendorId,

      planId:
        basicPlan.id,

      status:
        "active",

      startAt:
        now,

      endAt,

      trialDays:
        null,

      trialEndsAt:
        null,

      meta: {
        activatedBy:
          "auto_basic",
      },
    },

    include: {
      plan: {
        select:
          PLAN_SELECT_INTERNAL,
      },
    },
  });
}

/*
 * =========================================================
 * Middleware — abonament activ
 * =========================================================
 */

export const requireActiveSubscription =
  asyncHandler(
    async (req, res, next) => {
      /*
       * Adminul trece direct.
       */
      if (
        req.user?.roles?.includes?.(
          "ADMIN"
        ) ||
        req.user?.role === "ADMIN"
      ) {
        return next();
      }

      const vendor =
        await getVendorByUserSub(
          req.user.sub
        );

      if (!vendor) {
        return sendError(
          res,
          "vendor_profile_missing",
          404
        );
      }

      const sub =
        await prisma.vendorSubscription.findFirst(
          {
            where: currentSubscriptionWhere(vendor.id),

            include: {
              plan: {
                select:
                  PLAN_SELECT_INTERNAL,
              },
            },

            orderBy: [
              {
                startAt:
                  "desc",
              },
              {
                createdAt:
                  "desc",
              },
            ],
          }
        );

      /*
       * IMPORTANT:
       *
       * Dacă vendorul nu are un abonament activ,
       * îi dăm automat Basic.
       *
       * Astfel nu rămâne fără acces și magazinele
       * nu sunt dezactivate din cauza abonamentului.
       */
      if (!sub) {
        const autoSub =
          await ensureBasicSubscriptionForVendor(
            vendor.id
          );

        if (!autoSub) {
          return sendError(
            res,
            "subscription_required",
            402,
            {
              hint:
                "Planul Basic gratuit nu a putut fi activat automat.",
            }
          );
        }

        req.meVendor =
          vendor;

        req.subscription =
          autoSub;

        return next();
      }

      req.meVendor =
        vendor;

      req.subscription =
        sub;

      return next();
    }
  );

const PURCHASABLE_CODES = ["basic", "pro", "business"];

// planurile istorice (premium, *_legacy_*) rămân în DB și se văd la vânzătorii care le-au avut
router.get(
  "/billing/plans",
  asyncHandler(async (_req, res) => {
    const plans = await prisma.subscriptionPlan.findMany({
      where: { code: { in: PURCHASABLE_CODES } },
      select: PLAN_SELECT,
    });
    plans.sort((a, b) => PURCHASABLE_CODES.indexOf(a.code) - PURCHASABLE_CODES.indexOf(b.code));

    return res.json({
      items: plans.map((plan) => ({ ...plan, purchasable: canPurchase(plan) })),
      billing: {
        locked: isBillingLocked(),
        activationAt: BILLING_ACTIVATION_AT.toISOString(),
      },
      // politica de comision în vigoare acum (+ cea programată), pentru planurile tarifare
      commissionPolicy: publicCommissionPolicy(resolveCommissionPolicy(plans.find((p) => p.code === "basic"))),
      // oferta de lansare: doar dacă e pornită și mai are locuri (eligibilitatea vânzătorului: /billing/subscription)
      launchOffer: plans.some((p) => p.code === "pro" && canPurchase(p)) ? await getPublicOfferState() : null,
    });
  })
);

/*
 * =========================================================
 * Abonamentul vendorului
 * =========================================================
 */

router.get(
  "/vendors/me/subscription",

  authRequired,
  enforceTokenVersion,
  vendorAccessRequired,

  asyncHandler(
    async (req, res) => {
      const meVendor =
        req.meVendor ??
        (await getVendorByUserSub(
          req.user.sub
        ));

      if (!meVendor) {
        return sendError(
          res,
          "vendor_profile_missing",
          404
        );
      }

      /*
       * Încercăm mai întâi abonamentul activ.
       */
      let current =
        await getCurrentVendorSubscription(
          meVendor.id,
          {
            includePlan: true,
          }
        );

      /*
       * Dacă nu există, activăm automat Basic.
       */
      if (!current) {
        current =
          await ensureBasicSubscriptionForVendor(
            meVendor.id
          );
      }

      /*
       * Fallback doar dacă Basic nu s-a putut crea.
       */
      const latest =
        current ??
        (await getLatestVendorSubscription(
          meVendor.id,
          {
            includePlan: true,
          }
        ));

      return res.json({
        subscription:
          latest || null,

        billing: {
          locked:
            isBillingLocked(),

          activationAt:
            BILLING_ACTIVATION_AT.toISOString(),
        },
      });
    }
  )
);

/*
 * =========================================================
 * Status abonament vendor
 * =========================================================
 */

router.get(
  "/vendors/me/subscription/status",

  authRequired,
  enforceTokenVersion,
  vendorAccessRequired,

  asyncHandler(
    async (req, res) => {
      const meVendor =
        req.meVendor ??
        (await getVendorByUserSub(
          req.user.sub
        ));

      if (!meVendor) {
        return sendError(
          res,
          "vendor_profile_missing",
          404
        );
      }

      let current =
        await prisma.vendorSubscription.findFirst(
          {
            where: currentSubscriptionWhere(meVendor.id),

            include: {
              plan: {
                select: {
                  code:
                    true,

                  name:
                    true,

                  priceCents:
                    true,

                  entitlements:
                    true,

                  meta:
                    true,

                  maxProducts:
                    true,

                  commissionBps:
                    true,

                  trialDays:
                    true,

                  isActive:
                    true,
                },
              },
            },

            orderBy: [
              {
                startAt:
                  "desc",
              },

              {
                createdAt:
                  "desc",
              },
            ],
          }
        );

      /*
       * Dacă nu există niciun abonament activ,
       * activăm automat Basic.
       */
      if (!current) {
        current =
          await ensureBasicSubscriptionForVendor(
            meVendor.id
          );
      }

      if (!current) {
        return res.json({
          ok:
            false,

          code:
            "subscription_required",

          upgradeUrl:
            "/setari?tab=subscription",

          billingLocked:
            isBillingLocked(),

          billingActivationAt:
            BILLING_ACTIVATION_AT.toISOString(),
        });
      }

      const isFreeBasic =
        current.plan?.code ===
        "basic";

      return res.json({
        ok:
          true,

        kind:
          isFreeBasic
            ? "free_basic"
            : "paid",

        plan:
          current.plan,

        endAt:
          current.endAt ??
          null,

        trialEndsAt:
          null,

        status:
          current.status,

        billingLocked:
          isBillingLocked(),

        billingActivationAt:
          BILLING_ACTIVATION_AT.toISOString(),
      });
    }
  )
);

/*
 * =========================================================
 * Trial
 * =========================================================
 *
 * Dezactivat momentan deoarece Basic este gratuit
 * și oferă toate funcționalitățile.
 */

router.post(
  "/vendors/me/subscription/trial-select",

  authRequired,
  enforceTokenVersion,
  vendorAccessRequired,

  asyncHandler(
    async (_req, res) => {
      return sendError(
        res,
        "trial_temporarily_unavailable",
        409,
        {
          message:
            "Trial-ul nu este disponibil momentan. Planul Basic este gratuit și include toate funcționalitățile.",
        }
      );
    }
  )
);

/*
 * =========================================================
 * Abonament și plăți
 * =========================================================
 *
 * Vânzătorul vine din sesiune, iar prețul din DB + Stripe: browserul trimite doar codul
 * planului și perioada. Vezi payments/stripe.subscriptions.js.
 */

const PlanChoice = z.object({
  plan: z.enum(["pro", "business"]),
  period: z.enum(["month", "year"]).default("month"),
});

// prețul văzut de vânzător: serverul refuză plata dacă prețul real e mai mare
const CheckoutInput = PlanChoice.extend({
  expectedPriceCents: z.coerce.number().int().positive().optional(),
});

const ChangeInput = PlanChoice.extend({
  prorationDate: z.number().int().positive().optional(),
});

const vendorAction = (fn) => [
  authRequired,
  enforceTokenVersion,
  vendorAccessRequired,
  asyncHandler(async (req, res) => {
    const vendor = req.meVendor ?? (await getVendorByUserSub(req.user.sub));
    if (!vendor) return sendError(res, "vendor_profile_missing", 404);

    try {
      return res.json({ ok: true, ...(await fn({ vendorId: vendor.id, userId: req.user.sub, req })) });
    } catch (error) {
      if (error instanceof SubscriptionError) {
        return sendError(res, error.code, error.status, { message: error.message, ...error.extra });
      }
      if (error instanceof z.ZodError) {
        return sendError(res, "invalid_input", 400, { message: "Planul sau perioada nu sunt valide." });
      }
      console.error("[subscriptions]", { path: req.path, type: error?.type, code: error?.code, message: error?.message });
      return sendError(res, "subscription_action_failed", error?.type?.startsWith?.("Stripe") ? 502 : 500, {
        message: "Operațiunea nu a putut fi finalizată. Încearcă din nou în câteva minute.",
      });
    }
  }),
];

const withOverview = async (vendorId, extra = {}) => ({
  ...extra,
  subscription: await getSubscriptionOverview({ vendorId }),
});

router.get("/billing/subscription", ...vendorAction(({ vendorId }) => withOverview(vendorId)));

router.get("/billing/subscription/payments", ...vendorAction(({ vendorId }) => listSubscriptionPayments({ vendorId })));

// doar citire: datele se completează exclusiv în Setări -> Date facturare (PUT /api/vendors/me/billing)
router.get("/billing/subscription/billing-details", ...vendorAction(({ vendorId }) => getBillingDetails({ vendorId })));

// ?plan=basic activează planul gratuit; pro / business întorc adresa de plată Stripe
router.post(
  "/billing/checkout",
  ...vendorAction(async ({ vendorId, userId, req }) => {
    const input = { ...req.query, ...req.body };

    if (input.plan === "basic") {
      const sub = await ensureBasicSubscriptionForVendor(vendorId);
      if (!sub) throw new SubscriptionError("basic_activation_failed", 500);
      if (sub.plan?.code !== "basic") throw new SubscriptionError("already_subscribed");
      return { kind: "free_activated", subscription: sub, url: "/setari?tab=subscription&subscription=success" };
    }

    const { plan, period, expectedPriceCents } = CheckoutInput.parse(input);
    return createSubscriptionCheckoutSession({ vendorId, userId, planCode: plan, period, expectedPriceCents });
  })
);

router.post(
  "/billing/subscription/refresh",
  ...vendorAction(async ({ vendorId }) => {
    await refreshVendorSubscription({ vendorId });
    return withOverview(vendorId);
  })
);

router.post(
  "/billing/subscription/preview",
  ...vendorAction(async ({ vendorId, req }) => {
    const { plan, period } = PlanChoice.parse(req.body);
    return { preview: await previewSubscriptionChange({ vendorId, planCode: plan, period }) };
  })
);

router.post(
  "/billing/subscription/change",
  ...vendorAction(async ({ vendorId, req }) => {
    const { plan, period, prorationDate } = ChangeInput.parse(req.body);
    return withOverview(vendorId, await changeSubscription({ vendorId, planCode: plan, period, prorationDate }));
  })
);

router.post(
  "/billing/subscription/change/cancel",
  ...vendorAction(async ({ vendorId }) => {
    await cancelScheduledChange({ vendorId });
    return withOverview(vendorId);
  })
);

// adresa veche rămâne valabilă și oprește acum reînnoirea în Stripe
router.post(
  ["/billing/subscription/cancel", "/vendors/me/subscription/cancel"],
  ...vendorAction(async ({ vendorId }) => {
    await cancelSubscription({ vendorId });
    return withOverview(vendorId);
  })
);

router.post(
  "/billing/subscription/reactivate",
  ...vendorAction(async ({ vendorId }) => {
    await reactivateSubscription({ vendorId });
    return withOverview(vendorId);
  })
);

router.post("/billing/subscription/payment-method", ...vendorAction(({ vendorId }) => createPaymentMethodSession({ vendorId })));

export default router;
