// backend/src/routes/adminMarketplaceRoutes.js
//
// Admin „Marketplace și magazine” - DOAR rolul ADMIN (/api/admin/marketplace). Eligibilitatea marketplace
// per magazin și domeniul de activitate confirmat al furnizorului se schimbă NUMAI de aici, cu motiv
// obligatoriu și istoric (services/marketplace/marketplaceEligibility.js). Vânzătorii nu au nicio rută
// care schimbă statusul.

import { Router } from "express";
import { z } from "zod";
import { authRequired, enforceTokenVersion, requireRole } from "../api/auth.js";
import {
  ACTIVITY_DOMAINS,
  ACTIVITY_DOMAIN_LABELS,
  MARKETPLACE_STATUSES,
  MARKETPLACE_STATUS_LABELS,
  marketplaceFieldsSupported,
} from "../lib/marketplaceVisibility.js";
import {
  MarketplaceEligibilityError,
  REASON_MAX,
  REASON_MIN,
  changeStoreMarketplaceStatus,
  changeStoreActivityDomain,
  changeVendorActivityDomain,
  listEligibilityEvents,
  listMarketplaceStores,
} from "../services/marketplace/marketplaceEligibility.js";

const router = Router();
const guard = [authRequired, enforceTokenVersion, requireRole("ADMIN")];

function sendError(res, req, error) {
  if (error instanceof MarketplaceEligibilityError) {
    return res.status(error.status).json({ ok: false, error: error.code, message: error.message, ...(error.details || {}) });
  }
  if (error instanceof z.ZodError) {
    return res.status(400).json({ ok: false, error: "invalid_input", message: error.issues[0]?.message || "Date invalide." });
  }
  const notMigrated = error?.code === "P2021" || error?.code === "P2022";
  console.error("[admin marketplace]", { path: req.path, code: error?.code, message: error?.message });
  return res.status(notMigrated ? 503 : 500).json({
    ok: false,
    error: notMigrated ? "marketplace_migration_pending" : "internal_error",
    message: notMigrated ? "Migrația bazei de date nu este aplicată." : "Operațiunea nu a reușit.",
  });
}

const action = (fn) => [
  ...guard,
  async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    try {
      return res.json({ ok: true, ...(await fn(req)) });
    } catch (error) {
      return sendError(res, req, error);
    }
  },
];

const id = z.string().min(1).max(64);
const reason = z.string().max(REASON_MAX + 200);

const ListQuery = z.object({
  q: z.string().max(120).optional(),
  status: z.enum(MARKETPLACE_STATUSES).optional(),
  domain: z.enum(ACTIVITY_DOMAINS).optional(),
  confirmed: z.enum(["yes", "no"]).optional(),
  mixed: z.enum(["yes"]).optional(),
  published: z.enum(["yes", "no"]).optional(),
  serviceStatus: z.enum(["DRAFT", "ACTIVE", "INACTIVE"]).optional(),
  page: z.coerce.number().int().min(1).max(10000).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const actor = (req) => ({ userId: req.user.sub, role: req.user.role });

router.get(
  "/marketplace/meta",
  ...action(async () => ({
    available: marketplaceFieldsSupported(),
    statuses: MARKETPLACE_STATUSES.map((key) => ({ key, label: MARKETPLACE_STATUS_LABELS[key] })),
    domains: ACTIVITY_DOMAINS.map((key) => ({ key, label: ACTIVITY_DOMAIN_LABELS[key] })),
    reasonMin: REASON_MIN,
    reasonMax: REASON_MAX,
  }))
);

router.get("/marketplace/stores", ...action((req) => listMarketplaceStores({ query: ListQuery.parse(req.query || {}) })));

router.get(
  "/marketplace/stores/:serviceId/events",
  ...action(async (req) => ({ items: await listEligibilityEvents({ serviceId: id.parse(req.params.serviceId) }) }))
);

router.get(
  "/marketplace/vendors/:vendorId/events",
  ...action(async (req) => ({ items: await listEligibilityEvents({ vendorId: id.parse(req.params.vendorId) }) }))
);

router.post(
  "/marketplace/stores/:serviceId/status",
  ...action(async (req) => {
    const body = z.object({ status: z.enum(MARKETPLACE_STATUSES), reason }).strict().parse(req.body || {});
    return { result: await changeStoreMarketplaceStatus({ serviceId: id.parse(req.params.serviceId), toStatus: body.status, reason: body.reason, actor: actor(req) }) };
  })
);

router.post(
  "/marketplace/stores/:serviceId/activity-domain",
  ...action(async (req) => {
    const body = z.object({ domain: z.enum([...ACTIVITY_DOMAINS, "INHERIT"]), reason }).strict().parse(req.body || {});
    return { result: await changeStoreActivityDomain({ serviceId: id.parse(req.params.serviceId), toDomain: body.domain, reason: body.reason, actor: actor(req) }) };
  })
);

router.post(
  "/marketplace/vendors/:vendorId/activity-domain",
  ...action(async (req) => {
    const body = z.object({ domain: z.enum(ACTIVITY_DOMAINS), reason }).strict().parse(req.body || {});
    return { result: await changeVendorActivityDomain({ vendorId: id.parse(req.params.vendorId), toDomain: body.domain, reason: body.reason, actor: actor(req) }) };
  })
);

export default router;
