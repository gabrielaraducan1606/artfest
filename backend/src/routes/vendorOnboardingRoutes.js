// src/routes/vendorOnboardingRoutes.js  (montat la /api/vendors/me/onboarding-choice)
//
//   GET  /   alegerea salvată (+ savedAt, ultima confirmare) + oferta de lansare disponibilă acestui vânzător
//   PUT  /   { businessDomain, siteType, planCode }   DOAR preferința (și „Mă interesează” din explorare)
//   POST /activate-domain   { businessDomain: "other", confirmed: true }   activarea efectivă, o singură dată,
//        la finalizarea înregistrării, ÎNAINTE de crearea primului magazin online
//
// Planul ales aici e DOAR o preferință: nu creează abonament, nu rezervă oferta, nu ajunge la Stripe.
// Explorarea (PUT) nu schimbă niciodată clasificarea contului sau a magazinelor.
//
// Un cont nou are Vendor.isActive = false până la publicarea magazinului, deci middleware-ul
// vendorAccessRequired (și GET /api/billing/subscription) l-ar refuza; aici se verifică proprietarul.
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db.js";
import { authRequired, enforceTokenVersion } from "../api/auth.js";
import { BUSINESS_DOMAINS, ONBOARDING_PLAN_CODES, SITE_TYPES } from "../config/vendorOnboarding.js";
import { getOfferForVendor } from "../services/launchOffer.js";
import { applyDeclaredActivityDomain } from "../services/marketplace/marketplaceEligibility.js";
import { marketplaceFieldsSupported } from "../lib/marketplaceVisibility.js";

const router = Router();

const ChoiceInput = z
  .object({
    businessDomain: z.enum(Object.keys(BUSINESS_DOMAINS)),
    siteType: z.enum(Object.keys(SITE_TYPES)),
    planCode: z.enum(ONBOARDING_PLAN_CODES),
  })
  .strict();

async function loadVendor(req, res, next) {
  try {
    const vendor = await prisma.vendor.findUnique({
      where: { userId: req.user.sub },
      select: { id: true, user: { select: { locked: true, status: true } } },
    });
    if (!vendor || vendor.user?.locked || vendor.user?.status === "DELETED") {
      return res.status(403).json({ error: "forbidden" });
    }
    req.vendorId = vendor.id;
    return next();
  } catch (e) {
    return next(e);
  }
}

// Înainte de migrația 20261209120000 tabelul (sau modelul din client) lipsește: alegerea nu se
// salvează, dar înregistrarea merge mai departe.
async function ifTableExists(run) {
  if (!prisma.vendorOnboardingChoice) return null;
  try {
    return await run(prisma.vendorOnboardingChoice);
  } catch (e) {
    if (e?.code === "P2021") return null;
    throw e;
  }
}

const toChoice = (row) =>
  row && { businessDomain: row.businessDomain, siteType: row.siteType, planCode: row.planCode };

router.use(authRequired, enforceTokenVersion, loadVendor);

router.get("/", async (req, res, next) => {
  try {
    const { vendorId } = req;
    const [row, offer] = await Promise.all([
      ifTableExists((table) => table.findUnique({ where: { vendorId } })),
      getOfferForVendor({ vendorId }).catch((e) => {
        console.error("onboarding offer error:", e?.message || e);
        return null; // fără ofertă confirmată se afișează prețul întreg
      }),
    ]);
    return res.json({ choice: toChoice(row), savedAt: row?.updatedAt ?? null, availableOffer: offer });
  } catch (e) {
    return next(e);
  }
});

router.put("/", async (req, res, next) => {
  const parsed = ChoiceInput.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "invalid_choice", message: "Alegerea nu este validă." });

  const choice = parsed.data;
  if (!BUSINESS_DOMAINS[choice.businessDomain].available || !SITE_TYPES[choice.siteType].available) {
    return res.status(409).json({ error: "option_unavailable", message: "Această opțiune nu este disponibilă încă." });
  }

  try {
    const { vendorId } = req;
    const row = await ifTableExists((table) =>
      table.upsert({ where: { vendorId }, create: { vendorId, ...choice }, update: choice })
    );
    return res.json({ ok: true, saved: Boolean(row) });
  } catch (e) {
    return next(e);
  }
});

const ActivateInput = z.object({ businessDomain: z.literal("other"), confirmed: z.literal(true) }).strict();

/*
 * Activarea efectivă a „Alt domeniu de activitate” (separată de explorare): DOAR restrânge - magazinele
 * noi pornesc exclusiv independente. Doar înainte de primul magazin online: un furnizor cu magazin nu își
 * poate reclasifica singur contul (magazinele existente rămân cum sunt; schimbările le face Admin, cu motiv).
 */
router.post("/activate-domain", async (req, res, next) => {
  const parsed = ActivateInput.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "confirmation_required", message: "Confirmă alegerea domeniului de activitate." });
  }
  if (!BUSINESS_DOMAINS.other.available) {
    return res.status(409).json({ error: "option_unavailable", message: "Această opțiune nu este disponibilă încă." });
  }
  try {
    const { vendorId } = req;
    const stores = await prisma.vendorService.count({ where: { vendorId, type: { is: { code: "products" } } } });
    if (stores > 0) {
      return res.status(409).json({
        error: "store_exists",
        message: "Ai deja un magazin online. Pentru un magazin dintr-un alt domeniu de activitate, contactează echipa Artfest.",
      });
    }
    // fără coloanele de eligibilitate (migrația neaplicată), magazinul ar porni în marketplace: refuz
    if (!marketplaceFieldsSupported()) {
      return res.status(503).json({ error: "marketplace_migration_pending", message: "Opțiunea nu este disponibilă momentan." });
    }
    const result = await applyDeclaredActivityDomain(prisma, vendorId, "other");
    // verificare după scriere: magazinul se creează doar dacă domeniul e într-adevăr aplicat
    const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { activityDomain: true } });
    if (vendor?.activityDomain !== "OTHER") {
      return res.status(500).json({ error: "domain_not_applied", message: "Nu am putut salva domeniul de activitate. Încearcă din nou." });
    }
    return res.json({ ok: true, changed: result.changed === true });
  } catch (e) {
    return next(e);
  }
});

export default router;
