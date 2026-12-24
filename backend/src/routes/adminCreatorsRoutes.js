// backend/src/routes/adminCreatorsRoutes.js
//
// Admin -> Artfest Creators (etapa 1a): moderarea profilurilor. Montat pe
// /api/admin/creators. Disponibil permanent, doar pentru admini.
//
//   GET  /options                                   etichetele (nișe, platforme, tipuri de conținut)
//   GET  /profiles?status=&q=&suspended=1&page=     listă paginată
//   GET  /pending-count                             { pending } - profilurile PENDING (contor)
//   GET  /profiles/:id                              detaliu: versiunea publicată vs. cea trimisă,
//                                                   oferte, istoric (cu statusul emailurilor)
//   POST /profiles/:id/approve                      PENDING -> APPROVED (publică versiunea trimisă)
//   POST /profiles/:id/request-changes { reason }   -> CHANGES_REQUESTED (mesaj pentru influencer)
//   POST /profiles/:id/reject          { reason }   PENDING, niciodată publicat -> REJECTED
//   POST /profiles/:id/suspend         { reason }   ascunde profilul publicat
//   POST /profiles/:id/unsuspend
//   POST /profiles/:id/offers/:offerId/deactivate { reason }
//   GET  /offers?page=                              coada ofertelor de verificat (PENDING, nedezactivate)
//   POST /profiles/:id/offers/:offerId/approve          { expectedVersion }
//   POST /profiles/:id/offers/:offerId/request-changes  { expectedVersion, reason }
//   POST /profiles/:id/offers/:offerId/reject           { expectedVersion, reason } (doar niciodată aprobate)
//   Vânzătorii văd doar versiunea APROBATĂ a unei oferte; expectedVersion = versiunea
//   văzută de Admin (o versiune trimisă între timp => 409, fără aprobare „pe nevăzute”).
//
// Fiecare acțiune = eveniment în istoric (cine, când, motiv). Aprobarea NU
// schimbă nimic din programul de afiliere (status, comision, perioadă).

import { Router } from "express";

import { prisma } from "../db.js";
import { authRequired } from "../api/auth.js";
import {
  adminDeactivateOffer,
  adminGetProfile,
  adminListOfferQueue,
  adminListProfiles,
  adminModerate,
  adminModerateOffer,
  adminPendingCount,
  adminPendingOffersCount,
} from "../services/creators/creatorProfileService.js";
import { catalogCategoryOptions, sendCreatorError } from "./creatorRoutes.js";
import { getCollaboration, listCollaborations, resolveCollaborationIssue, transitionCollaboration } from "../services/creators/creatorCollaborationService.js";
import { creatorOptions } from "../config/creators.js";

const router = Router();

function adminOnly(req, res, next) {
  if (!req.user?.sub) return res.status(401).json({ error: "unauthorized" });
  prisma.user
    .findUnique({ where: { id: req.user.sub }, select: { id: true, role: true, status: true } })
    .then((user) => {
      if (!user) return res.status(401).json({ error: "user_not_found" });
      if (user.role !== "ADMIN") return res.status(403).json({ error: "forbidden" });
      req.adminUser = user;
      next();
    })
    .catch((error) => {
      console.error("[adminCreators] adminOnly:", error?.message || error);
      res.status(500).json({ error: "auth_check_failed" });
    });
}

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    sendCreatorError(res, error, "adminCreators");
  }
};

router.use(authRequired, adminOnly);

// etichetele (nișe, platforme, tipuri de conținut) - aceeași sursă ca la influencer
router.get("/options", (_req, res) => res.json({ ...creatorOptions(), ...catalogCategoryOptions() }));

// contorul „de verificat” (meniul Admin + subtabul Creators): profiluri PENDING + oferte PENDING
router.get(
  "/pending-count",
  handle(async (_req, res) => {
    const [profiles, offers] = await Promise.all([adminPendingCount(), adminPendingOffersCount()]);
    res.json({ pending: profiles + offers, profiles, offers });
  })
);

router.get(
  "/offers",
  handle(async (req, res) => {
    res.json(await adminListOfferQueue({ page: req.query.page }));
  })
);

router.get(
  "/profiles",
  handle(async (req, res) => {
    res.json(
      await adminListProfiles({
        status: req.query.status ? String(req.query.status) : null,
        q: req.query.q ? String(req.query.q).slice(0, 80) : "",
        suspended: req.query.suspended === "1" ? true : null,
        page: req.query.page,
      })
    );
  })
);

router.get(
  "/profiles/:id",
  handle(async (req, res) => {
    res.json(await adminGetProfile({ id: req.params.id }));
  })
);

const ACTIONS = { approve: "approve", "request-changes": "request_changes", reject: "reject", suspend: "suspend", unsuspend: "unsuspend" };

// Express 5: fără regex în cale -> acțiunea se validează aici (necunoscută = 404)
router.post(
  "/profiles/:id/:action",
  handle(async (req, res) => {
    if (!Object.hasOwn(ACTIONS, req.params.action)) return res.status(404).json({ error: "not_found" });
    const result = await adminModerate({
      id: req.params.id,
      action: ACTIONS[req.params.action],
      adminId: req.adminUser.id,
      reason: req.body?.reason ?? null,
    });
    res.json({ ok: true, ...result });
  })
);

router.post(
  "/profiles/:id/offers/:offerId/deactivate",
  handle(async (req, res) => {
    const result = await adminDeactivateOffer({
      profileId: req.params.id,
      offerId: req.params.offerId,
      adminId: req.adminUser.id,
      reason: req.body?.reason ?? null,
    });
    res.json({ ok: true, ...result });
  })
);

const OFFER_ACTIONS = { approve: "approve", "request-changes": "request_changes", reject: "reject" };

// după ruta „deactivate” (definită mai sus, are prioritate)
router.post(
  "/profiles/:id/offers/:offerId/:action",
  handle(async (req, res) => {
    if (!Object.hasOwn(OFFER_ACTIONS, req.params.action)) return res.status(404).json({ error: "not_found" });
    const result = await adminModerateOffer({
      profileId: req.params.id,
      offerId: req.params.offerId,
      action: OFFER_ACTIONS[req.params.action],
      adminId: req.adminUser.id,
      reason: req.body?.reason ?? null,
      expectedVersion: req.body?.expectedVersion,
    });
    res.json({ ok: true, ...result });
  })
);

/* ---------------- Creators 2a: colaborări (doar vizualizare + anulare cu motiv) ---------------- */

router.get(
  "/collaborations",
  handle(async (req, res) => {
    res.json(await listCollaborations({ userId: req.user.sub, role: "ADMIN", query: req.query || {} }));
  })
);

router.get(
  "/collaborations/:id",
  handle(async (req, res) => {
    res.json({ collaboration: await getCollaboration({ userId: req.user.sub, role: "ADMIN", id: req.params.id }) });
  })
);

router.post(
  "/collaborations/:id/cancel",
  handle(async (req, res) => {
    res.json({
      collaboration: await transitionCollaboration({ userId: req.user.sub, role: "ADMIN", id: req.params.id, action: "cancel", body: req.body || {} }),
    });
  })
);

// problemă raportată de o parte: Adminul o închide cu un răspuns (fără penalizări automate)
router.post(
  "/collaborations/:id/issues/:issueId/resolve",
  handle(async (req, res) => {
    res.json({
      collaboration: await resolveCollaborationIssue({ userId: req.user.sub, id: req.params.id, issueId: req.params.issueId, body: req.body || {} }),
    });
  })
);

export default router;
