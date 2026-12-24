// backend/src/routes/storefrontRoutes.js
//
// Public, magazinele independente (domeniu propriu):
//   GET /api/storefront/site?host=<domeniu>                 -> magazinul publicat pe acel domeniu
//   GET /api/storefront/products?host=&categorie=&colectie=&tip=&pagina=&sort=
//   GET /api/storefront/products/:productId?host=
//   POST /api/storefront/cart?host=   { lines } -> coșul validat (prețuri, stoc, variante); nu scrie nimic
//   POST /api/storefront/checkout/quote?host=  -> coșul revalidat + transport + plăți eligibile + documente
//   POST /api/storefront/checkout/place?host=  -> comanda fără cont (canal OWN_STORE), regula din config/storefrontCheckout.js
//   GET  /api/storefront/orders/:orderId?host= (header X-Order-Token) -> confirmarea comenzii, doar pentru acest magazin
//   POST /api/storefront/orders/:orderId/pay?host= (header X-Order-Token) -> reluarea plății cu cardul (sesiune Stripe nouă)
// Folosit de aplicația Storefront (proiect Vercel comun în producție, rewrite /api/* -> backend, deci aceeași
// origine pentru browser). Întoarce DOAR versiunea publicată, numai pentru domenii conectate + aprobate +
// neexpirate; orice alt host = 404 „unknown” (nu se afișează niciodată magazinul altui furnizor).
// Domeniile simulate (local / DEV) nu sunt servite în producție (domainService.resolveStoreByHost).
// Cache-ul e pe URL (host în query) => separat pentru fiecare domeniu.

import { Router } from "express";
import { storefrontPageSeo, storefrontRobots, storefrontSitemap } from "../services/storefront/storefrontSeo.js";
import { authorizeStorefrontOrder } from "../services/storefront/storefrontCheckout.js";
import { findClientInvoice, sendClientInvoicePdf } from "../services/vendorClientInvoices.js";
import { invoiceDocumentBuffer } from "../services/invoicing/vendorInvoicing.js";
import { renderInvoiceHtml } from "../lib/invoiceHtmlTemplate.js";
import { htmlToPdfBuffer } from "../lib/htmlToPdf.js";
import { publicStorefront } from "../services/storefront/storefrontSite.js";
import { cartResponse, productResponse, productsResponse, siteResponse } from "../services/storefront/storefrontResponses.js";
import { StorefrontCartError } from "../services/storefront/storefrontCart.js";
import {
  StorefrontCheckoutError,
  getStorefrontOrder,
  startStorefrontPayment,
  placeStorefrontOrder,
  storefrontCheckoutQuote,
} from "../services/storefront/storefrontCheckout.js";
import { createIpModeLimiter } from "../middleware/serverRateLimits.js";
import { CUSTOMER_COOKIE, createStorefrontCustomerAccounts } from "../services/storefrontAccounts/storefrontCustomerAccounts.js";

// contul clientului magazinului (Business): comanda nouă se leagă de cont DOAR cu sesiunea acestui magazin
const customerAccounts = createStorefrontCustomerAccounts();

const router = Router();

const hostOf = (req) => (typeof req.query.host === "string" ? req.query.host : "");
// sitemap.xml / robots.txt: cererea vine prin rescrierea Vercel a domeniului (x-forwarded-host = domeniul
// vizitatorului) sau cu ?host= explicit. Hostul decide DOAR ce magazin public se citește.
const seoHostOf = (req) => hostOf(req) || String(req.get("x-forwarded-host") || "").split(",")[0].trim();

/** Rezolvă domeniul; răspunde direct la suspendat / necunoscut. */
async function liveStore(req, res) {
  const result = await publicStorefront({ host: hostOf(req) });
  res.set("Vary", "Origin");
  if (result.state === "live") return result;
  res.set("Cache-Control", "public, max-age=30, s-maxage=30");
  if (result.state === "suspended") res.status(410).json({ ok: false, state: "suspended", canonicalHost: result.canonicalHost });
  else res.status(404).json({ ok: false, state: "unknown" });
  return null;
}

