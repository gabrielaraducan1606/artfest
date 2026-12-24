// backend/src/routes/vendorCreatorCollaborationsRoutes.js
//
// Artfest Creators 2a - colaborările vânzătorului cu influencerii (în schimbul produselor).
// Montat pe /api/vendor/creator-collaborations.
//
//   GET  /options              formate, platforme, statusuri, limite, reguli
//   GET  /products?q&page      produsele publice ale magazinelor proprii (selector)
//   GET  /?status&page         cererile trimise (paginare + filtru pe server)
//   GET  /:id                  detaliu + istoric
//   POST /                     cerere nouă (requestKey => idempotent; 201 nouă / 200 duplicat)
//   POST /:id/messages         clarificare (nu schimbă statusul)
//   POST /:id/issues           raportează o problemă Adminului (requestKey => idempotent)
//   POST /:id/start | request-revision | complete | cancel   { expectedVersion, reason? }
//
// Acces: magazin activ (vendorAccessRequired) + verificare în serviciu (Adminul fără magazin
// nu poate trimite cereri; detaliile doar pentru colaborările magazinului propriu).
// Fără comenzi, plăți, AWB sau comision.

import { Router } from "express";

import { authRequired, enforceTokenVersion } from "../api/auth.js";
import { vendorAccessRequired } from "../middleware/vendorAccessRequired.js";
import {
  collaborationOptions,
  createCollaboration,
  getCollaboration,
  listCollaborations,
  listVendorProductsForCollab,
  postCollaborationMessage,
  reportCollaborationIssue,
  transitionCollaboration,
} from "../services/creators/creatorCollaborationService.js";
import { sendCreatorError } from "./creatorRoutes.js";

const router = Router();
const VENDOR_ACTIONS = new Set(["start", "request-revision", "complete", "cancel"]);

const handle = (fn) => async (req, res) => {
  try {
    res.set("Cache-Control", "private, no-store");
    await fn(req, res);
  } catch (error) {
    sendCreatorError(res, error, "vendor-creator-collaborations");
  }
};

router.use(authRequired, enforceTokenVersion, vendorAccessRequired);

router.get("/options", handle(async (_req, res) => res.json(collaborationOptions())));

router.get(
  "/products",
  handle(async (req, res) => {
    res.json(await listVendorProductsForCollab({ userId: req.user.sub, query: req.query || {} }));
  })
);

router.get(
  "/",
  handle(async (req, res) => {
    res.json(await listCollaborations({ userId: req.user.sub, role: "VENDOR", query: req.query || {} }));
  })
);

router.get(
  "/:id",
  handle(async (req, res) => {
    res.json({ collaboration: await getCollaboration({ userId: req.user.sub, role: "VENDOR", id: req.params.id }) });
  })
);

router.post(
  "/",
  handle(async (req, res) => {
    const { duplicate, collaboration } = await createCollaboration({ userId: req.user.sub, body: req.body || {} });
    res.status(duplicate ? 200 : 201).json({ collaboration, duplicate });
  })
);

router.post(
  "/:id/messages",
  handle(async (req, res) => {
    res.json({ collaboration: await postCollaborationMessage({ userId: req.user.sub, role: "VENDOR", id: req.params.id, body: req.body || {} }) });
  })
);

router.post(
  "/:id/issues",
  handle(async (req, res) => {
    const { duplicate, collaboration } = await reportCollaborationIssue({ userId: req.user.sub, role: "VENDOR", id: req.params.id, body: req.body || {} });
    res.status(duplicate ? 200 : 201).json({ collaboration, duplicate });
  })
);

router.post(
  "/:id/:action",
  handle(async (req, res) => {
    if (!VENDOR_ACTIONS.has(req.params.action)) return res.status(404).json({ error: "unknown_action", message: "Acțiune necunoscută." });
    res.json({
      collaboration: await transitionCollaboration({ userId: req.user.sub, role: "VENDOR", id: req.params.id, action: req.params.action, body: req.body || {} }),
    });
  })
);

export default router;
