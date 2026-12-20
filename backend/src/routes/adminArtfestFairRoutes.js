// backend/src/routes/adminArtfestFairRoutes.js
//
// Admin -> Târg Artfest. Montat pe /api/admin/artfest-fair:
//   GET  /registrations             listă (filtre: status, participationType)
//   GET  /registrations/:id         detaliu
//   POST /registrations/:id/approve
//   POST /registrations/:id/reject  { reason? } - motiv intern, nu se arată vendorului
//   POST /registrations/:id/withdraw { note? } - retragere în numele vendorului (aceleași reguli ca la vendor;
//                                    notă internă; fără inventar / bani / facturi / emailuri)
//   GET  /invite/preview            număr estimat de destinatari
//   POST /invite/send               { confirm: <campaignKey> } - pornește invitația
//   GET  /invite/status             progresul / rezultatul ultimei rulări
//
// Invitația pentru magazinele NEACTIVATE (doar email, pornită manual):
//   GET  /activation-invite/preview        destinatari eligibili (+ stare livrare) și excluși pe motive
//   GET  /activation-invite/email-preview  emailul HTML (exemplu)
//   POST /activation-invite/send           { confirm: <campaignKey>, vendorIds: [...] } - în fundal
//   GET  /activation-invite/status         progresul / rezultatul ultimei rulări
//
// Recepția inventarului (etapa 2):
//   GET  /inventory?filter=&q=                 linii (toate / de recepționat / cu diferențe ...)
//   GET  /inventory/by-barcode/:barcode         scanare (scaner USB 1D)
//   GET  /inventory/:id/label.pdf                o etichetă 70 × 37 mm (reimprimare = același cod)
//   GET  /inventory/labels.pdf?vendorId=&copies= etichetele unui vendor / ale târgului (A4 3 × 8)
//   POST /inventory/labels.pdf                   { ids, copies: declared|received|one } - selecție
//   Etichetele se generează DOAR din Admin (vendorii nu mai au acces).
//   GET  /inventory/:id                          detaliu + jurnal de stoc
//   POST /inventory/photos                       fotografii (R2) pentru refuz / deteriorare
//   POST /inventory/:id/receive                  Idempotency-Key; receivedQty, rejectedQty, ...
//   POST /inventory/:id/damage                   Idempotency-Key; quantity, reason, photoUrls
//   POST /inventory/:id/block | /unblock         blocare / deblocare de la vânzare
//   POST /inventory/:id/cancel                   anulare linie trimisă, nerecepționată
//                                                { releaseOnline:false } = colet pierdut (stocul nu revine online)
//
// Anularea participării (APPROVED -> CANCELLED, separată de reject):
//   GET  /registrations/:id/events               istoricul deciziilor
//   GET  /registrations/:id/cancellation-preview regula taxei / returului + ce se întâmplă cu inventarul
//   POST /registrations/:id/cancel               Idempotency-Key; cause, reason, messageForVendor?, goodsAlreadyShipped
//
// Corecțiile recepției (linii deja recepționate; recepția inițială rămâne în istoric):
//   GET  /inventory/:id/corrections                        cantități corectabile + istoric
//   POST /inventory/:id/corrections                        Idempotency-Key; { quantity, reason: NOT_SENT|DAMAGED, note?, restockOnline? (doar NOT_SENT), confirmedReservedQty?, expectedReceivedQty?, expectedDamagedQty? }
//   POST /inventory/:id/corrections/:correctionId/undo     Idempotency-Key; { note } - operațiunea inversă, o singură dată
//
// Returul către vendor:
//   GET   /returns/candidates?registrationId=     ce poate pleca în retur
//   GET   /returns?registrationId=&status=
//   GET   /returns/:id
//   POST  /returns                               registrationId, reason, method, lines[], costPayer?/costPayerReason
//   PATCH /returns/:id                           doar PREPARING
//   POST  /returns/:id/cancel                    doar PREPARING (stocul nu se atinge)
//   POST  /returns/:id/ship                      Idempotency-Key; expediere / predare (mișcă stocul fizic)
//   POST  /returns/:id/confirm-on-behalf         Idempotency-Key; min. 7 zile după expediere, motiv obligatoriu
//
// POS intern (MVP, fără fiscalizare):
//   GET  /pos/status                             salesOpen + comision
//   POST /pos/status                             { salesOpen } - deschide / închide vânzările
//   GET  /pos/scan?barcode=                       produsul scanat + dacă e vandabil (nu modifică nimic)
//   GET  /pos/search?q=                           căutare manuală (denumire / cod AF / vânzător), max. 20
//   POST /pos/preview                            { lines:[{inventoryItemId, quantity}] } - calcul pe server
//   POST /pos/sales                              Idempotency-Key; { lines, paymentMethod: CASH|CARD, note? }
//   GET  /pos/sales, GET /pos/sales/:id          istoric / detaliu (cu retururi)
//   POST /pos/sales/:id/void                     Idempotency-Key; { reason } - anulare integrală (RESTOCKED)
//   POST /pos/sales/:id/returns                  Idempotency-Key; { reason, refundMethod, lines:[{saleLineId, quantity, disposition, conditionNote?}] }
//   POST /pos/sales/:id/returns/preview          { type: VOID|RETURN, ... } - sumele inversate + efectul pe stoc, fără scriere
//   Deconturi (fără fiscalizare / factură / plată reală):
//   POST /settlements/preview                    { vendorId, periodFrom, periodTo } (AAAA-LL-ZZ, zile locale inclusiv) - fără scriere
//   POST /settlements                            creează DRAFT (max. unul pe vendor)
//   GET  /settlements, GET /settlements/:id(.csv)
//   POST /settlements/:id/recalculate|adjustments|finalize|mark-paid|cancel
//
// Avizele de însoțire emise de participanți (DOAR citire; nu înseamnă recepție):
//   GET  /delivery-notes?q=&status=ISSUED|CANCELLED&page=   listă paginată (20 / pagină)
//   GET  /delivery-notes/:id                                 detaliu
//   GET  /delivery-notes/:id/pdf[?download=1]                PDF-ul din datele înghețate
//
// Invitația pornește DOAR de aici (acțiune manuală a adminului).

