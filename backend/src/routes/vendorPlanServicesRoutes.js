// backend/src/routes/vendorPlanServicesRoutes.js
//
// Furnizorul: /api/vendors/me/plan-services
// Secțiunea „Magazin independent și domeniu” + discuția telefonică opțională.
// Doar vânzătorul proprietar (ownVendorChain): vendorId vine din sesiune, nu din browser, deci
// fiecare furnizor vede și modifică exclusiv propriile programări.

import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db.js";
import { ownVendorChain } from "../middleware/requireOwnVendor.js";
import { getEffectivePlan, planRights } from "../services/effectivePlan.js";
import { PlanServiceError } from "../services/planServices/common.js";
import { getVendorPlanServices } from "../services/planServices/vendorPlanServices.js";
import { submitExistingDomain } from "../services/planServices/domainRequests.js";
import { chooseKeptStore, DomainError } from "../services/domains/domainService.js";
import { bookByVendor, cancelByVendor, listAvailableSlots, rescheduleByVendor, vendorMeetingView } from "../services/planServices/vendorMeetings.js";

const router = Router();

router.use((_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});
router.use(...ownVendorChain);

const handle = (run) => async (req, res) => {
  try {
    res.json({ ok: true, ...(await run(req)) });
  } catch (error) {
    if (error instanceof PlanServiceError || error instanceof DomainError) {
      return res.status(error.status).json({ ok: false, error: error.code, message: error.message, ...error.extra });
    }
    if (error instanceof z.ZodError) {
      return res.status(400).json({ ok: false, error: "invalid_input", message: error.issues[0]?.message || "Date invalide." });
    }
    console.error("[plan services]", { path: req.path, vendorId: req.vendor?.id, code: error?.code, message: error?.message });
    return res.status(500).json({ ok: false, error: "plan_services_failed", message: "A apărut o eroare. Încearcă din nou." });
  }
};

const BookInput = z
  .object({
    startsAt: z.string().min(1, "Alege ziua și ora."),
    phone: z.string().max(40),
    preferredDomain: z.string().max(260).optional().nullable(),
    domainRequestId: z.string().max(64).optional(),
  })
  .strict();

const RescheduleInput = z
  .object({
    startsAt: z.string().min(1, "Alege ziua și ora."),
    phone: z.string().max(40).optional(),
    preferredDomain: z.string().max(260).optional().nullable(),
  })
  .strict();

const SlotsQuery = z.object({
  excludeMeetingId: z.string().max(64).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

router.get(
  "/",
  handle((req) => getVendorPlanServices({ vendorId: req.vendor.id }))
);

// doar orele libere: nimic despre alte programări
router.get(
  "/slots",
  handle(async (req) => {
    if (!planRights(await getEffectivePlan(req.vendor.id)).isPaidPlan) throw new PlanServiceError(403, "plan_required", "Programarea este disponibilă pentru abonamentele Pro și Business.");
    const query = SlotsQuery.parse(req.query);
    let excludeMeetingId;
    if (query.excludeMeetingId) {
      // la reprogramare, intervalul propriu se eliberează doar pentru propria programare
      const own = await prisma.vendorMeeting.findFirst({ where: { id: query.excludeMeetingId, vendorId: req.vendor.id, status: "SCHEDULED" }, select: { id: true } });
      excludeMeetingId = own?.id;
    }
    return listAvailableSlots({ excludeMeetingId, fromYmd: query.from, toYmd: query.to });
  })
);

router.post(
  "/meetings",
  handle(async (req) => ({
    meeting: vendorMeetingView(await bookByVendor({ vendorId: req.vendor.id, userId: req.authUser.id, input: BookInput.parse(req.body || {}) })),
  }))
);

router.post(
  "/meetings/:id/reschedule",
  handle(async (req) => ({
    meeting: vendorMeetingView(
      await rescheduleByVendor({ vendorId: req.vendor.id, userId: req.authUser.id, meetingId: req.params.id, input: RescheduleInput.parse(req.body || {}) })
    ),
  }))
);

router.post(
  "/meetings/:id/cancel",
  handle(async (req) => ({ meeting: vendorMeetingView(await cancelByVendor({ vendorId: req.vendor.id, meetingId: req.params.id })) }))
);

// „Am deja un domeniu”: doar solicitarea (verificată și conectată de Admin); nimic în DNS, nicio achiziție
const ExistingDomainInput = z.object({ hostname: z.string().min(3).max(260), serviceId: z.string().min(1).max(64) }).strict();
router.post(
  "/existing-domain",
  handle(async (req) => {
    const input = ExistingDomainInput.parse(req.body || {});
    const request = await submitExistingDomain({ vendorId: req.vendor.id, serviceId: input.serviceId, hostname: input.hostname });
    return { request: { id: request.id, slot: request.slot, status: request.status, preferredDomain: request.preferredDomain } };
  })
);

// planul permite mai puține magazine (ex. Business -> Pro): furnizorul alege ce magazin rămâne public
router.post(
  "/domains/:id/keep-active",
  handle(async (req) => ({ kept: await chooseKeptStore({ vendorId: req.vendor.id, domainId: req.params.id, userId: req.authUser?.id || null }) }))
);

export default router;
