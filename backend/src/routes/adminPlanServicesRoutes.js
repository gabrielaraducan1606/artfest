// backend/src/routes/adminPlanServicesRoutes.js
//
// Admin (DOAR rolul ADMIN):
//   /api/admin/vendor-subscriptions  „Abonamente furnizori” - abonamentele efective, fișa, încasări
//   /api/admin/meetings              „Întâlniri și programări” - calendar, listă, de contactat, program
//
// Nicio rută de aici nu schimbă statusul unui abonament și nu marchează o plată ca achitată:
// Stripe și sincronizarea existentă rămân sursa (payments/stripeSubscriptionSync.js).

import { Router } from "express";
import { z } from "zod";
import { authRequired, enforceTokenVersion, requireRole } from "../api/auth.js";
import { listSubscriptionPayments } from "../payments/stripe.subscriptions.js";
import { PlanServiceError } from "../services/planServices/common.js";
import {
  addAdminNote,
  getCollections,
  getSubscriptionDetail,
  getSubscriptionsSummary,
  listSubscriptions,
} from "../services/planServices/adminVendorSubscriptions.js";
import { addDomainRequestByAdmin, reconcileDomainRequests, updateDomainRequest } from "../services/planServices/domainRequests.js";
import { listMeetingsAdmin, searchVendorsAdmin } from "../services/planServices/adminMeetings.js";
import {
  calendarView,
  cancelByAdmin,
  contactQueue,
  createByAdmin,
  getCalendar,
  listAvailableSlots,
  rescheduleByAdmin,
  saveAvailability,
  setOutcome,
  updateNotes,
} from "../services/planServices/vendorMeetings.js";

const router = Router();

const adminAction = (fn) => [
  authRequired,
  enforceTokenVersion,
  requireRole("ADMIN"),
  async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    try {
      return res.json({ ok: true, ...(await fn(req)) });
    } catch (error) {
      if (error instanceof PlanServiceError) {
        return res.status(error.status).json({ ok: false, error: error.code, message: error.message, ...error.extra });
      }
      if (error instanceof z.ZodError) {
        return res.status(400).json({ ok: false, error: "invalid_input", message: error.issues[0]?.message || "Date invalide." });
      }
      const notMigrated = error?.code === "P2021" || error?.code === "P2022";
      console.error("[admin plan services]", { path: req.path, code: error?.code, message: error?.message });
      return res.status(notMigrated ? 503 : error?.type?.startsWith?.("Stripe") ? 502 : 500).json({
        ok: false,
        error: notMigrated ? "migration_required" : "internal_error",
        message: notMigrated ? "Migrația bazei de date nu este aplicată." : "Operațiunea nu a reușit.",
      });
    }
  },
];

const id = z.string().min(1).max(64);

/* ---------- Abonamente furnizori ---------- */

const ListQuery = z.object({
  q: z.string().max(120).optional(),
  plan: z.enum(["pro", "business"]).optional(),
  status: z.enum(["active", "grace", "past_due", "canceling", "canceled", "expired", "failed"]).optional(),
  period: z.enum(["month", "year"]).optional(),
  promo: z.enum(["1"]).optional(),
  domain: z.enum(["OPEN", "IN_PROGRESS", "COMPLETED", "CANCELLED", "none"]).optional(),
  sort: z.enum(["vendor", "plan", "status", "price", "lastPayment", "next", "created"]).optional(),
  dir: z.enum(["asc", "desc"]).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(5).max(100).optional(),
});

router.get("/vendor-subscriptions/summary", ...adminAction(() => getSubscriptionsSummary()));

router.get(
  "/vendor-subscriptions/collections",
  ...adminAction((req) => getCollections({ from: req.query.from, to: req.query.to }).then((collections) => ({ collections })))
);

router.get("/vendor-subscriptions", ...adminAction((req) => listSubscriptions({ query: ListQuery.parse(req.query) })));

router.post("/vendor-subscriptions/reconcile-domains", ...adminAction(() => reconcileDomainRequests()));

router.get("/vendor-subscriptions/:vendorId", ...adminAction((req) => getSubscriptionDetail({ vendorId: id.parse(req.params.vendorId) })));

// plățile și facturile din Stripe + facturile fiscale (aceeași sursă ca „Abonament și plăți” al furnizorului)
router.get(
  "/vendor-subscriptions/:vendorId/payments",
  ...adminAction((req) => listSubscriptionPayments({ vendorId: id.parse(req.params.vendorId) }))
);