import { Router } from "express";
import multer from "multer";
import { prisma } from "../db.js";
import { authRequired } from "../api/auth.js";
import {
  getRegistrationForAdmin,
  listRegistrationEvents,
  listRegistrationsForAdmin,
  reviewRegistration,
  adminWithdrawRegistration,
} from "../services/artfestFairService.js";
import { cancelParticipation, previewCancellation } from "../services/artfestFairCancellationService.js";
import {
  cancelReturn,
  confirmReturn,
  createReturn,
  getReturnForAdmin,
  listReturnCandidates,
  listReturnsForAdmin,
  shipReturn,
  updateReturn,
} from "../services/artfestFairReturnService.js";
import { getInviteStatus, previewInvite, startInvite } from "../services/artfestFairInviteService.js";
import { ARTFEST_FAIR_ACTIVATION_INVITE_CAMPAIGN_KEY, ARTFEST_FAIR_INVITE_CAMPAIGN_KEY } from "../config/artfestFair.js";
import {
  FAIR_PHOTO_FOLDER,
  blockSale,
  cancelSubmittedLine,
  getAdminInventoryLine,
  listAdminInventory,
  lookupByBarcode,
  markDamaged,
  receiveInventoryLine,
  unblockSale,
} from "../services/artfestFairReceptionService.js";
import { correctReception, getReceptionCorrections, undoReceptionCorrection } from "../services/artfestFairReceptionCorrectionService.js";
import { createSale, getPosStatus, getSale, listSales, previewSale, scanBarcode, searchPosProducts, setSalesOpen } from "../services/artfestFairPosService.js";
import { addPosProductStock, createPosProduct, listPosProductOwners } from "../services/artfestFairPosProductsService.js";
import { buildPublicUrl, uploadToR2 } from "../services/r2Storage.js";
import sharp from "sharp";
import { heicDecodeMaxPixels } from "../services/heicDecoder.js";
import { heavyUploadProcessing } from "../services/sharedUploadProcessing.js";
import { UploadBusyError, sendUploadBusy } from "../middleware/uploadLoadGuards.js";
import {
  UploadImageRejectedError,
  UploadMemoryBusyError,
  assertImageProcessable,
  ensureUploadMemory,
  estimateImageProcessingBytes,
} from "../services/uploadMemoryGuard.js";
import { adminSubmitDraftInventory, getAdminLabelItems, markLabelsGenerated, setFinalPrice } from "../services/artfestFairInventoryService.js";
import { getInventoryAccessories, setInventoryAccessories } from "../services/artfestFairAccessoriesService.js";
import { withLabelPhotos } from "../lib/fairLabelPhotos.js";
import { adminDailyReport, adminReportCsv } from "../services/artfestFairReportsService.js";
import { adminFairSummary } from "../services/artfestFairSummaryService.js";
import { addPromoInventoryItem, listPromoParticipants, renderPromoLabels } from "../services/artfestFairPromoLabelsService.js";
import { previewSaleReturn, returnSale, voidSale } from "../services/artfestFairSaleReturnService.js";
import {
  addAdjustment,
  cancelSettlementDraft,
  createSettlementDraft,
  finalizeSettlement,
  getSettlementForAdmin,
  listSettlementsForAdmin,
  markSettlementPaid,
  previewSettlement,
  recalculateSettlement,
  settlementCsv,
} from "../services/artfestFairSettlementService.js";
import {
  applyLabelCopies,
  parseLabelCopies,
  labelLayout,
  renderLabelSheetPdf,
  renderSingleLabelPdf,
  withLabelStores,
} from "../lib/fairLabels.js";
import { FairError } from "../services/artfestFairService.js";
import {
  getDeliveryNoteForAdmin,
  listDeliveryNotesForAdmin,
  serializeNote,
  serializeNoteForAdmin,
} from "../services/artfestFairDeliveryNoteService.js";
import { renderDeliveryNotePdf } from "../lib/fairDeliveryNotePdf.js";
import { handleFair, sendFairRulesDraft } from "./artfestFairHttp.js";