const handle = (label, run) => async (req, res) => {
  try {
    const ctx = await liveStore(req, res);
    if (!ctx) return undefined;
    const body = await run(ctx, req);
    if (!body || body.notFound) {
      res.set("Cache-Control", "public, max-age=30, s-maxage=30");
      return res.status(404).json({ ok: false, state: "not_found" });
    }
    res.set("Cache-Control", "public, max-age=60, s-maxage=60");
    return res.json({ ok: true, ...body });
  } catch (error) {
    console.error(`[storefront] ${label}`, { code: error?.code, message: error?.message });
    res.set("Cache-Control", "no-store");
    return res.status(500).json({ ok: false, state: "error" });
  }
};

router.get(
  "/site",
  handle("site", async (ctx) => ({
    state: "live",
    canonicalHost: ctx.canonicalHost,
    // adresa Artfest a unui magazin cu domeniu propriu live: aplicația trimite vizitatorul spre domeniu
    ...(ctx.redirectTo ? { redirectTo: ctx.redirectTo } : {}),
    version: ctx.version,
    publishedAt: ctx.publishedAt,
    ...(await siteResponse(ctx)),
  }))
);
router.get("/products", handle("products", (ctx, req) => productsResponse(ctx, req.query)));
router.get(
  "/products/:productId",
  handle("product", async (ctx, req) => {
    const product = await productResponse(ctx, req.params.productId);
    return product ? { product } : null;
  })
);

/*
 * SEO: metadatele paginii (aplicația Storefront și, după aprobare, injectarea în HTML la Vercel), sitemap și
 * robots per domeniu. Doar versiunea publicată; orice alt host => neindexabil (storefrontSeo.js).
 */
const seoFailure = (res, label, error, type = "json") => {
  console.error(`[storefront] ${label}`, { code: error?.code, message: error?.message });
  res.set("Cache-Control", "no-store");
  // indisponibil temporar: 503, ca motoarele să nu scoată paginile din index
  return type === "json" ? res.status(503).json({ ok: false, state: "error" }) : res.status(503).type("text/plain").send("");
};
router.get("/seo", async (req, res) => {
  try {
    const seo = await storefrontPageSeo({ host: hostOf(req), path: typeof req.query.path === "string" ? req.query.path : "/" });
    res.set("Cache-Control", seo.status === 200 ? "public, max-age=60, s-maxage=300" : "public, max-age=30, s-maxage=30");
    res.set("Vary", "Origin");
    return res.json({ ok: true, seo });
  } catch (error) {
    return seoFailure(res, "seo", error);
  }
});
router.get("/sitemap.xml", async (req, res) => {
  try {
    const out = await storefrontSitemap({ host: seoHostOf(req) });
    res.set("Cache-Control", out.status === 200 ? "public, max-age=600, s-maxage=3600" : "public, max-age=60, s-maxage=60");
    res.set("X-Robots-Tag", "noindex");
    if (out.status !== 200) return res.status(out.status).type("text/plain").send("");
    return res.type("application/xml").send(out.body);
  } catch (error) {
    return seoFailure(res, "sitemap", error, "text");
  }
});
router.get("/robots.txt", async (req, res) => {
  try {
    const out = await storefrontRobots({ host: seoHostOf(req) });
    res.set("Cache-Control", "public, max-age=600, s-maxage=3600");
    return res.status(out.status).type("text/plain").send(out.body);
  } catch (error) {
    return seoFailure(res, "robots", error, "text");
  }
});

/*
 * Coșul: liniile vin din browserul clientului (coș separat pe fiecare domeniu), prețurile și stocul se
 * recalculează aici la fiecare afișare. Doar magazinele publicate și cu abonament activ (liveStore): Basic,
 * abonament expirat, magazin suspendat sau domeniu necunoscut nu au coș. Răspuns necacheat (e per client).
 */
router.post("/cart", async (req, res) => {
  try {
    const ctx = await liveStore(req, res);
    if (!ctx) return undefined;
    res.set("Cache-Control", "no-store");
    return res.json({ ok: true, ...(await cartResponse(ctx, req.body)) });
  } catch (error) {
    res.set("Cache-Control", "no-store");
    if (error instanceof StorefrontCartError) return res.status(error.status).json({ ok: false, error: error.code, message: error.message });
    console.error("[storefront] cart", { code: error?.code, message: error?.message });
    return res.status(500).json({ ok: false, state: "error" });
  }
});

