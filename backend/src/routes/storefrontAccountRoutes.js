// backend/src/routes/storefrontAccountRoutes.js
//
// Contul clientului pe domeniul magazinului independent (montat sub /api/storefront/account, ?host= ca restul
// rutelor magazinului) + accesul la documentele istorice pe domeniul Artfest (/api/store-customer-documents).
// Logica: services/storefrontAccounts/storefrontCustomerAccounts.js. Sesiunea: cookie sf_customer (host-only).
// Comutator oprit (STOREFRONT_CUSTOMER_ACCOUNTS_ENABLED) -> 404 peste tot.
import { Router } from "express";
import { createIpModeLimiter } from "../middleware/serverRateLimits.js";
import { CUSTOMER_COOKIE, CustomerAccountError, cookieOptions, createStorefrontCustomerAccounts } from "../services/storefrontAccounts/storefrontCustomerAccounts.js";
import { findClientInvoice, sendClientInvoicePdf } from "../services/vendorClientInvoices.js";
import { invoiceDocumentBuffer } from "../services/invoicing/vendorInvoicing.js";
import { renderInvoiceHtml } from "../lib/invoiceHtmlTemplate.js";
import { htmlToPdfBuffer } from "../lib/htmlToPdf.js";

const hostOf = (req) => (typeof req.query.host === "string" ? req.query.host : "");
const tokenOf = (req) => req.cookies?.[CUSTOMER_COOKIE] || null;

const authLimiter = createIpModeLimiter({ name: "storefront-account-auth", windowMs: 15 * 60 * 1000, max: 20 });
const mailLimiter = createIpModeLimiter({ name: "storefront-account-mail", windowMs: 60 * 60 * 1000, max: 10 });
const readLimiter = createIpModeLimiter({ name: "storefront-account-read", windowMs: 10 * 60 * 1000, max: 120 });

function send(res, fn) {
  return Promise.resolve()
    .then(fn)
    .then((body) => {
      res.set("Cache-Control", "no-store");
      res.json(body);
    })
    .catch((error) => {
      res.set("Cache-Control", "no-store");
      if (error instanceof CustomerAccountError) return res.status(error.status).json({ ok: false, error: error.code, message: error.message });
      if (error?.code === "P2021" || error?.code === "P2022") return res.status(404).json({ ok: false, error: "not_found" }); // migrație neaplicată
      console.error("[storefront account]", error?.code || error?.message);
      res.status(500).json({ ok: false, error: "server_error", message: "A apărut o eroare. Încearcă din nou." });
    });
}

async function sendInvoice(res, invoiceId, orderId) {
  const invoice = await findClientInvoice({ invoiceId, orderId });
  if (!invoice) return res.status(404).json({ error: "invoice_not_found" });
  res.set("Cache-Control", "no-store");
  return sendClientInvoicePdf(res, invoice, { render: renderInvoiceHtml, toPdf: htmlToPdfBuffer, documentOf: (inv) => invoiceDocumentBuffer({ invoice: inv }) });
}