router.post(
  "/vendor-subscriptions/:vendorId/notes",
  ...adminAction(async (req) => ({
    note: await addAdminNote({ vendorId: id.parse(req.params.vendorId), body: z.object({ body: z.string().max(5000) }).parse(req.body || {}).body, authorUserId: req.user.sub }),
  }))
);

router.post(
  "/vendor-subscriptions/:vendorId/domain-requests",
  ...adminAction(async (req) => ({
    request: await addDomainRequestByAdmin({
      vendorId: id.parse(req.params.vendorId),
      serviceId: z.object({ serviceId: id.optional().nullable() }).parse(req.body || {}).serviceId || null,
    }),
  }))
);

const DomainPatch = z
  .object({
    status: z.enum(["OPEN", "IN_PROGRESS", "COMPLETED", "CANCELLED"]).optional(),
    preferredDomain: z.string().max(260).nullable().optional(),
    configuredDomain: z.string().max(260).nullable().optional(),
    serviceId: id.nullable().optional(),
  })
  .strict();

router.patch(
  "/domain-requests/:id",
  ...adminAction(async (req) => ({ request: await updateDomainRequest({ id: id.parse(req.params.id), input: DomainPatch.parse(req.body || {}) }) }))
);

/* ---------- Întâlniri și programări ---------- */

router.get(
  "/meetings",
  ...adminAction(async (req) => ({
    items: await listMeetingsAdmin({ from: req.query.from, to: req.query.to, status: req.query.status, vendorId: req.query.vendorId }),
  }))
);

router.get("/meetings/contact-queue", ...adminAction(async () => ({ items: await contactQueue() })));

router.get("/meetings/vendors", ...adminAction(async (req) => ({ items: await searchVendorsAdmin({ q: req.query.q }) })));

router.get(
  "/meetings/slots",
  ...adminAction((req) => listAvailableSlots({ excludeMeetingId: typeof req.query.excludeMeetingId === "string" ? req.query.excludeMeetingId : undefined }))
);

router.get("/meetings/availability", ...adminAction(async () => ({ calendar: calendarView(await getCalendar()) })));

router.put(
  "/meetings/availability",
  ...adminAction(async (req) => {
    const body = z.object({ revision: z.number().int(), availability: z.unknown(), isActive: z.boolean().optional() }).parse(req.body || {});
    return { calendar: await saveAvailability({ ...body, userId: req.user.sub }) };
  })
);

const CreateInput = z
  .object({
    vendorId: id,
    domainRequestId: id.optional().nullable(),
    startsAt: z.string().min(1, "Alege ziua și ora."),
    phone: z.string().max(40),
    preferredDomain: z.string().max(260).optional().nullable(),
    outsideHours: z.boolean().optional(),
    notifyVendor: z.boolean().optional(),
    internalNotes: z.string().max(5000).optional().nullable(),
  })
  .strict();

router.post(
  "/meetings",
  ...adminAction(async (req) => ({ meeting: await createByAdmin({ adminUserId: req.user.sub, input: CreateInput.parse(req.body || {}) }) }))
);

const RescheduleInput = z
  .object({
    startsAt: z.string().min(1, "Alege ziua și ora."),
    phone: z.string().max(40).optional(),
    preferredDomain: z.string().max(260).optional().nullable(),
    outsideHours: z.boolean().optional(),
    notifyVendor: z.boolean().optional(),
  })
  .strict();

router.post(
  "/meetings/:id/reschedule",
  ...adminAction(async (req) => ({
    meeting: await rescheduleByAdmin({ adminUserId: req.user.sub, meetingId: id.parse(req.params.id), input: RescheduleInput.parse(req.body || {}) }),
  }))
);

router.post(
  "/meetings/:id/cancel",
  ...adminAction(async (req) => {
    const body = z.object({ reason: z.string().max(500).optional(), notifyVendor: z.boolean().optional() }).parse(req.body || {});
    return { meeting: await cancelByAdmin({ meetingId: id.parse(req.params.id), reason: body.reason, notifyVendor: body.notifyVendor !== false }) };
  })
);

router.post(
  "/meetings/:id/outcome",
  ...adminAction(async (req) => ({
    meeting: await setOutcome({
      meetingId: id.parse(req.params.id),
      status: z.object({ status: z.enum(["COMPLETED", "NO_ANSWER"]) }).parse(req.body || {}).status,
      adminUserId: req.user.sub,
    }),
  }))
);

router.patch(
  "/meetings/:id/notes",
  ...adminAction(async (req) => ({
    meeting: await updateNotes({ meetingId: id.parse(req.params.id), notes: z.object({ notes: z.string().max(5000).nullable() }).parse(req.body || {}).notes }),
  }))
);

export default router;
