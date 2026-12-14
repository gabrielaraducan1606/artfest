// src/pages/Cadou/cadouStore.js
//
// Catalogul public artfest.ro/cadou: apeluri API + coșul local. Coșul păstrează DOAR id-uri și
// cantități (fără nume, telefon sau alte date personale). Adăugarea în coș NU este o rezervare:
// prețurile și disponibilitatea se verifică pe server la fiecare cotație și la trimitere.

import { api } from "../../lib/api.js";

export const CART_KEY = "artfest_cadou_cart_v1";
const SUBMIT_KEY = "artfest_cadou_submit_key_v1";
export const PAGE_SIZE = 24;

export const BUDGETS = [
  { key: "", label: "Orice buget" },
  { key: "0-30", label: "Sub 30 lei", min: 0, max: 2999 },
  { key: "30-50", label: "30 – 50 lei", min: 3000, max: 5000 },
  { key: "50-100", label: "50 – 100 lei", min: 5001, max: 10000 },
  { key: "100-150", label: "100 – 150 lei", min: 10001, max: 15000 },
  { key: "150-200", label: "150 – 200 lei", min: 15001, max: 20000 },
  { key: "200+", label: "Peste 200 lei", min: 20001, max: Infinity },
];

export const SORTS = [
  { key: "recommended", label: "Recomandate" },
  { key: "price_asc", label: "Preț crescător" },
  { key: "price_desc", label: "Preț descrescător" },
  { key: "recent", label: "Cele mai noi" },
];

export const PAYMENT_LABELS = {
  CASH_ON_PICKUP: "Numerar la ridicare",
  CARD_ON_PICKUP: "Card la ridicare",
};

export function formatLei(cents) {
  const v = Number(cents || 0) / 100;
  return `${v.toLocaleString("ro-RO", { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 })} lei`;
}

/** Căutare fără diacritice / majuscule (ș, ş, ț, ţ, ă, â, î). */
export function fold(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function matches(item, q) {
  const term = fold(q);
  if (!term) return true;
  const hay = fold(`${item.title} ${item.creator || ""}`);
  return term.split(" ").every((t) => hay.includes(t));
}

export function inBudget(item, key) {
  const b = BUDGETS.find((x) => x.key === key);
  if (!b || !b.key) return true;
  return item.priceCents >= b.min && item.priceCents <= b.max;
}

export function sortItems(list, key) {
  const out = [...list];
  if (key === "price_asc") out.sort((a, b) => a.priceCents - b.priceCents);
  else if (key === "price_desc") out.sort((a, b) => b.priceCents - a.priceCents);
  else if (key === "recent") out.sort((a, b) => String(b.addedAt || "").localeCompare(String(a.addedAt || "")));
  else out.sort((a, b) => Number(b.featured) - Number(a.featured) || Number(Boolean(b.image)) - Number(Boolean(a.image)));
  return out;
}

/* ---------- coșul (localStorage, doar id + cantitate) ---------- */

const emptyCart = () => ({ items: {}, packaging: {} });

export function loadCart() {
  try {
    const raw = JSON.parse(localStorage.getItem(CART_KEY) || "null");
    if (!raw || typeof raw !== "object") return emptyCart();
    const clean = (o) =>
      Object.fromEntries(
        Object.entries(o || {})
          .filter(([id, q]) => /^[A-Za-z0-9_-]{1,64}$/.test(id) && Number.isInteger(q) && q > 0)
          .slice(0, 40)
      );
    return { items: clean(raw.items), packaging: clean(raw.packaging) };
  } catch {
    return emptyCart();
  }
}

export function saveCart(cart) {
  try {
    localStorage.setItem(CART_KEY, JSON.stringify({ items: cart.items, packaging: cart.packaging }));
  } catch {
    /* stocare indisponibilă (navigare privată) - coșul rămâne în memorie */
  }
}

export function clearCart() {
  try {
    localStorage.removeItem(CART_KEY);
  } catch {
    /* ignorat */
  }
}

export const cartCount = (cart) => Object.values(cart.items).reduce((s, q) => s + q, 0);

export const cartBody = (cart) => ({
  items: Object.entries(cart.items).map(([id, quantity]) => ({ id, quantity })),
  packaging: Object.entries(cart.packaging).map(([id, quantity]) => ({ id, quantity })),
});

/* ---------- cheia de idempotență a trimiterii (stabilă la reîncercare / dublu click) ---------- */

function randomKey() {
  const a = new Uint8Array(18);
  (globalThis.crypto || window.crypto).getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function submitKey() {
  try {
    let k = sessionStorage.getItem(SUBMIT_KEY);
    if (!k) {
      k = randomKey();
      sessionStorage.setItem(SUBMIT_KEY, k);
    }
    return k;
  } catch {
    return randomKey();
  }
}

export function resetSubmitKey() {
  try {
    sessionStorage.removeItem(SUBMIT_KEY);
  } catch {
    /* ignorat */
  }
}

/* ---------- API ---------- */

export const fetchCatalog = () => api("/api/public/cadou");
export const fetchItem = (id) => api(`/api/public/cadou/items/${encodeURIComponent(id)}`);
export const fetchQuote = (cart) => api("/api/public/cadou/quote", { method: "POST", body: cartBody(cart) });
export const sendReservation = (body, key) =>
  api("/api/public/cadou/reservations", { method: "POST", body, headers: { "Idempotency-Key": key } });

export function catalogUrl(path = "") {
  const origin = typeof window !== "undefined" ? window.location.origin : "https://www.artfest.ro";
  return `${origin}/cadou${path}`;
}

/** Distribuire nativă (telefon) cu copiere ca rezervă. Întoarce „shared” | „copied” | „failed”. */
export async function shareLink({ url, title, text }) {
  try {
    if (navigator.share) {
      await navigator.share({ url, title, text });
      return "shared";
    }
  } catch (e) {
    if (e?.name === "AbortError") return "cancelled";
  }
  try {
    await navigator.clipboard.writeText(url);
    return "copied";
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = url;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok ? "copied" : "failed";
    } catch {
      return "failed";
    }
  }
}

// „Pentru mama” -> „Mama” (eticheta scurtă din „Pentru cine cauți un cadou?”; numele complet rămâne
// în aria-label)
export function recipientShortName(name) {
  const s = String(name || "").replace(/^pentru\s+/i, "").trim();
  return s ? s.charAt(0).toLocaleUpperCase("ro-RO") + s.slice(1) : String(name || "");
}
