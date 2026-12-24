// backend/src/routes/creatorCollaborationRoutes.js
//
// Artfest Creators 2a - cererile de colaborare primite de influencer.
// Montat pe /api/creator/collaborations (doar conturi INFLUENCER active, cu profil Creators).
//
//   GET  /options | GET /?status&page | GET /:id
//   POST /:id/messages                       clarificare (nu acceptă automat)
//   POST /:id/issues                         raportează o problemă Adminului
//   POST /:id/accept | reject | submit-content | cancel   { expectedVersion, reason?, contentUrl? ... }
//
// Acceptarea și dovada promovării = activitate publică nouă => aceleași gate-uri ca la
// trimiterea profilului (acordul de influencer curent + conformitate, dacă e activă).
// Fără adrese de livrare / date private ale vânzătorului.

import { Router } from "express";

import { authRequired, enforceTokenVersion } from "../api/auth.js";
import { enforceInfluencerComplianceGate } from "../middleware/enforceInfluencerComplianceGate.js";
import { enforceInfluencerTermsGate } from "../middleware/enforceInfluencerTermsGate.js";
import {
  collaborationOptions,
  getCollaboration,
  listCollaborations,
  postCollaborationMessage,
  reportCollaborationIssue,
  transitionCollaboration,
} from "../services/creators/creatorCollaborationService.js";
import { sendCreatorError } from "./creatorRoutes.js";

const router = Router();
const GATED = new Set(["accept", "submit-content"]);
const INFLUENCER_ACTIONS = new Set(["accept", "reject", "submit-content", "cancel"]);

const handle = (fn) => async (req, res) => {
  try {
    res.set("Cache-Control", "private, no-store");
    await fn(req, res);
  } catch (error) {
    sendCreatorError(res, error, "creator-collaborations");
  }
};

router.use(authRequired, enforceTokenVersion);

router.get("/options", handle(async (_req, res) => res.json(collaborationOptions())));

router.get(
  "/",
  handle(async (req, res) => {
    res.json(await listCollaborations({ userId: req.user.sub, role: "INFLUENCER", query: req.query || {} }));
  })
);

router.get(
  "/:id",
  handle(async (req, res) => {
    res.json({ collaboration: await getCollaboration({ userId: req.user.sub, role: "INFLUENCER", id: req.params.id }) });
  })
);

router.post(
  "/:id/messages",
  handle(async (req, res) => {
    res.json({ collaboration: await postCollaborationMessage({ userId: req.user.sub, role: "INFLUENCER", id: req.params.id, body: req.body || {} }) });
  })
);

router.post(
  "/:id/issues",
  handle(async (req, res) => {
    const { duplicate, collaboration } = await reportCollaborationIssue({ userId: req.user.sub, role: "INFLUENCER", id: req.params.id, body: req.body || {} });
    res.status(duplicate ? 200 : 201).json({ collaboration, duplicate });
  })
);

const gateFor = (gate) => (req, res, next) => (GATED.has(req.params.action) ? gate(req, res, next) : next());

router.post(
  "/:id/:action",
  (req, res, next) => (INFLUENCER_ACTIONS.has(req.params.action) ? next() : res.status(404).json({ error: "unknown_action", message: "Acțiune necunoscută." })),
  gateFor(enforceInfluencerTermsGate),
  gateFor(enforceInfluencerComplianceGate),
  handle(async (req, res) => {
    res.json({
      collaboration: await transitionCollaboration({ userId: req.user.sub, role: "INFLUENCER", id: req.params.id, action: req.params.action, body: req.body || {} }),
    });
  })
);

export default router;