const router = Router();

function adminOnly(req, res, next) {
  if (!req.user?.sub) return res.status(401).json({ error: "unauthorized" });

  prisma.user
    .findUnique({ where: { id: req.user.sub }, select: { id: true, role: true } })
    .then((user) => {
      if (!user) return res.status(401).json({ error: "user_not_found" });
      if (user.role !== "ADMIN") return res.status(403).json({ error: "forbidden" });
      req.adminUser = user;
      next();
    })
    .catch((error) => {
      console.error("[adminArtfestFair] adminOnly error:", error);
      res.status(500).json({ error: "auth_check_failed" });
    });
}

const handle = (fn) => handleFair(fn, "adminArtfestFair");

// fotografiile de la recepție: doar imagini, max 10 MB / fișier, max 6 deodată
// (frontend-ul le micșorează în browser la 2400 px și le trimite câte una)
const RECEPTION_PHOTO_MAX_PIXELS = 60_000_000;
const uploadPhotos = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 6 },
  fileFilter: (_req, file, cb) => cb(null, String(file.mimetype || "").toLowerCase().startsWith("image/")),
});

// doar URL-urile din folderul recepției sunt acceptate pe mișcările de stoc
const photoPrefix = () => buildPublicUrl(`${FAIR_PHOTO_FOLDER}/`);

router.use(authRequired, adminOnly);

router.get(
  "/registrations",
  handle(async (req, res) => {
    const status = req.query.status ? String(req.query.status) : null;
    const participationType = req.query.participationType ? String(req.query.participationType) : null;
    res.json(await listRegistrationsForAdmin({ status, participationType }));
  })
);

router.get(
  "/registrations/:id",
  handle(async (req, res) => {
    res.json({ item: await getRegistrationForAdmin({ id: req.params.id }) });
  })
);

router.post(
  "/registrations/:id/approve",
  handle(async (req, res) => {
    const item = await reviewRegistration({ id: req.params.id, action: "approve", adminId: req.adminUser.id });
    res.json({ ok: true, item });
  })
);

// trimite liniile DRAFT ale participantului (validări + rezervare stoc ca la vendor);
// body: { expectedLines, expectedQty } = ce a confirmat Admin în fereastra de confirmare
router.post(
  "/registrations/:id/inventory/submit-drafts",
  handle(async (req, res) => {
    const result = await adminSubmitDraftInventory({
      registrationId: req.params.id,
      adminUserId: req.adminUser.id,
      expectedLines: req.body?.expectedLines,
      expectedQty: req.body?.expectedQty,
    });
    res.json({ ok: true, ...result, item: await getRegistrationForAdmin({ id: req.params.id }) });
  })
);

router.post(
  "/registrations/:id/reject",
  handle(async (req, res) => {
    const item = await reviewRegistration({
      id: req.params.id,
      action: "reject",
      adminId: req.adminUser.id,
      reason: req.body?.reason ?? null,
    });
    res.json({ ok: true, item });
  })
);

// vendorul a anunțat că nu mai participă: SUBMITTED / APPROVED -> WITHDRAWN, fără inventar trimis
router.post(
  "/registrations/:id/withdraw",
  handle(async (req, res) => {
    const item = await adminWithdrawRegistration({
      id: req.params.id,
      adminId: req.adminUser.id,
      note: req.body?.note ?? null,
    });
    res.json({ ok: true, item });
  })
);

// draftul regulamentului, doar pentru citire (nu e versiunea oficială)
router.get("/rules-draft", sendFairRulesDraft);

/* ===================== Avize de însoțire (doar citire) ===================== */
// Avizul emis de participant NU înseamnă recepție: nimic de aici nu scrie.

router.get(
  "/delivery-notes",
  handle(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(
      await listDeliveryNotesForAdmin({
        q: req.query.q ? String(req.query.q) : null,
        status: req.query.status ? String(req.query.status) : null,
        page: req.query.page,
      })
    );
  })
);

router.get(
  "/delivery-notes/:id",
  handle(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ note: serializeNoteForAdmin(await getDeliveryNoteForAdmin({ id: req.params.id })) });
  })
);

