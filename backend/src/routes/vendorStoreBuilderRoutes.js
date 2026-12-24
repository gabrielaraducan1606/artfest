// backend/src/routes/vendorStoreBuilderRoutes.js
//
// Store Builder, panoul vânzătorului: /api/vendors/me/store-builder
// Doar vânzătorul proprietar (ownVendorChain). Regulile sunt în services/storeBuilder/independentStoreService.js.

import { Router } from "express";
import { ownVendorChain } from "../middleware/requireOwnVendor.js";
import { storeBuilderConfig } from "../config/storeBuilder.js";
import {
  StoreBuilderError,
  createStore,
  getStore,
  getStorePreview,
  listStores,
  publishDraft,
  saveDraft,
  unpublishStore,
} from "../services/storeBuilder/independentStoreService.js";
import { ownPublicSite, previewStorefront } from "../services/storefront/storefrontSite.js";
import { cartResponse, productResponse, productsResponse, siteResponse } from "../services/storefront/storefrontResponses.js";
import { StorefrontCheckoutError, storefrontCheckoutQuote } from "../services/storefront/storefrontCheckout.js";
import { StorefrontCartError } from "../services/storefront/storefrontCart.js";

const router = Router();

router.use((_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  // ciornele nu se indexează (pagina de previzualizare are și meta robots)
  res.set("X-Robots-Tag", "noindex, nofollow");
  if (storeBuilderConfig().enabled) return next();
  return res.status(404).json({ error: "store_builder_disabled", message: "Funcția nu este disponibilă." });
});
router.use(...ownVendorChain);

const handle = (run, status = () => 200) => async (req, res) => {
  try {
    const result = await run({ vendorId: req.vendor.id, serviceId: req.params.serviceId }, req);
    res.status(status(result)).json(result);
  } catch (error) {
    if (error instanceof StoreBuilderError || error instanceof StorefrontCartError || error instanceof StorefrontCheckoutError) {
      return res.status(error.status).json({ error: error.code, message: error.message, ...error.extra });
    }
    console.error("[STORE BUILDER]", { vendorId: req.vendor.id, code: error?.code, error: error?.message });
    return res.status(500).json({ error: "store_builder_failed", message: "A apărut o eroare. Încearcă din nou." });
  }
};

router.get("/", handle(({ vendorId }) => listStores({ vendorId })));
router.get("/:serviceId", handle((ids) => getStore(ids)));
// previzualizare privată (separată de publicare): produsele propriului magazin, indiferent de marketplaceStatus
router.get("/:serviceId/preview", handle((ids, req) => getStorePreview({ ...ids, categoryId: req.query.category })));
// previzualizarea COMPLETĂ a site-ului (ciorna salvată), fără domeniu: același catalog ca magazinul public
const draftSite = (ids) => previewStorefront(ids);
// domeniul prin care magazinul e public acum (pentru „Accesează site-ul public”); null = încă nepublic
router.get("/:serviceId/public-site", handle(async (ids) => ({ publicSite: await ownPublicSite(ids) })));
router.get(
  "/:serviceId/site",
  handle(async (ids) => {
    const ctx = await draftSite(ids);
    return { preview: true, draft: ctx.draft, ...(await siteResponse(ctx)) };
  })
);
router.get(
  "/:serviceId/site/products",
  handle(async (ids, req) => {
    const result = await productsResponse(await draftSite(ids), req.query);
    if (result.notFound) throw new StoreBuilderError(404, "not_found", "Pagina nu există.");
    return result;
  })
);
router.get(
  "/:serviceId/site/products/:productId",
  handle(async (ids, req) => {
    const product = await productResponse(await draftSite(ids), req.params.productId);
    if (!product) throw new StoreBuilderError(404, "not_found", "Produsul nu există sau nu este disponibil.");
    return { product };
  })
);
// coșul de PREVIZUALIZARE (al proprietarului, separat de coșul clienților): aceeași validare, nicio comandă,
// nicio rezervare de stoc; merge pe orice plan (Basic vede cum funcționează, fără să poată primi comenzi)
router.post(
  "/:serviceId/site/cart",
  handle(async (ids, req) => cartResponse(await draftSite(ids), req.body, { preview: true }))
);
// checkout-ul de PREVIZUALIZARE: sumarul (coș, transport, plăți, documente), fără plasare de comenzi
router.post(
  "/:serviceId/site/checkout/quote",
  handle(async (ids, req) => {
    const ctx = await draftSite(ids);
    return storefrontCheckoutQuote({ serviceId: ctx.service.id, body: req.body || {}, preview: true });
  })
);
router.post(
  "/:serviceId",
  handle((ids, req) => createStore({ ...ids, templateKey: req.body?.templateKey }), (r) => (r.created ? 201 : 200))
);
router.put(
  "/:serviceId/draft",
  handle((ids, req) => saveDraft({ ...ids, revision: req.body?.revision, config: req.body?.config }))
);
router.post(
  "/:serviceId/publish",
  handle((ids, req) => publishDraft({ ...ids, revision: req.body?.revision, userId: req.authUser.id }))
);
router.post("/:serviceId/unpublish", handle((ids) => unpublishStore(ids)));

export default router;