export function createStorefrontAccountRouter({ accounts = createStorefrontCustomerAccounts(), env = process.env } = {}) {
  const router = Router();
  const setSession = (res, token) => res.cookie(CUSTOMER_COOKIE, token, cookieOptions(env));
  const clearSession = (res) => res.clearCookie(CUSTOMER_COOKIE, { ...cookieOptions(env), maxAge: undefined });

  router.get("/status", readLimiter, (req, res) => send(res, () => accounts.status(hostOf(req), tokenOf(req))));
  router.post("/register", mailLimiter, (req, res) => send(res, () => accounts.register(hostOf(req), req.body || {})));
  router.post("/verify-email", authLimiter, (req, res) => send(res, () => accounts.verifyEmail(hostOf(req), req.body?.token)));
  router.post("/login", authLimiter, (req, res) =>
    send(res, async () => {
      const out = await accounts.login(hostOf(req), req.body || {});
      setSession(res, out.token);
      return { ok: true, customer: out.customer, mode: out.mode };
    })
  );
  router.post("/logout", (req, res) => {
    clearSession(res);
    res.set("Cache-Control", "no-store").json({ ok: true });
  });
  router.post("/password/forgot", mailLimiter, (req, res) => send(res, () => accounts.forgotPassword(hostOf(req), req.body || {})));
  router.post("/password/reset", authLimiter, (req, res) => send(res, () => accounts.resetPassword(hostOf(req), req.body || {})));
  router.post("/password/change", authLimiter, (req, res) =>
    send(res, async () => {
      const out = await accounts.changePassword(hostOf(req), tokenOf(req), req.body || {});
      setSession(res, out.token); // celelalte sesiuni se închid, aceasta rămâne
      return { ok: true };
    })
  );
  router.get("/me", readLimiter, (req, res) => send(res, () => accounts.me(hostOf(req), tokenOf(req))));
  router.patch("/me", readLimiter, (req, res) => send(res, () => accounts.updateProfile(hostOf(req), tokenOf(req), req.body || {})));
  router.get("/addresses", readLimiter, (req, res) => send(res, () => accounts.listAddresses(hostOf(req), tokenOf(req))));
  router.post("/addresses", readLimiter, (req, res) => send(res, () => accounts.saveAddress(hostOf(req), tokenOf(req), req.body || {})));
  router.put("/addresses/:id", readLimiter, (req, res) => send(res, () => accounts.saveAddress(hostOf(req), tokenOf(req), req.body || {}, req.params.id)));
  router.delete("/addresses/:id", readLimiter, (req, res) => send(res, () => accounts.deleteAddress(hostOf(req), tokenOf(req), req.params.id)));
  router.get("/orders", readLimiter, (req, res) => send(res, () => accounts.orders(hostOf(req), tokenOf(req))));
  router.get("/orders/:orderId", readLimiter, (req, res) => send(res, () => accounts.order(hostOf(req), tokenOf(req), req.params.orderId)));
  router.get("/orders/:orderId/invoices/:invoiceId/pdf", readLimiter, async (req, res) => {
    try {
      const orderId = await accounts.authorizeInvoice(hostOf(req), tokenOf(req), req.params.orderId);
      await sendInvoice(res, req.params.invoiceId, orderId);
    } catch (error) {
      if (error instanceof CustomerAccountError) return res.status(error.status === 401 ? 401 : 404).json({ error: error.status === 401 ? "unauthenticated" : "invoice_not_found" });
      console.error("[storefront account] invoice pdf:", error?.code || error?.message);
      res.status(500).json({ error: "invoice_pdf_failed" });
    }
  });
  router.get("/export", readLimiter, (req, res) => send(res, () => accounts.exportData(hostOf(req), tokenOf(req))));
  router.post("/delete", authLimiter, (req, res) =>
    send(res, async () => {
      const out = await accounts.deleteAccount(hostOf(req), tokenOf(req), req.body || {});
      clearSession(res);
      return out;
    })
  );
  return router;
}

/** Documentele istorice pe domeniul Artfest (magazin nepublicat / domeniu deconectat). Tokenul vine în antet. */
export function createStoreCustomerDocumentsRouter({ accounts = createStorefrontCustomerAccounts() } = {}) {
  const router = Router();
  const tokenOfHeader = (req) => String(req.get("x-documents-token") || "");
  router.post("/request", mailLimiter, (req, res) => send(res, () => accounts.requestDocumentsLink(req.body || {})));
  router.get("/", readLimiter, (req, res) => send(res, () => accounts.documentsByToken(tokenOfHeader(req))));
  router.get("/orders/:orderId/invoices/:invoiceId/pdf", readLimiter, async (req, res) => {
    try {
      const orderId = await accounts.authorizeDocumentInvoice(tokenOfHeader(req), req.params.orderId);
      await sendInvoice(res, req.params.invoiceId, orderId);
    } catch (error) {
      if (error instanceof CustomerAccountError) return res.status(404).json({ error: "invoice_not_found" });
      console.error("[store documents] invoice pdf:", error?.code || error?.message);
      res.status(500).json({ error: "invoice_pdf_failed" });
    }
  });
  return router;
}

export default createStorefrontAccountRouter();