// același generator ca la vânzător, din datele înghețate (anulat => „ANULAT”)
router.get(
  "/delivery-notes/:id/pdf",
  handle(async (req, res) => {
    const note = serializeNote(await getDeliveryNoteForAdmin({ id: req.params.id }));
    const pdf = await renderDeliveryNotePdf(note);
    const name = `aviz-${note.series}-${note.number}${note.status === "CANCELLED" ? "-ANULAT" : ""}.pdf`.replace(/[^A-Za-z0-9._-]/g, "_");
    res.set("Content-Type", "application/pdf");
    res.set("Content-Disposition", `${req.query.download === "1" ? "attachment" : "inline"}; filename="${name}"`);
    res.set("Cache-Control", "private, no-store");
    res.send(Buffer.from(pdf));
  })
);

/* ===================== POS (vânzare la stand) ===================== */

router.get(
  "/pos/status",
  handle(async (_req, res) => {
    res.json(await getPosStatus());
  })
);

router.post(
  "/pos/status",
  handle(async (req, res) => {
    res.json(await setSalesOpen({ open: req.body?.salesOpen, adminId: req.adminUser.id }));
  })
);

// POS -> „Adaugă produs”: proprietarii posibili (Artfest - stoc propriu, participanți APPROVED + magazine)
router.get(
  "/pos/products/owners",
  handle(async (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await listPosProductOwners());
  })
);

// produs manual cu stocul primit fizic (confirmare obligatorie); Admin: și după termenul de inventar
router.post(
  "/pos/products",
  handle(async (req, res) => {
    const result = await createPosProduct({ body: req.body || {}, adminId: req.adminUser.id });
    res.status(result.duplicate ? 200 : 201).json({ ok: true, ...result });
  })
);

// suplimentarea stocului primit fizic (Idempotency-Key obligatoriu)
router.post(
  "/pos/products/:id/stock",
  handle(async (req, res) => {
    const result = await addPosProductStock({
      id: req.params.id,
      body: req.body || {},
      idempotencyKey: req.get("Idempotency-Key"),
      adminId: req.adminUser.id,
    });
    res.json({ ok: true, ...result });
  })
);

// căutarea manuală (etichetă care nu se scanează): denumire, cod AF, vânzător; nu modifică nimic
router.get(
  "/pos/search",
  handle(async (req, res) => {
    res.json(await searchPosProducts({ q: String(req.query.q || "") }));
  })
);

router.get(
  "/pos/scan",
  handle(async (req, res) => {
    res.json({ item: await scanBarcode({ barcode: String(req.query.barcode || "") }) });
  })
);

router.post(
  "/pos/preview",
  handle(async (req, res) => {
    res.json(await previewSale({ body: req.body || {} }));
  })
);

router.get(
  "/pos/sales",
  handle(async (req, res) => {
    res.json(await listSales({ limit: req.query.limit }));
  })
);

// situația pe vendor + total târg (azi și total; anulări / retururi separat; decontat / rest)
router.get(
  "/pos/reports/summary",
  handle(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await adminFairSummary());
  })
);

router.get(
  "/pos/reports/daily",
  handle(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await adminDailyReport({ date: req.query.date ? String(req.query.date) : null }));
  })
);

router.get(
  "/pos/reports/daily.csv",
  handle(async (req, res) => {
    const report = await adminDailyReport({ date: req.query.date ? String(req.query.date) : null });
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="raport-admin-targ-artfest-${report.date}.csv"`);
    res.set("Cache-Control", "no-store");
    res.send(adminReportCsv(report));
  })
);

router.get(
  "/pos/sales/:id",
  handle(async (req, res) => {
    res.json({ item: await getSale({ id: req.params.id }) });
  })
);

router.post(
  "/pos/sales",
  handle(async (req, res) => {
    const result = await createSale({
      body: req.body || {},
      idempotencyKey: req.get("Idempotency-Key"),
      adminId: req.adminUser.id,
    });
    res.status(result.replayed ? 200 : 201).json({ ok: true, ...result });
  })
);

/* ===================== Retururi / anulări (clienți) ===================== */

router.post(
  "/pos/sales/:id/returns/preview",
  handle(async (req, res) => {
    res.json(await previewSaleReturn({ saleId: req.params.id, type: req.body?.type, body: req.body || {} }));
  })
);

router.post(
  "/pos/sales/:id/void",
  handle(async (req, res) => {
    const result = await voidSale({
      saleId: req.params.id,
      body: req.body || {},
      idempotencyKey: req.get("Idempotency-Key"),
      adminId: req.adminUser.id,
    });
    res.status(result.replayed ? 200 : 201).json({ ok: true, ...result });
  })
);

router.post(
  "/pos/sales/:id/returns",
  handle(async (req, res) => {
    const result = await returnSale({
      saleId: req.params.id,
      body: req.body || {},
      idempotencyKey: req.get("Idempotency-Key"),
      adminId: req.adminUser.id,
    });
    res.status(result.replayed ? 200 : 201).json({ ok: true, ...result });
  })
);

/* ===================== Deconturi ===================== */

router.post(
  "/settlements/preview",
  handle(async (req, res) => {
    res.json(await previewSettlement({ body: req.body || {} }));
  })
);

router.get(
  "/settlements",
  handle(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await listSettlementsForAdmin({ vendorId: req.query.vendorId ? String(req.query.vendorId) : null, status: req.query.status ? String(req.query.status) : null }));
  })
);

router.post(
  "/settlements",
  handle(async (req, res) => {
    res.status(201).json({ ok: true, item: await createSettlementDraft({ body: req.body || {}, adminId: req.adminUser.id }) });
  })
);

router.get(
  "/settlements/:id.csv",
  handle(async (req, res) => {
    const d = await getSettlementForAdmin({ id: req.params.id });
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="decont-admin-targ-artfest-${d.sequence}-${d.vendorId}.csv"`);
    res.set("Cache-Control", "no-store");
    res.send(settlementCsv(d, { admin: true }));
  })
);

