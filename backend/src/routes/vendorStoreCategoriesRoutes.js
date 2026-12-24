// backend/src/routes/vendorStoreCategoriesRoutes.js
//
// Categorii individuale per magazin, pentru vânzător (montat la /api/vendors/me/store-categories).
// Doar magazinele proprii; administrarea cere abonament plătit (Pro / Business) - regula în
// services/storeCategories/storeCategoryService.js. Citirea rămâne permisă pe Basic (configurația salvată
// se vede, dar nu se poate modifica).

import { Router } from "express";
import { ownVendorChain } from "../middleware/requireOwnVendor.js";
import {
  StoreCategoryError,
  createStoreCategory,
  deleteStoreCategory,
  getProductStoreCategories,
  listStoreCategories,
  loadStoreCustomizationRights,
  reorderStoreCategories,
  setProductStoreCategories,
  storeCategoriesSupported,
  updateStoreCategory,
} from "../services/storeCategories/storeCategoryService.js";

const router = Router();
router.use(...ownVendorChain);

const handle = (run, status = 200) => async (req, res) => {
  try {
    res.status(status).json(await run(req));
  } catch (error) {
    if (error instanceof StoreCategoryError) {
      const { status: code, code: errorCode, message, ...extra } = error;
      return res.status(code).json({ error: errorCode, message, ...extra });
    }
    console.error("[STORE CATEGORIES]", { vendorId: req.vendor?.id, error: error?.message });
    return res.status(500).json({ error: "internal_error", message: "Nu am putut salva categoriile. Încearcă din nou." });
  }
};

// drepturile de personalizare (categorii + meniu): același răspuns pentru frontend ca regula din backend
router.get(
  "/access",
  handle(async (req) => ({ supported: storeCategoriesSupported(), ...(await loadStoreCustomizationRights(req.vendor.id)) }))
);

router.get("/stores/:serviceId", handle((req) => listStoreCategories({ vendorId: req.vendor.id, serviceId: req.params.serviceId })));
router.post("/stores/:serviceId", handle((req) => createStoreCategory({ vendorId: req.vendor.id, serviceId: req.params.serviceId, body: req.body || {}, uploaderId: req.authUser?.id || null }).then((item) => ({ item })), 201));
router.patch(
  "/stores/:serviceId/:categoryId",
  handle((req) => updateStoreCategory({ vendorId: req.vendor.id, serviceId: req.params.serviceId, categoryId: req.params.categoryId, body: req.body || {}, uploaderId: req.authUser?.id || null }).then((item) => ({ item })))
);
router.delete(
  "/stores/:serviceId/:categoryId",
  handle((req) => deleteStoreCategory({ vendorId: req.vendor.id, serviceId: req.params.serviceId, categoryId: req.params.categoryId }))
);
router.post("/stores/:serviceId/reorder", handle((req) => reorderStoreCategories({ vendorId: req.vendor.id, serviceId: req.params.serviceId, body: req.body || {} })));

router.get("/products/:productId", handle((req) => getProductStoreCategories({ productId: req.params.productId, actor: { vendorId: req.vendor.id } })));
router.put(
  "/products/:productId",
  handle((req) => setProductStoreCategories({ productId: req.params.productId, categoryIds: req.body?.storeCategoryIds, actor: { vendorId: req.vendor.id } }))
);

export default router;
