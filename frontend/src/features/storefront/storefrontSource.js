// src/features/storefront/storefrontSource.js
//
// De unde își ia datele aplicația magazinului. Aceeași interfață pentru:
//  - public (domeniul): /api/storefront/... ?host=  -> versiunea PUBLICATĂ. Adresă relativă: pe domeniu,
//    /api/* e rescris spre backend (aceeași origine, fără CORS); local, prin proxy-ul Vite;
//  - previzualizare: /api/vendors/me/store-builder/<serviceId>/site/... -> CIORNA salvată, doar proprietarul.
// Erorile au `status` (404 = inexistent, 410 = suspendat).

import { api } from "../../lib/api.js";
import { STORE_BUILDER_API } from "../storeBuilder/storeBuilderLogic.js";

/*
 * Originea API-ului public al magazinului. Gol (producție, local) = adresă relativă, ca până acum.
 * Doar pentru previzualizarea Vercel de test (docs/domenii-seo-magazine.md §8): VITE_STOREFRONT_API_ORIGIN
 * = backendul DEV, pentru că rescrierea /api/* din vercel.json duce mereu la backendul de producție.
 */
export function storefrontApiUrl(url, origin = import.meta.env?.VITE_STOREFRONT_API_ORIGIN) {
  const base = String(origin || "").trim().replace(/\/+$/, "").replace(/\/api$/i, "");
  if (!base || !/^https:\/\//i.test(base) || !String(url).startsWith("/api/storefront/")) return url;
  return `${base}${url}`;
}

const qs = (params) => {
  const s = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== "")).toString();
  return s ? `?${s}` : "";
};

// credentials: "omit" implicit; contul clientului (cookie host-only al magazinului) folosește "same-origin"
async function getJson(url, headers = {}, credentials = "omit") {
  const res = await fetch(storefrontApiUrl(url), { headers: { Accept: "application/json", ...headers }, credentials });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const error = new Error(data?.state || `HTTP ${res.status}`);
    error.status = res.status;
    error.data = data;
    throw error;
  }
  return data;
}

async function postJson(url, body, headers = {}, credentials = "omit", method = "POST") {
  const res = await fetch(storefrontApiUrl(url), {
    method,
    headers: { Accept: "application/json", "Content-Type": "application/json", ...headers },
    credentials,
    body: JSON.stringify(body),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const error = new Error(data?.message || data?.state || `HTTP ${res.status}`);
    error.status = res.status;
    error.data = data;
    throw error;
  }
  return data;
}

export function publicSource(host) {
  return {
    mode: "public",
    host,
    // coșul validat de server (prețuri, stoc, variante); nu salvează nimic
    cart: (lines) => postJson(`/api/storefront/cart${qs({ host })}`, { lines }),
    site: () => getJson(`/api/storefront/site${qs({ host })}`),
    // metadatele SEO ale paginii curente (titlu, canonical, Open Graph, JSON-LD); doar versiunea publicată
    seo: (path) => getJson(`/api/storefront/seo${qs({ host, path })}`),
    products: (query = {}) => getJson(`/api/storefront/products${qs({ ...query, host })}`),
    product: (id) => getJson(`/api/storefront/products/${encodeURIComponent(id)}${qs({ host })}`),
    // checkout fără cont: sumarul (recalculat pe server), plasarea, confirmarea (token doar în header)
    checkoutQuote: (body) => postJson(`/api/storefront/checkout/quote${qs({ host })}`, body),
    // "same-origin": pe domeniu, sesiunea clientului (dacă există) leagă comanda de cont; fără cont = ca înainte
    placeOrder: (body) => postJson(`/api/storefront/checkout/place${qs({ host })}`, body, {}, "same-origin"),
    account: accountSource(host),
    order: (id, token) => getJson(`/api/storefront/orders/${encodeURIComponent(id)}${qs({ host })}`, { "X-Order-Token": token }),
    pay: (id, token) => postJson(`/api/storefront/orders/${encodeURIComponent(id)}/pay${qs({ host })}`, {}, { "X-Order-Token": token }),
    // factura emisă de magazin: PDF descărcat cu tokenul în header (niciodată în URL)
    invoicePdf: async (id, invoiceId, token) => {
      const res = await fetch(storefrontApiUrl(`/api/storefront/orders/${encodeURIComponent(id)}/invoices/${encodeURIComponent(invoiceId)}/pdf${qs({ host })}`), {
        headers: { Accept: "application/pdf", "X-Order-Token": token },
        credentials: "omit",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.blob();
    },
  };
}

/**
 * Contul clientului magazinului (doar pe domeniu, aceeași origine; previzualizarea nu are conturi).
 * Sesiunea = cookie httpOnly al domeniului; tokenurile din emailuri vin în fragment (#t=) și se trimit în corp.
 */
function accountSource(host) {
  const at = (path) => `/api/storefront/account${path}${qs({ host })}`;
  const get = (path) => getJson(at(path), {}, "same-origin");
  const send = (path, body = {}, method = "POST") => postJson(at(path), body, {}, "same-origin", method);
  return {
    status: () => get("/status"),
    register: (body) => send("/register", body),
    verifyEmail: (token) => send("/verify-email", { token }),
    login: (body) => send("/login", body),
    logout: () => send("/logout"),
    forgotPassword: (email) => send("/password/forgot", { email }),
    resetPassword: (token, password) => send("/password/reset", { token, password }),
    changePassword: (currentPassword, newPassword) => send("/password/change", { currentPassword, newPassword }),
    me: () => get("/me"),
    updateProfile: (body) => send("/me", body, "PATCH"),
    addresses: () => get("/addresses"),
    saveAddress: (body, id = null) => (id ? send(`/addresses/${encodeURIComponent(id)}`, body, "PUT") : send("/addresses", body)),
    deleteAddress: (id) => send(`/addresses/${encodeURIComponent(id)}`, {}, "DELETE"),
    orders: () => get("/orders"),
    order: (id) => get(`/orders/${encodeURIComponent(id)}`),
    exportData: () => get("/export"),
    deleteAccount: (password) => send("/delete", { password }),
    invoicePdf: async (orderId, invoiceId) => {
      const res = await fetch(storefrontApiUrl(at(`/orders/${encodeURIComponent(orderId)}/invoices/${encodeURIComponent(invoiceId)}/pdf`)), { headers: { Accept: "application/pdf" }, credentials: "same-origin" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.blob();
    },
  };
}

export function previewSource(serviceId) {
  const root = `${STORE_BUILDER_API}/${encodeURIComponent(serviceId)}/site`;
  const call = (url, opts) =>
    api(url, opts).catch((error) => {
      if (error && error.status == null && error.response?.status) error.status = error.response.status;
      throw error;
    });
  return {
    mode: "preview",
    serviceId,
    // coșul de PREVIZUALIZARE al proprietarului: aceeași validare, nicio comandă
    cart: (lines) => call(`${root}/cart`, { method: "POST", body: { lines } }),
    site: () => call(root),
    products: (query = {}) => call(`${root}/products${qs(query)}`),
    product: (id) => call(`${root}/products/${encodeURIComponent(id)}`),
    // previzualizare: doar sumarul; nu se plasează comenzi
    checkoutQuote: (body) => call(`${root}/checkout/quote`, { method: "POST", body }),
    placeOrder: null,
    order: null,
  };
}