router.get(
  "/settlements/:id",
  handle(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ item: await getSettlementForAdmin({ id: req.params.id }) });
  })
);

router.post(
  "/settlements/:id/recalculate",
  handle(async (req, res) => {
    res.json({ ok: true, item: await recalculateSettlement({ id: req.params.id }) });
  })
);

router.post(
  "/settlements/:id/adjustments",
  handle(async (req, res) => {
    res.status(201).json({ ok: true, item: await addAdjustment({ id: req.params.id, body: req.body || {}, adminId: req.adminUser.id }) });
  })
);

router.post(
  "/settlements/:id/finalize",
  handle(async (req, res) => {
    res.json({ ok: true, item: await finalizeSettlement({ id: req.params.id, adminId: req.adminUser.id }) });
  })
);

router.post(
  "/settlements/:id/mark-paid",
  handle(async (req, res) => {
    res.json({ ok: true, item: await markSettlementPaid({ id: req.params.id, body: req.body || {}, adminId: req.adminUser.id }) });
  })
);

router.post(
  "/settlements/:id/cancel",
  handle(async (req, res) => {
    res.json({ ok: true, item: await cancelSettlementDraft({ id: req.params.id }) });
  })
);

/* ===================== Anularea participării ===================== */

router.get(
  "/registrations/:id/events",
  handle(async (req, res) => {
    res.json({ items: await listRegistrationEvents({ id: req.params.id }) });
  })
);

router.get(
  "/registrations/:id/cancellation-preview",
  handle(async (req, res) => {
    res.json(await previewCancellation({ id: req.params.id }));
  })
);

router.post(
  "/registrations/:id/cancel",
  handle(async (req, res) => {
    const result = await cancelParticipation({
      id: req.params.id,
      body: req.body || {},
      idempotencyKey: req.get("Idempotency-Key"),
      adminId: req.adminUser.id,
    });
    res.json({ ok: true, ...result });
  })
);

/* ===================== Returul către vendor ===================== */

router.get(
  "/returns/candidates",
  handle(async (req, res) => {
    res.json(await listReturnCandidates({ registrationId: String(req.query.registrationId || "") }));
  })
);

router.get(
  "/returns",
  handle(async (req, res) => {
    res.json(
      await listReturnsForAdmin({
        registrationId: req.query.registrationId ? String(req.query.registrationId) : null,
        status: req.query.status ? String(req.query.status) : null,
      })
    );
  })
);

router.get(
  "/returns/:id",
  handle(async (req, res) => {
    res.json({ item: await getReturnForAdmin({ id: req.params.id }) });
  })
);

router.post(
  "/returns",
  handle(async (req, res) => {
    res.status(201).json({ ok: true, item: await createReturn({ body: req.body || {}, adminId: req.adminUser.id }) });
  })
);

router.patch(
  "/returns/:id",
  handle(async (req, res) => {
    res.json({ ok: true, item: await updateReturn({ id: req.params.id, body: req.body || {}, adminId: req.adminUser.id }) });
  })
);

router.post(
  "/returns/:id/cancel",
  handle(async (req, res) => {
    res.json({
      ok: true,
      item: await cancelReturn({ id: req.params.id, reason: req.body?.reason ?? null, adminId: req.adminUser.id }),
    });
  })
);

router.post(
  "/returns/:id/ship",
  handle(async (req, res) => {
    const result = await shipReturn({
      id: req.params.id,
      body: req.body || {},
      idempotencyKey: req.get("Idempotency-Key"),
      adminId: req.adminUser.id,
    });
    res.json({ ok: true, ...result });
  })
);

router.post(
  "/returns/:id/confirm-on-behalf",
  handle(async (req, res) => {
    const result = await confirmReturn({
      id: req.params.id,
      body: req.body || {},
      idempotencyKey: req.get("Idempotency-Key"),
      actor: { type: "admin", userId: req.adminUser.id },
    });
    res.json({ ok: true, ...result });
  })
);

