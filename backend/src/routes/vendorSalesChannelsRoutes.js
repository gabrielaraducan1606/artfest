// backend/src/routes/vendorSalesChannelsRoutes.js
//
// „Canale de vânzare” (Setări -> Marketplace și magazine): participarea fiecărui magazin propriu în
// marketplace. Doar furnizorul autentificat, doar propriile magazine (ownVendorChain + vendorId pe server).
// Regulile sunt în services/marketplace/marketplaceParticipation.js; ruta nu acceptă marketplaceStatus.
//
//   GET   /api/vendors/me/sales-channels                       -> magazinele + starea + procentele în vigoare
//   PATCH /api/vendors/me/sales-channels/:serviceId  { participate: boolean }

import { Router } from "express";
import { ownVendorChain } from "../middleware/requireOwnVendor.js";
import {
  MarketplaceParticipationError,
  listSalesChannels,
  setMarketplaceParticipation,
} from "../services/marketplace/marketplaceParticipation.js";

const router = Router();
router.use((_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});
router.use(...ownVendorChain);

const fail = (res, error) => {
  if (error instanceof MarketplaceParticipationError) {
    return res.status(error.status).json({ error: error.code, message: error.message, ...(error.details || {}) });
  }
  console.error("[SALES CHANNELS]", error?.code || "", error?.message || error);
  return res.status(500).json({ error: "sales_channels_failed", message: "A apărut o eroare. Încearcă din nou." });
};

router.get("/", async (req, res) => {
  try {
    res.json(await listSalesChannels({ vendorId: req.vendor.id }));
  } catch (error) {
    fail(res, error);
  }
});

router.patch("/:serviceId", async (req, res) => {
  try {
    // DOAR alegerea furnizorului; orice alt câmp (ex. marketplaceStatus) e ignorat
    const participate = req.body?.participate;
    const result = await setMarketplaceParticipation({
      vendorId: req.vendor.id,
      userId: req.authUser?.id || req.user?.sub || null,
      serviceId: req.params.serviceId,
      participate,
    });
    res.json({ ok: true, ...result, ...(await listSalesChannels({ vendorId: req.vendor.id })) });
  } catch (error) {
    fail(res, error);
  }
});

export default router;
