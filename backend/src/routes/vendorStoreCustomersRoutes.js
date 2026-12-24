// backend/src/routes/vendorStoreCustomersRoutes.js
//
// „Clienții mei” (/api/vendors/me/store-customers): clienții cu cont ai magazinelor independente ale vânzătorului
// autentificat. Doar citire, doar VENDOR. Logica: services/storefrontAccounts/vendorStoreCustomers.js.
import { Router } from "express";
import { prisma } from "../db.js";
import { authRequired, enforceTokenVersion, requireRole } from "../api/auth.js";
import { StoreCustomersError, createVendorStoreCustomers } from "../services/storefrontAccounts/vendorStoreCustomers.js";

export function createVendorStoreCustomersRouter({ db = prisma, service = createVendorStoreCustomers({ db }) } = {}) {
  const router = Router();
  router.use(authRequired, enforceTokenVersion, requireRole("VENDOR"));

  async function vendorIdOf(req) {
    const v = await db.vendor.findUnique({ where: { userId: req.user.sub }, select: { id: true } });
    if (!v) throw new StoreCustomersError(404, "vendor_not_found", "Contul de vânzător nu a fost găsit.");
    return v.id;
  }

  const handle = (fn) => async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      res.json({ ok: true, ...(await fn(req, await vendorIdOf(req))) });
    } catch (error) {
      if (error instanceof StoreCustomersError) return res.status(error.status).json({ ok: false, error: error.code, message: error.message });
      if (error?.code === "P2021" || error?.code === "P2022") return res.status(404).json({ ok: false, error: "not_found" });
      console.error("[store customers]", error?.code || error?.message);
      res.status(500).json({ ok: false, error: "server_error" });
    }
  };

  router.get("/", handle((req, vendorId) => service.list(vendorId, { serviceId: req.query.storeId || null, q: req.query.q || "", page: req.query.page, pageSize: req.query.pageSize })));
  router.get("/:customerId", handle((req, vendorId) => service.detail(vendorId, req.params.customerId)));
  return router;
}

export default createVendorStoreCustomersRouter();
