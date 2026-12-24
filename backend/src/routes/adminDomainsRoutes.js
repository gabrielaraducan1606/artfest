// backend/src/routes/adminDomainsRoutes.js
//
// Admin „Administrare domenii” - DOAR rolul ADMIN (/api/admin/domains). Nicio rută de aici nu cumpără sau
// reînnoiește domenii și nu face plăți. Operațiunile tehnice folosesc adaptorul simulat, până la activarea
// explicită a integrării Vercel (config/domainsInfra.js). Documentele contabile se servesc doar de aici,
// cu antete private (fără URL public permanent).

import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import { authRequired, enforceTokenVersion, requireRole } from "../api/auth.js";
import {
  DomainError,
  approvePublication,
  checkDomain,
  confirmNameservers,
  confirmPurchase,
  connectDomain,
  correctCost,
  disconnectDomain,
  financeCsv,
  financeSummary,
  getDomainDetail,
  getRequestDetail,
  listDomains,
  readCostDocument,
  recordRenewal,
  revokePublication,
  setDocsStatus,
  updateDomain,
  updateRequestStage,
  uploadCostDocument,
} from "../services/domains/domainService.js";
import { STAGES } from "../services/domains/domainRules.js";
import { addDomainRequestByAdmin, searchVendorsForDomainRequest } from "../services/planServices/domainRequests.js";
import { PlanServiceError } from "../services/planServices/common.js";

const router = Router();
const guard = [authRequired, enforceTokenVersion, requireRole("ADMIN")];

function sendError(res, req, error) {
  if (error instanceof DomainError) return res.status(error.status).json({ ok: false, error: error.code, message: error.message, ...error.extra });
  if (error instanceof PlanServiceError) return res.status(error.status).json({ ok: false, error: error.code, message: error.message });
  if (error instanceof z.ZodError) return res.status(400).json({ ok: false, error: "invalid_input", message: error.issues[0]?.message || "Date invalide." });
  if (error?.code === "LIMIT_FILE_SIZE") return res.status(413).json({ ok: false, error: "file_too_large", message: "Fișierul depășește 10 MB." });
  const notMigrated = error?.code === "P2021" || error?.code === "P2022";
  console.error("[admin domains]", { path: req.path, code: error?.code, message: error?.message });
  return res.status(notMigrated ? 503 : 500).json({
    ok: false,
    error: notMigrated ? "migration_required" : "internal_error",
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
const text = (max) => z.string().max(max);
const money = z.union([z.string().max(20), z.number()]);
const day = z.string().max(40);

const ListQuery = z.object({
  q: text(120).optional(),
  stage: z.enum(STAGES.map(([key]) => key)).optional(),
  group: z.enum(["to_contact", "expiring", "problems", "missing_docs"]).optional(),
  vendorId: id.optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(5).max(100).optional(),
});

const CostInput = z
  .object({
    amount: money,
    artfestCost: money.optional().nullable(),
    currency: z.enum(["RON", "EUR"]).optional(),
    paidAt: day.optional().nullable(),
    serviceProvider: text(64).optional(),
    invoiceNumber: text(64).optional().nullable(),
    invoiceDate: day.optional().nullable(),
    invoiceBeneficiary: text(200).optional().nullable(),
    paymentMethod: z.enum(["company_card", "bank_transfer", "other"]).optional().nullable(),
    notes: text(5000).optional().nullable(),
    idempotencyKey: text(64).optional(),
  })
  .strict();

const PurchaseInput = z
  .object({
    domainRequestId: id.optional().nullable(),
    vendorId: id.optional().nullable(),
    serviceId: id.optional().nullable(),
    hostname: text(260),
    wwwEnabled: z.boolean().optional(),
    dnsMode: z.enum(["vercel_nameservers", "external_records"]).optional(),
    registrantType: z.enum(["PERSON", "COMPANY"]),
    registrantName: text(200),
    registrantTaxId: text(32).optional().nullable(),
    registrantVerified: z.boolean().optional(),
    purchasedAt: day,
    expiresAt: day,
    notes: text(5000).optional().nullable(),
    idempotencyKey: text(64).optional(),
    cost: CostInput,
  })
  .strict();

const DomainPatch = z
  .object({
    notes: text(5000).nullable().optional(),
    registrantName: text(200).optional(),
    registrantVerified: z.boolean().optional(),
    wwwEnabled: z.boolean().optional(),
    dnsMode: z.enum(["vercel_nameservers", "external_records"]).optional(),
    serviceId: id.nullable().optional(),
    simulationScenario: text(40).optional(),
  })
  .strict();

/* ---------- listă, fișe ---------- */

router.get("/domains", ...action((req) => listDomains({ query: ListQuery.parse(req.query) })));
// „Adaugă domeniu”: căutarea furnizorului (abonament, locuri disponibile, magazine) + solicitarea manuală,
// în același flux ca solicitarea automată de după plată (domainRequests.addDomainRequestByAdmin)
router.get(
  "/domains/vendors",
  ...action((req) => searchVendorsForDomainRequest({ q: z.object({ q: text(100).optional() }).parse(req.query).q || "" }))
);
const NewRequest = z
  .object({
    vendorId: id,
    serviceId: id,
    preferredDomain: text(260).nullable().optional(),
    notes: text(4000).nullable().optional(),
  })
  .strict();
router.post(
  "/domains/requests",
  ...action(async (req) => {
    const body = NewRequest.parse(req.body || {});
    const request = await addDomainRequestByAdmin({ ...body, adminUserId: req.user.sub, requireStore: true });
    return { request: { id: request.id, slot: request.slot, preferredDomain: request.preferredDomain, serviceId: request.serviceId } };
  })
);
router.get("/domains/requests/:id", ...action((req) => getRequestDetail({ id: id.parse(req.params.id) })));
router.patch(
  "/domains/requests/:id",
  ...action((req) =>
    updateRequestStage({
      id: id.parse(req.params.id),
      input: z.object({ inDiscussion: z.boolean().optional(), confirmedDomain: text(260).nullable().optional() }).strict().parse(req.body || {}),
    })
  )
);
router.post("/domains", ...action((req) => confirmPurchase({ input: PurchaseInput.parse(req.body || {}), adminUserId: req.user.sub })));

/* ---------- evidența financiară (înaintea rutelor /domains/:id) ---------- */

const Period = z.object({ from: day.optional(), to: day.optional() });
router.get("/domains/finance/summary", ...action((req) => financeSummary(Period.parse(req.query))));
router.get("/domains/finance/export.csv", ...guard, async (req, res) => {
  try {
    const period = Period.parse(req.query);
    const csv = await financeCsv(period);
    const name = `domenii-costuri-${period.from || "inceput"}-${period.to || "azi"}.csv`.replace(/[^a-z0-9.-]/gi, "_");
    res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "private, no-store" });
    return res.send(csv);
  } catch (error) {
    return sendError(res, req, error);
  }
});

/* ---------- costuri și documente ---------- */

router.post(
  "/domains/costs/:costId/correction",
  ...action((req) =>
    correctCost({ costId: id.parse(req.params.costId), input: CostInput.partial().extend({ reason: text(500) }).strict().parse(req.body || {}), adminUserId: req.user.sub })
  )
);
router.patch(
  "/domains/costs/:costId/docs-status",
  ...action((req) =>
    setDocsStatus({ costId: id.parse(req.params.costId), status: z.object({ status: z.enum(["VERIFIED", "REJECTED", "UPLOADED"]) }).parse(req.body || {}).status, adminUserId: req.user.sub })
  )
);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 5 } });
router.post("/domains/costs/:costId/documents", ...guard, (req, res) => {
  upload.single("file")(req, res, async (uploadError) => {
    res.set("Cache-Control", "private, no-store");
    if (uploadError) return sendError(res, req, uploadError);
    try {
      const kind = z.enum(["INVOICE", "PAYMENT_PROOF", "OTHER"]).parse(req.body?.kind || "INVOICE");
      return res.json({ ok: true, ...(await uploadCostDocument({ costId: id.parse(req.params.costId), kind, file: req.file, adminUserId: req.user.sub })) });
    } catch (error) {
      return sendError(res, req, error);
    }
  });
});

