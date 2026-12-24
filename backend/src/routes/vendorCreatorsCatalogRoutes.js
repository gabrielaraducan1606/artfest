// backend/src/routes/vendorCreatorsCatalogRoutes.js
//
// Artfest Creators, etapa 1b - catalogul influencerilor pentru vânzători.
// Montat pe /api/vendor/creators. Doar citire.
//
//   GET /options          nișe, platforme, categorii (+ grupe), tipuri de colaborare, sortări
//   GET /                 listă filtrată + paginată pe server (q, niche, category, platform,
//                         collab, budgetMax, sort, page, pageSize)
//   GET /:slug            pagina publică (pentru vânzători) a unui profil aprobat și disponibil
//
// Acces: utilizator autentificat cu magazin ACTIV (vendorAccessRequired; Adminul trece).
// Separat de programul de afiliere: nu citește și nu scrie comisioane, coduri, colecții.

import { Router } from "express";

import { authRequired, enforceTokenVersion } from "../api/auth.js";
import { vendorAccessRequired } from "../middleware/vendorAccessRequired.js";
import { catalogOptions, getCatalogProfile, listCatalog } from "../services/creators/creatorCatalogService.js";
import { sendCreatorError } from "./creatorRoutes.js";

const router = Router();

const handle = (fn) => async (req, res) => {
  try {
    // date de catalog per utilizator autentificat: fără cache partajat
    res.set("Cache-Control", "private, no-store");
    await fn(req, res);
  } catch (error) {
    sendCreatorError(res, error, "vendor-creators-catalog");
  }
};

router.use(authRequired, enforceTokenVersion, vendorAccessRequired);

router.get(
  "/options",
  handle(async (_req, res) => {
    res.json(catalogOptions());
  })
);

router.get(
  "/",
  handle(async (req, res) => {
    res.json(await listCatalog({ query: req.query || {} }));
  })
);

router.get(
  "/:slug",
  handle(async (req, res) => {
    res.json({ profile: await getCatalogProfile({ slug: req.params.slug }) });
  })
);

export default router;
