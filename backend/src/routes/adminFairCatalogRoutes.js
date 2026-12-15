// backend/src/routes/adminFairCatalogRoutes.js
//
// Admin: catalogul public al târgului + rezervările online. Doar rolul ADMIN (verificat în DB, ca
// rutele existente ale târgului). Datele personale ale clienților sunt accesibile doar aici.

import { Router } from "express";
import { prisma } from "../db.js";
import { authRequired } from "../api/auth.js";
import { handleCatalog } from "./publicFairCatalogRoutes.js";
import {
  acceptSuggestions,
  assignCategories,
  catalogQr,
  createCategory,
  createPackaging,
  createPromo,
  getCatalogAdmin,
  getItemPresentation,
  listCatalogItems,
  listCategories,
  listPackaging,
  listPromos,
  previewCatalog,
  previewPromo,
  recordVendorConsent,
  reorderCategories,
  setItemFlags,
  setItemsVisibility,
  setPromoStatus,
  setPromosApproval,
  updateCatalogSettings,
  updateCategory,
  updateItemPresentation,
  updatePackaging,
  updatePromo,
} from "../services/fairCatalogAdminService.js";
import {
  anonymizeReservations,
  cancelReservation,
  checkoutReservation,
  confirmReservation,
  getReservation,
  listReservations,
  markCustomerNotified,
  markReady,
  previewCheckout,
  reconcileReservation,
  rejectReservation,
  releaseReservationItem,
  setAdminNotes,
  setDeadline,
  updateReservation,
  previewReservationUpdate,
} from "../services/fairReservationService.js";
import { loadCatalogData, publicItemDetail, buildPublicCatalog } from "../services/fairCatalogService.js";
import { acceptAiSuggestions, classifyItems, estimateClassification, getAiStatus, rejectAiSuggestions, setAiSwitch } from "../services/fairCatalogAiService.js";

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
      console.error("[adminFairCatalog] adminOnly error:", error?.message || error);
      res.status(500).json({ error: "auth_check_failed" });
    });
}

const router = Router();
const h = (fn) => handleCatalog(fn, "adminFairCatalog");
const adminId = (req) => req.adminUser?.id || req.user?.sub || null;

router.use(authRequired, adminOnly);
router.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

/* ---------- catalog ---------- */
router.get("/settings", h(async (req, res) => res.json(await getCatalogAdmin({ adminId: adminId(req) }))));
router.put("/settings", h(async (req, res) => res.json(await updateCatalogSettings({ body: req.body || {}, adminId: adminId(req) }))));
router.get("/preview", h(async (_req, res) => res.json(await previewCatalog())));
router.get(
  "/preview/items/:id",
  h(async (req, res) => {
    const data = await loadCatalogData({ scope: "public" });
    const item = publicItemDetail({ data, catalog: data ? buildPublicCatalog(data) : null }, String(req.params.id || ""));
    if (!item) return res.status(404).json({ error: "not_found", message: "Produsul nu este vizibil în catalog." });
    return res.json({ item });
  })
);
router.get(
  "/qr",
  h(async (req, res) => {
    const format = req.query.format === "png" ? "png" : "svg";
    const qr = await catalogQr({ format });
    res.set("Content-Type", qr.type);
    if (req.query.download === "1") res.set("Content-Disposition", `attachment; filename="artfest-cadou-qr.${format}"`);
    return res.send(qr.body);
  })
);

router.get("/categories", h(async (_req, res) => res.json(await listCategories({}))));
router.post("/categories", h(async (req, res) => res.status(201).json(await createCategory({ body: req.body || {} }))));
router.patch("/categories/:id", h(async (req, res) => res.json(await updateCategory({ id: req.params.id, body: req.body || {} }))));
router.post("/categories/reorder", h(async (req, res) => res.json(await reorderCategories({ body: req.body || {} }))));

router.get(
  "/items",
  h(async (req, res) => res.json(await listCatalogItems({ filter: String(req.query.filter || "all"), q: String(req.query.q || ""), vendor: String(req.query.vendor || "") })))
);
router.post("/items/categories", h(async (req, res) => res.json(await assignCategories({ body: req.body || {}, adminId: adminId(req) }))));
// vizibilitate publică în bloc (selecție sau toate produsele unui vânzător); nu atinge stocul / POS-ul
router.post("/items/visibility", h(async (req, res) => res.json(await setItemsVisibility({ body: req.body || {}, adminId: adminId(req) }))));
router.post("/items/suggestions/accept", h(async (req, res) => res.json(await acceptSuggestions({ body: req.body || {}, adminId: adminId(req) }))));
// sugestii AI: loturi mici pornite din interfață (oprire = nu se mai trimite lotul următor)
router.get("/items/ai/status", h(async (_req, res) => res.json(await getAiStatus({}))));
// comutatorul AI din Admin (doar Admin, efect imediat; cheia OpenAI rămâne doar pe server)
router.put("/items/ai/switch", h(async (req, res) => res.json(await setAiSwitch({ body: req.body || {}, adminId: adminId(req) }))));
router.post("/items/ai/estimate", h(async (req, res) => res.json(await estimateClassification({ body: req.body || {} }))));
router.post("/items/ai/classify", h(async (req, res) => res.json(await classifyItems({ body: req.body || {}, adminId: adminId(req) }))));
router.post("/items/ai/accept", h(async (req, res) => res.json(await acceptAiSuggestions({ body: req.body || {}, adminId: adminId(req) }))));
router.post("/items/ai/reject", h(async (req, res) => res.json(await rejectAiSuggestions({ body: req.body || {}, adminId: adminId(req) }))));
// editorul de prezentare: DOAR denumire / descriere / fotografii din catalog (nu inventarul / marketplace)
router.get("/items/:id/presentation", h(async (req, res) => res.json(await getItemPresentation({ id: req.params.id }))));
router.put("/items/:id/presentation", h(async (req, res) => res.json(await updateItemPresentation({ id: req.params.id, body: req.body || {}, adminId: adminId(req) }))));
router.patch("/items/:id", h(async (req, res) => res.json(await setItemFlags({ id: req.params.id, body: req.body || {}, adminId: adminId(req) }))));