/*
 * Checkout fără cont pe domeniul propriu. Identitatea magazinului: hostul trece prin poarta domeniului
 * (conectat + aprobat + abonament activ), iar produsele trebuie să fie ale acelui magazin; comanda se creează
 * doar pe server (prețuri, transport, canal). Limitare pe IP (aceeași politică observe/enforce ca restul API-ului).
 */
const checkoutQuoteLimiter = createIpModeLimiter({ name: "storefront-checkout-quote", windowMs: 10 * 60 * 1000, max: 120 });
const checkoutPlaceLimiter = createIpModeLimiter({ name: "storefront-checkout-place", windowMs: 10 * 60 * 1000, max: 20 });
const orderViewLimiter = createIpModeLimiter({ name: "storefront-order-view", windowMs: 10 * 60 * 1000, max: 60 });

const checkoutHandle = (label, run) => async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    return res.json({ ok: true, ...(await run(req)) });
  } catch (error) {
    if (error instanceof StorefrontCheckoutError) {
      return res.status(error.status).json({ ok: false, error: error.code, message: error.message, ...error.extra });
    }
    console.error(`[storefront] ${label}`, { code: error?.code, message: error?.message });
    return res.status(500).json({ ok: false, error: "checkout_failed", message: "A apărut o eroare. Încearcă din nou." });
  }
};

router.post("/checkout/quote", checkoutQuoteLimiter, checkoutHandle("checkout quote", (req) => storefrontCheckoutQuote({ host: hostOf(req), body: req.body || {} })));
router.post(
  "/checkout/place",
  checkoutPlaceLimiter,
  checkoutHandle("checkout place", async (req) =>
    placeStorefrontOrder({
      host: hostOf(req),
      body: req.body || {},
      meta: { ip: req.ip || null, userAgent: req.headers["user-agent"] || "" },
      storefrontCustomerId: req.cookies?.[CUSTOMER_COOKIE] ? await customerAccounts.checkoutCustomerId(hostOf(req), req.cookies[CUSTOMER_COOKIE]) : null,
    })
  )
);
// reluarea plății: aceeași limită ca plasarea (fiecare apel deschide o sesiune Stripe)
router.post(
  "/orders/:orderId/pay",
  checkoutPlaceLimiter,
  checkoutHandle("order pay", (req) =>
    startStorefrontPayment({ host: hostOf(req), orderId: req.params.orderId, token: req.get("x-order-token") || "" })
  )
);
router.get(
  "/orders/:orderId",
  orderViewLimiter,
  checkoutHandle("order view", async (req) => ({
    order: await getStorefrontOrder({ host: hostOf(req), orderId: req.params.orderId, token: req.get("x-order-token") || "" }),
  }))
);

// factura emisă de magazin pentru comandă: același cod de acces (antet X-Order-Token), doar comanda acestui magazin
router.get("/orders/:orderId/invoices/:invoiceId/pdf", orderViewLimiter, async (req, res) => {
  try {
    const orderId = await authorizeStorefrontOrder({ host: hostOf(req), orderId: req.params.orderId, token: req.get("x-order-token") || "" });
    const invoice = await findClientInvoice({ invoiceId: req.params.invoiceId, orderId });
    if (!invoice) return res.status(404).json({ error: "invoice_not_found" });
    await sendClientInvoicePdf(res, invoice, { render: renderInvoiceHtml, toPdf: htmlToPdfBuffer, documentOf: (inv) => invoiceDocumentBuffer({ invoice: inv }) });
  } catch (error) {
    if (error?.status === 404 || error?.httpStatus === 404 || error?.code === "order_not_found") return res.status(404).json({ error: "invoice_not_found" });
    console.error("[storefront] invoice pdf:", error?.code || error?.message);
    res.status(500).json({ error: "invoice_pdf_failed" });
  }
});

export default router;