router.get(
  "/invite/preview",
  handle(async (_req, res) => {
    res.json({ ...(await previewInvite()), status: getInviteStatus() });
  })
);

router.post(
  "/invite/send",
  handle(async (req, res) => {
    // confirmare explicită: un POST accidental (fără cheie) nu trimite nimic
    if (req.body?.confirm !== ARTFEST_FAIR_INVITE_CAMPAIGN_KEY) {
      return res.status(400).json({ error: "confirmation_required", message: "Confirmarea lipsește." });
    }

    const outcome = startInvite({ adminId: req.adminUser.id });
    if (!outcome.started) {
      return res.status(409).json({
        error: "already_running",
        message: "Invitația se trimite deja.",
        status: outcome.status,
      });
    }
    res.status(202).json({ ok: true, status: outcome.status });
  })
);

router.get(
  "/invite/status",
  handle(async (_req, res) => {
    res.json(getInviteStatus());
  })
);

/* ===================== Invitație: magazine neactivate ===================== */

// încărcat la prima folosire: restul rutelor Târgului nu depind de șablonul noului email
const activationInvite = () => import("../services/artfestFairActivationInviteService.js");

router.get(
  "/activation-invite/preview",
  handle(async (_req, res) => {
    const svc = await activationInvite();
    res.json({ ...(await svc.previewActivationInvite()), status: svc.getActivationInviteStatus() });
  })
);

router.get(
  "/activation-invite/email-preview",
  handle(async (req, res) => {
    const ctaPath = req.query.ctaPath === "/onboarding/details" ? "/onboarding/details" : "/onboarding";
    res.set("Cache-Control", "no-store");
    res.json((await activationInvite()).renderActivationInvitePreview({ ctaPath }));
  })
);

router.post(
  "/activation-invite/send",
  handle(async (req, res) => {
    // confirmare explicită: un POST accidental (fără cheie) nu trimite nimic
    if (req.body?.confirm !== ARTFEST_FAIR_ACTIVATION_INVITE_CAMPAIGN_KEY) {
      return res.status(400).json({ error: "confirmation_required", message: "Confirmarea lipsește." });
    }
    const outcome = (await activationInvite()).startActivationInvite({ adminId: req.adminUser.id, vendorIds: req.body?.vendorIds });
    if (!outcome.started) {
      return res.status(409).json({ error: "already_running", message: "Invitațiile se trimit deja.", status: outcome.status });
    }
    res.status(202).json({ ok: true, status: outcome.status });
  })
);

router.get(
  "/activation-invite/status",
  handle(async (_req, res) => {
    res.json((await activationInvite()).getActivationInviteStatus());
  })
);


/* ===================== Recepția inventarului ===================== */

router.get(
  "/inventory",
  handle(async (req, res) => {
    res.json(await listAdminInventory({ filter: String(req.query.filter || "all"), q: String(req.query.q || "") }));
  })
);

router.get(
  "/inventory/by-barcode/:barcode",
  handle(async (req, res) => {
    res.json({ item: await lookupByBarcode({ barcode: req.params.barcode }) });
  })
);

router.post("/inventory/photos", (req, res) => {
  uploadPhotos.array("files", 6)(req, res, async (err) => {
    if (err) {
      const tooLarge = err.code === "LIMIT_FILE_SIZE";
      return res.status(tooLarge ? 413 : 400).json({
        error: tooLarge ? "file_too_large" : "upload_failed",
        message: tooLarge ? "Fotografia este prea mare (max 10 MB)." : "Nu am putut încărca fotografiile.",
      });
    }
    const files = Array.isArray(req.files) ? req.files : [];
    if (!files.length) return res.status(400).json({ error: "no_file", message: "Alege cel puțin o fotografie." });
    try {
      // același rând de procesare și aceeași protecție de memorie ca fotografiile de produs
      // (512 MB): o fotografie decodată odată, estimată din header înainte de decodare
      const uploaded = await heavyUploadProcessing(async (signal) => {
        const items = [];
        for (const [index, file] of files.entries()) {
          signal.throwIfAborted();
          const header = await sharp(file.buffer, { limitInputPixels: false }).metadata().catch(() => null);
          const costBytes = estimateImageProcessingBytes({ header, fileBytes: file.size });
          await ensureUploadMemory(costBytes, {
            precheck: (state) =>
              assertImageProcessable({
                header,
                costBytes,
                productMaxPixels: RECEPTION_PHOTO_MAX_PIXELS,
                heicMaxPixels: heicDecodeMaxPixels(),
                // limita pe format (GIF/AVIF etc.) o aplică oricum uploadToR2 (maxPixels) -> 422
                pixelLimit: (_header, max) => max,
                limitBytes: state.limitBytes,
              }),
          });
          // doar imagini verificate după conținut, cu limită de pixeli înainte de decodare
          items.push(
            await uploadToR2({
              file,
              folder: FAIR_PHOTO_FOLDER,
              userId: req.adminUser.id,
              index,
              policy: "image",
              maxPixels: RECEPTION_PHOTO_MAX_PIXELS,
              abortSignal: signal,
            })
          );
        }
        return items;
      });
      res.json({ ok: true, urls: uploaded.map((u) => u.url) });
    } catch (error) {
      if (error?.code === "upload_content_mismatch") {
        return res.status(415).json({ error: "invalid_image", message: "Fișierul nu este o fotografie validă." });
      }
      if (error?.code === "image_too_many_pixels" || error instanceof UploadImageRejectedError) {
        return res.status(422).json({ error: "image_too_many_pixels", message: "Fotografia are o rezoluție prea mare." });
      }
      // temporar (memorie / rând plin / peste termen): 503 + Retry-After, frontend-ul reîncearcă
      if (error instanceof UploadMemoryBusyError) {
        return sendUploadBusy(res, error.retryAfterSeconds || 10, { message: error.message, reason: "memory" });
      }
      if (error instanceof UploadBusyError || error?.code === "server_busy") {
        return sendUploadBusy(res, error.retryAfterSeconds || 5);
      }
      console.error("[adminArtfestFair] photo upload:", error?.message || error);
      res.status(500).json({ error: "upload_failed", message: "Nu am putut încărca fotografiile." });
    }
  });
});

