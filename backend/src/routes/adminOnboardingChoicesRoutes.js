// src/routes/adminOnboardingChoicesRoutes.js
//
// Admin > Abonamente: ce au ales furnizorii la înregistrare (doar citire).
//   GET /api/admin/onboarding-choices?plan=basic|pro|business&skip=&take=
//
// Apar DOAR furnizorii care au finalizat formularul (au rând în VendorOnboardingChoice); pentru ceilalți
// nu se deduce niciun interes din abonament. Planul efectiv vine separat, din services/effectivePlan.js.
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db.js";
import { authRequired, enforceTokenVersion, requireRole } from "../api/auth.js";
import { ONBOARDING_PLAN_CODES } from "../config/vendorOnboarding.js";
import { loadEffectivePlanResolver, planRights } from "../services/effectivePlan.js";

const router = Router();

const ListQuery = z.object({
  plan: z.enum(ONBOARDING_PLAN_CODES).optional(),
  take: z.coerce.number().int().min(1).max(100).default(50),
  skip: z.coerce.number().int().min(0).default(0),
});

/**
 * free = Basic; paid = abonament Stripe în perioadă plătită; grace = reînnoire neîncasată, beneficii încă păstrate;
 * granted = plan plătit fără plată Stripe (ex. perioadă de probă acordată din Admin).
 */
function billingState(effective, now) {
  if (!planRights(effective).isPaidPlan) return "free";
  if (effective.inGrace) return "grace";
  const { stripeSubscriptionId, trialEndsAt } = effective.subscription;
  const inTrial = Boolean(trialEndsAt) && new Date(trialEndsAt) > now;
  return stripeSubscriptionId && !inTrial ? "paid" : "granted";
}

const VENDOR_SELECT = {
  id: true,
  displayName: true,
  user: { select: { email: true, name: true, firstName: true, lastName: true } },
};

async function list({ plan, take, skip }) {
  const table = prisma.vendorOnboardingChoice;
  const visible = { vendor: { is: { anonymizedAt: null } } }; // fără conturile șterse
  const now = new Date();

  const [rows, groups] = await Promise.all([
    table.findMany({
      where: { ...visible, ...(plan ? { planCode: plan } : {}) },
      orderBy: [{ updatedAt: "desc" }, { vendorId: "asc" }],
      include: { vendor: { select: VENDOR_SELECT } },
      take,
      skip,
    }),
    table.groupBy({ by: ["planCode"], where: visible, _count: { _all: true } }),
  ]);
  const planOf = await loadEffectivePlanResolver(rows.map((r) => r.vendorId), { now });

  return {
    ready: true,
    counts: Object.fromEntries(ONBOARDING_PLAN_CODES.map((code) => [code, groups.find((g) => g.planCode === code)?._count._all || 0])),
    items: rows.map(({ vendor, ...choice }) => {
      const effective = planOf(choice.vendorId);
      const { user } = vendor;
      return {
        vendorId: choice.vendorId,
        name: vendor.displayName || user?.name || [user?.firstName, user?.lastName].filter(Boolean).join(" ") || "Fără nume",
        email: user?.email || null,
        businessDomain: choice.businessDomain,
        siteType: choice.siteType,
        interestPlanCode: choice.planCode,
        expressedAt: choice.updatedAt, // ultima confirmare a formularului
        activePlan: { name: effective.planName, billing: billingState(effective, now) },
      };
    }),
  };
}

const NOT_READY = { ready: false, counts: {}, items: [] };

router.get("/onboarding-choices", authRequired, enforceTokenVersion, requireRole("ADMIN"), async (req, res, next) => {
  const query = ListQuery.safeParse(req.query);
  if (!query.success) return res.status(400).json({ error: "invalid_input", message: "Filtrul nu este valid." });
  if (!prisma.vendorOnboardingChoice) return res.json(NOT_READY); // client Prisma negenerat
  try {
    return res.json(await list(query.data));
  } catch (e) {
    if (e?.code === "P2021") return res.json(NOT_READY); // migrația 20261209120000 neaplicată
    return next(e);
  }
});

export default router;
