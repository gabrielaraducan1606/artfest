// src/routes/vendorInvoicingRoutes.js
//
// Setări -> Facturare (furnizor): programul folosit, conectarea Oblio, verificarea conexiunii, firma și seria.
// Credențialele nu se întorc niciodată. Contul SmartBill al Artfest nu e accesibil de aici.
// Montat la /api/vendor/invoicing.

import { Router } from "express";
import { prisma } from "../db.js";
import { authRequired } from "../api/auth.js";
import { requireVendor } from "./artfestFairHttp.js";
import { publicProviderList } from "../services/invoicing/providers.js";
import {
  connectOblio, disconnectProvider, invoicingRights, listOblioSeries, loadSettings, publicSettings, selectOblioCompany,
  selectProvider, verifyOblio, VendorInvoicingError,
} from "../services/invoicing/vendorInvoicing.js";

const router = Router();
router.use(authRequired, requireVendor);

const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (error) {
    if (error instanceof VendorInvoicingError) return res.status(error.status).json({ error: error.code, message: error.userMessage || undefined });
    // tabela nouă încă neaplicată (migrația 20261221160000): funcția nu e disponibilă, fără erori 500
    if (error?.code === "P2021" || error?.code === "P2022") return res.status(503).json({ error: "invoicing_settings_unavailable", message: "Setările de facturare nu sunt încă disponibile." });
    console.error("[vendor invoicing]", req.method, req.path, error?.code || error?.message);
    next(error);
  }
};

router.get(
  "/settings",
  handle(async (req, res) => {
    const [settings, rights] = await Promise.all([loadSettings(prisma, req.vendorId), invoicingRights({ db: prisma, vendorId: req.vendorId })]);
    res.json({ settings: publicSettings(settings), providers: publicProviderList(), rights });
  })
);

router.put(
  "/provider",
  handle(async (req, res) => res.json({ settings: await selectProvider({ db: prisma, vendorId: req.vendorId, provider: req.body?.provider }) }))
);

router.post(
  "/oblio/connect",
  handle(async (req, res) => {
    const { settings, companies } = await connectOblio({ db: prisma, vendorId: req.vendorId, email: req.body?.email, secret: req.body?.secret });
    res.json({ settings, companies });
  })
);

router.post("/oblio/verify", handle(async (req, res) => res.json(await verifyOblio({ db: prisma, vendorId: req.vendorId }))));

router.get(
  "/oblio/series",
  handle(async (req, res) => res.json({ series: await listOblioSeries({ db: prisma, vendorId: req.vendorId, cif: req.query.cif }) }))
);

router.put(
  "/oblio/company",
  handle(async (req, res) =>
    res.json({ settings: await selectOblioCompany({ db: prisma, vendorId: req.vendorId, cif: req.body?.cif, seriesName: req.body?.seriesName }) })
  )
);

router.post("/disconnect", handle(async (req, res) => res.json({ settings: await disconnectProvider({ db: prisma, vendorId: req.vendorId }) })));

export default router;
