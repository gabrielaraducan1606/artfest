// backend/src/routes/adminSubscriptionBillingRoutes.js
//
// Admin > Abonamente: oferta de lansare și cererile de factură fiscală.

import { Router } from "express";
import { z } from "zod";
import { authRequired, enforceTokenVersion, requireRole } from "../api/auth.js";
import { LAUNCH_OFFER } from "../config/subscriptionPlans.js";
import { getOfferAdmin, saveOfferSettings } from "../services/launchOffer.js";
import { InvoiceRequestError, linkInvoiceRequest, listInvoiceRequests, retryInvoiceRequest } from "../services/subscriptionInvoices.js";

const router = Router();

const adminAction = (fn) => [
  authRequired,
  enforceTokenVersion,
  requireRole("ADMIN"),
  async (req, res) => {
    try {
      return res.json({ ok: true, ...(await fn(req)) });
    } catch (error) {
      if (error instanceof InvoiceRequestError) return res.status(error.status).json({ ok: false, error: error.code, message: error.message });
      if (error instanceof z.ZodError) return res.status(400).json({ ok: false, error: "invalid_input", message: error.issues[0].message });
      console.error("[admin subscription billing]", { path: req.path, code: error?.code, message: error?.message });
      const notMigrated = error?.code === "P2021";
      return res.status(notMigrated ? 503 : 500).json({
        ok: false,
        error: notMigrated ? "migration_required" : "internal_error",
        message: notMigrated ? "Migrația pentru ofertă și facturare nu este aplicată." : "Operațiunea nu a reușit.",
      });
    }
  },
];

const OfferInput = z.object({
  enabled: z.boolean(),
  maxClaims: z.number().int().min(0).max(LAUNCH_OFFER.maxVendors, `Oferta are cel mult ${LAUNCH_OFFER.maxVendors} locuri.`),
});

router.get("/subscription-offer", ...adminAction(() => getOfferAdmin()));

router.put(
  "/subscription-offer",
  ...adminAction(async (req) => {
    const input = OfferInput.parse(req.body);
    // z.coerce.date() ar transforma null în 1970
    const endsAt = req.body.endsAt ? z.coerce.date({ message: "Data de final nu este validă." }).parse(req.body.endsAt) : null;
    await saveOfferSettings({ ...input, endsAt, adminId: req.user.sub });
    return getOfferAdmin();
  })
);

const ListQuery = z.object({
  status: z.string().optional(),
  take: z.coerce.number().int().min(1).max(100).default(50),
  skip: z.coerce.number().int().min(0).default(0),
});

router.get("/subscription-invoices", ...adminAction((req) => listInvoiceRequests(ListQuery.parse(req.query))));

router.post(
  "/subscription-invoices/:id/retry",
  ...adminAction(async (req) => {
    await retryInvoiceRequest({ id: req.params.id, confirmedNotIssued: req.body?.confirmedNotIssued === true, adminId: req.user.sub });
    return {};
  })
);

const LinkInput = z.object({
  series: z.string().trim().min(1, "Completează seria.").max(16),
  number: z.string().trim().min(1, "Completează numărul.").max(64),
  issueDate: z.coerce.date({ message: "Completează data facturii." }),
});

router.post(
  "/subscription-invoices/:id/link",
  ...adminAction(async (req) => {
    await linkInvoiceRequest({ id: req.params.id, ...LinkInput.parse(req.body), adminId: req.user.sub });
    return {};
  })
);

export default router;