router.get("/packaging", h(async (_req, res) => res.json(await listPackaging({}))));
router.post("/packaging", h(async (req, res) => res.status(201).json(await createPackaging({ body: req.body || {}, adminId: adminId(req) }))));
router.patch("/packaging/:id", h(async (req, res) => res.json(await updatePackaging({ id: req.params.id, body: req.body || {}, adminId: adminId(req) }))));

router.get("/promos", h(async (_req, res) => res.json(await listPromos({}))));
router.post("/promos/approval", h(async (req, res) => res.json(await setPromosApproval({ body: req.body || {}, adminId: adminId(req) }))));
router.post("/promos", h(async (req, res) => res.status(201).json(await createPromo({ body: req.body || {}, adminId: adminId(req) }))));
router.patch("/promos/:id", h(async (req, res) => res.json(await updatePromo({ id: req.params.id, body: req.body || {} }))));
router.get("/promos/:id/preview", h(async (req, res) => res.json(await previewPromo({ id: req.params.id }))));
router.post("/promos/:id/consents", h(async (req, res) => res.json(await recordVendorConsent({ id: req.params.id, body: req.body || {}, adminId: adminId(req) }))));
router.post("/promos/:id/status", h(async (req, res) => res.json(await setPromoStatus({ id: req.params.id, body: req.body || {}, adminId: adminId(req) }))));

/* ---------- rezervări ---------- */
router.get(
  "/reservations",
  h(async (req, res) => res.json(await listReservations({ filter: String(req.query.filter || "all"), q: String(req.query.q || "") })))
);
router.post("/reservations/anonymize", h(async (req, res) => res.json(await anonymizeReservations({ apply: req.body?.apply === true }))));
router.get("/reservations/:id", h(async (req, res) => res.json(await getReservation({ id: req.params.id }))));
router.post("/reservations/:id/confirm", h(async (req, res) => res.json(await confirmReservation({ id: req.params.id, body: req.body || {}, adminId: adminId(req) }))));
router.post("/reservations/:id/reject", h(async (req, res) => res.json(await rejectReservation({ id: req.params.id, body: req.body || {}, adminId: adminId(req) }))));
router.post("/reservations/:id/cancel", h(async (req, res) => res.json(await cancelReservation({ id: req.params.id, body: req.body || {}, adminId: adminId(req) }))));
router.post("/reservations/:id/ready", h(async (req, res) => res.json(await markReady({ id: req.params.id, adminId: adminId(req) }))));
router.post("/reservations/:id/deadline", h(async (req, res) => res.json(await setDeadline({ id: req.params.id, body: req.body || {}, adminId: adminId(req) }))));
router.post("/reservations/:id/notified", h(async (req, res) => res.json(await markCustomerNotified({ id: req.params.id, adminId: adminId(req) }))));
router.post("/reservations/:id/notes", h(async (req, res) => res.json(await setAdminNotes({ id: req.params.id, body: req.body || {}, adminId: adminId(req) }))));
router.post("/reservations/:id/update/preview", h(async (req, res) => res.json(await previewReservationUpdate({ id: req.params.id, body: req.body || {} }))));
router.patch("/reservations/:id", h(async (req, res) => res.json(await updateReservation({ id: req.params.id, body: req.body || {}, adminId: adminId(req) }))));
router.post("/reservations/:id/checkout/preview", h(async (req, res) => res.json(await previewCheckout({ id: req.params.id, body: req.body || {} }))));
router.post("/reservations/:id/checkout", h(async (req, res) => res.json(await checkoutReservation({ id: req.params.id, body: req.body || {}, adminId: adminId(req) }))));
// eliberarea explicită (din POS) a unui produs rezervat online, pentru a-l vinde altui client
router.post("/reservations/:id/release", h(async (req, res) => res.json(await releaseReservationItem({ id: req.params.id, body: req.body || {}, adminId: adminId(req) }))));
router.post("/reservations/:id/reconcile", h(async (req, res) => res.json(await reconcileReservation({ id: req.params.id, adminId: adminId(req) }))));

export default router;