/* ===================== Etichete (același generator ca la vendor) ===================== */

function sendPdf(res, pdf, filename) {
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${filename}"`);
  res.setHeader("Cache-Control", "no-store");
  res.end(Buffer.from(pdf));
}

// câte etichete pe linie: declared (implicit) | received | one
// "declared" | "received" | "one" | un număr de etichete (1 … 240) pentru fiecare produs
function labelCopyMode(value) {
  const mode = parseLabelCopies(value);
  if (mode === null) {
    throw new FairError(400, "invalid_copy_mode", "Alege câte etichete se imprimă pentru fiecare produs (între 1 și 240).");
  }
  return mode;
}

// „Cu fotografie produs” (?photo=1 / { photo: true }): miniatura fotografiei existente; fără ea, eticheta normală
const wantsPhoto = (value) => value === true || value === "1" || value === "true";

// formatul: standard (implicit, 70 × 37) | promo (70 × 74: creator + Artfest deasupra etichetei standard)
async function sendLabelSheet(req, res, items, mode, filename, layout = "standard", photo = false) {
  const withCopies = applyLabelCopies(items, mode);
  if (!withCopies.length) {
    throw new FairError(409, "no_received_items", "Niciun produs selectat nu are bucăți recepționate.");
  }
  const prepared = photo ? await withLabelPhotos(withCopies) : withCopies;
  const { pdf } = await renderLabelSheetPdf(await withLabelStores(prepared, { db: prisma, layout }), { layout });
  await markLabelsGenerated({ items: withCopies, userId: req.adminUser.id });
  sendPdf(res, pdf, filename);
}

// etichete FĂRĂ PREȚ (promovare, nu pentru POS): magazin participant sau Artfest.
// Doar Admin (router.use(authRequired, adminOnly)); eligibilitatea se verifică pe server.
router.get(
  "/labels/promo/participants",
  handle(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await listPromoParticipants());
  })
);

router.post(
  "/labels/promo.pdf",
  handle(async (req, res) => {
    const { pdf, line } = await renderPromoLabels({ body: req.body || {}, adminId: req.adminUser.id });
    sendPdf(res, pdf, line ? `etichete-fara-pret-${line.barcode}.pdf` : req.body?.kind === "artfest" ? "etichete-artfest.pdf" : "etichete-magazin.pdf");
  })
);

// „Adaugă și în inventar”: produs manual pentru participantul ales (fluxul existent; apoi recepție)
router.post(
  "/labels/promo/inventory-item",
  handle(async (req, res) => {
    const result = await addPromoInventoryItem({ body: req.body || {}, adminId: req.adminUser.id });
    res.status(result.duplicate ? 200 : 201).json({ ok: true, ...result });
  })
);

// ?vendorId= -> etichetele unui vendor; fără parametru -> toate etichetele târgului (A4 3 × 8)
// ?copies=declared|received|one
router.get(
  "/inventory/labels.pdf",
  handle(async (req, res) => {
    const vendorId = req.query.vendorId ? String(req.query.vendorId) : null;
    const mode = labelCopyMode(req.query.copies);
    const items = await getAdminLabelItems({ vendorId });
    await sendLabelSheet(
      req,
      res,
      items,
      mode,
      vendorId ? "etichete-vendor-targ-artfest.pdf" : "etichete-targ-artfest.pdf",
      labelLayout(req.query.layout),
      wantsPhoto(req.query.photo)
    );
  })
);