// documentul: doar Admin, descărcare (nu afișare inline), fără cache, jurnalizat
router.get("/domains/documents/:documentId", ...guard, async (req, res) => {
  try {
    const document = await readCostDocument({ documentId: id.parse(req.params.documentId), adminUserId: req.user.sub });
    res.set({
      "Content-Type": document.mimeType,
      "Content-Length": String(document.sizeBytes),
      "Content-Disposition": `attachment; filename="document"; filename*=UTF-8''${encodeURIComponent(document.fileName)}`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    });
    return res.end(Buffer.from(document.content));
  } catch (error) {
    return sendError(res, req, error);
  }
});

/* ---------- fișa domeniului și operațiunile ---------- */

router.get("/domains/:id", ...action((req) => getDomainDetail({ id: id.parse(req.params.id) })));
router.patch("/domains/:id", ...action((req) => updateDomain({ id: id.parse(req.params.id), input: DomainPatch.parse(req.body || {}), adminUserId: req.user.sub })));

router.post(
  "/domains/:id/connect",
  ...action((req) =>
    connectDomain({
      id: id.parse(req.params.id),
      adminUserId: req.user.sub,
    })
  )
);
router.post("/domains/:id/check", ...action((req) => checkDomain({ id: id.parse(req.params.id), adminUserId: req.user.sub })));
router.post("/domains/:id/nameservers-confirmed", ...action((req) => confirmNameservers({ id: id.parse(req.params.id), adminUserId: req.user.sub })));
router.post("/domains/:id/publication/approve", ...action((req) => approvePublication({ id: id.parse(req.params.id), adminUserId: req.user.sub })));
router.post(
  "/domains/:id/publication/revoke",
  ...action((req) => revokePublication({ id: id.parse(req.params.id), adminUserId: req.user.sub, reason: z.object({ reason: text(500).optional() }).parse(req.body || {}).reason }))
);
router.post(
  "/domains/:id/disconnect",
  ...action((req) => {
    const body = z.object({ confirmHostname: text(260), reason: text(500) }).strict().parse(req.body || {});
    return disconnectDomain({ id: id.parse(req.params.id), adminUserId: req.user.sub, ...body });
  })
);
router.post(
  "/domains/:id/renewals",
  ...action((req) => recordRenewal({ id: id.parse(req.params.id), input: CostInput.extend({ newExpiresAt: day }).strict().parse(req.body || {}), adminUserId: req.user.sub }))
);

export default router;