// produsele selectate în Admin -> Etichete: { ids: [...], copies? } (A4 3 × 8).
// Reimprimarea folosește codurile existente; nu se generează coduri noi.
router.post(
  "/inventory/labels.pdf",
  handle(async (req, res) => {
    const mode = labelCopyMode(req.body?.copies);
    const items = await getAdminLabelItems({ ids: Array.isArray(req.body?.ids) ? req.body.ids : [] });
    await sendLabelSheet(req, res, items, mode, "etichete-selectate-targ-artfest.pdf", labelLayout(req.body?.layout), wantsPhoto(req.body?.photo));
  })
);

router.get(
  "/inventory/:id/label.pdf",
  handle(async (req, res) => {
    const [item] = await getAdminLabelItems({ id: req.params.id });
    const layout = labelLayout(req.query.layout);
    const [prepared] = wantsPhoto(req.query.photo) ? await withLabelPhotos([item]) : [item];
    const [withStore] = await withLabelStores([prepared], { db: prisma, layout });
    const pdf = await renderSingleLabelPdf(withStore, { layout });
    await markLabelsGenerated({ items: [item], userId: req.adminUser.id });
    sendPdf(res, pdf, `eticheta-${item.barcode}.pdf`);
  })
);

// prețul final de vânzare (orice înscriere trimisă / aprobată); nu atinge prețul online sau vânzările anterioare
router.post(
  "/inventory/:id/final-price",
  handle(async (req, res) => {
    res.json({ ok: true, ...(await setFinalPrice({ id: req.params.id, body: req.body || {}, adminId: req.adminUser.id })) });
  })
);

// „Ambalare și accesorii” (per bucată de produs): doar vânzările viitoare; istoric cu autor
router.get(
  "/inventory/:id/accessories",
  handle(async (req, res) => {
    res.json(await getInventoryAccessories({ id: req.params.id }));
  })
);

router.put(
  "/inventory/:id/accessories",
  handle(async (req, res) => {
    res.json({ ok: true, ...(await setInventoryAccessories({ id: req.params.id, body: req.body || {}, adminId: req.adminUser.id })) });
  })
);

router.get(
  "/inventory/:id",
  handle(async (req, res) => {
    res.json({ item: await getAdminInventoryLine({ id: req.params.id }) });
  })
);

router.post(
  "/inventory/:id/receive",
  handle(async (req, res) => {
    const result = await receiveInventoryLine({
      id: req.params.id,
      body: req.body || {},
      idempotencyKey: req.get("Idempotency-Key"),
      adminId: req.adminUser.id,
      photoPrefix: photoPrefix(),
    });
    res.json({ ok: true, ...result });
  })
);

router.post(
  "/inventory/:id/damage",
  handle(async (req, res) => {
    const result = await markDamaged({
      id: req.params.id,
      body: req.body || {},
      idempotencyKey: req.get("Idempotency-Key"),
      adminId: req.adminUser.id,
      photoPrefix: photoPrefix(),
    });
    res.json({ ok: true, ...result });
  })
);

router.get(
  "/inventory/:id/corrections",
  handle(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await getReceptionCorrections({ id: req.params.id }));
  })
);

router.post(
  "/inventory/:id/corrections",
  handle(async (req, res) => {
    const result = await correctReception({
      id: req.params.id,
      body: req.body || {},
      idempotencyKey: req.get("Idempotency-Key"),
      adminId: req.adminUser.id,
    });
    res.json({ ok: true, ...result });
  })
);

router.post(
  "/inventory/:id/corrections/:correctionId/undo",
  handle(async (req, res) => {
    const result = await undoReceptionCorrection({
      id: req.params.id,
      correctionId: req.params.correctionId,
      body: req.body || {},
      idempotencyKey: req.get("Idempotency-Key"),
      adminId: req.adminUser.id,
    });
    res.json({ ok: true, ...result });
  })
);

router.post(
  "/inventory/:id/block",
  handle(async (req, res) => {
    res.json({ ok: true, item: await blockSale({ id: req.params.id, reason: req.body?.reason, adminId: req.adminUser.id }) });
  })
);

router.post(
  "/inventory/:id/unblock",
  handle(async (req, res) => {
    res.json({ ok: true, item: await unblockSale({ id: req.params.id, adminId: req.adminUser.id }) });
  })
);

router.post(
  "/inventory/:id/cancel",
  handle(async (req, res) => {
    await cancelSubmittedLine({
      id: req.params.id,
      actor: { type: "admin", userId: req.adminUser.id },
      reason: req.body?.reason ?? null,
      releaseOnline: req.body?.releaseOnline !== false,
    });
    res.json({ ok: true, item: await getAdminInventoryLine({ id: req.params.id }) });
  })
);

export default router;
