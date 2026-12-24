// src/features/storefront/storefrontCart.js
//
// Coșul unui magazin independent, păstrat în browser (pur, testabil cu node --test).
//
// Izolare:
//   - fiecare domeniu are originea lui, deci și stocarea lui (browserul nu le amestecă);
//   - cheia include în plus domeniul (public) sau magazinul (previzualizare), iar previzualizarea are un
//     prefix propriu: coșul de test al furnizorului nu e niciodată coșul unui client;
//   - coșul marketplace-ului (CartItem în baza de date / „guest_cart” în browser) nu e citit și nu e scris.
//
// Ce se păstrează: produsul, cantitatea, variantele, personalizarea și prețul VĂZUT la adăugare (doar ca să
// putem spune „prețul s-a modificat”). Prețurile, stocul și disponibilitatea vin MEREU de la server
// (POST .../cart), la fiecare afișare a coșului; nicio comandă nu se poate baza pe ce e aici.

export const STOREFRONT_CART_VERSION = 1;
export const MAX_CART_LINES = 100; // ca pe server
export const MAX_LINE_QTY = 99;
export const CART_EVENT = "artfest:storefront-cart";

const plain = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});

/** Cheia de stocare: public = după domeniu, previzualizare = după magazin (separate). */
export function cartStorageKey({ mode, host, serviceId }) {
  if (mode === "preview") return `artfest:storefront-cart:preview:${String(serviceId || "")}`;
  return `artfest:storefront-cart:${String(host || "").toLowerCase()}`;
}

/** Obiect cu chei sortate, fără valori goale (aceeași idee ca normalizeCartData din backend). */
function normalized(value) {
  const out = {};
  for (const key of Object.keys(plain(value)).sort()) {
    const v = value[key];
    if (v === undefined || v === null || (typeof v === "string" && !v.trim())) continue;
    if (Array.isArray(v) && !v.length) continue;
    out[key] = typeof v === "string" ? v.trim() : v;
  }
  return out;
}

/** Aceeași configurație (produs + variante + personalizare) = aceeași linie. */
export function lineKey(line) {
  return JSON.stringify([
    String(line?.productId || ""),
    normalized(line?.selectedOptions),
    normalized(line?.customAnswers),
    normalized(line?.repeatedGroupAnswers),
  ]);
}

const clampQty = (n) => Math.min(MAX_LINE_QTY, Math.max(1, Number.parseInt(n, 10) || 1));

function cleanLine(raw) {
  const line = plain(raw);
  if (!line.productId) return null;
  const seen = Number(line.seenUnitPriceCents);
  const clean = {
    productId: String(line.productId),
    qty: clampQty(line.qty),
    selectedOptions: normalized(line.selectedOptions),
    customAnswers: normalized(line.customAnswers),
    repeatedGroupAnswers: normalized(line.repeatedGroupAnswers),
    seenUnitPriceCents: Number.isInteger(seen) && seen >= 0 ? seen : null,
    addedAt: typeof line.addedAt === "string" ? line.addedAt : null,
  };
  return { ...clean, key: lineKey(clean) };
}

export function readCart(key, { storage = globalThis.localStorage } = {}) {
  try {
    const parsed = JSON.parse(storage?.getItem(key) || "null");
    if (!parsed || parsed.v !== STOREFRONT_CART_VERSION || !Array.isArray(parsed.lines)) return [];
    return parsed.lines.map(cleanLine).filter(Boolean).slice(0, MAX_CART_LINES);
  } catch {
    return [];
  }
}

/** @returns {boolean} false = stocarea nu e disponibilă (coșul rămâne doar pe pagina deschisă) */
export function writeCart(key, lines, { storage = globalThis.localStorage } = {}) {
  try {
    if (!lines.length) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify({ v: STOREFRONT_CART_VERSION, lines: lines.map(({ key: _k, ...l }) => l) }));
    return true;
  } catch {
    return false;
  }
}

/** Adaugă (sau mărește cantitatea liniei identice). */
export function addLine(lines, raw, { now = new Date() } = {}) {
  const line = cleanLine({ ...raw, addedAt: now.toISOString() });
  if (!line) return { lines, added: false, reason: "invalid" };
  const existing = lines.find((l) => l.key === line.key);
  if (existing) {
    return {
      lines: lines.map((l) => (l.key === line.key ? { ...l, qty: clampQty(l.qty + line.qty), seenUnitPriceCents: line.seenUnitPriceCents ?? l.seenUnitPriceCents } : l)),
      added: true,
    };
  }
  if (lines.length >= MAX_CART_LINES) return { lines, added: false, reason: "too_many" };
  return { lines: [line, ...lines], added: true };
}

export const setLineQty = (lines, key, qty) => lines.map((l) => (l.key === key ? { ...l, qty: clampQty(qty) } : l));
export const removeLine = (lines, key) => lines.filter((l) => l.key !== key);
export const countItems = (lines) => lines.reduce((sum, l) => sum + (Number(l.qty) || 0), 0);

/** Ce trimitem serverului (fără cheile locale). */
export const linesForServer = (lines) =>
  lines.map(({ key, productId, qty, selectedOptions, customAnswers, repeatedGroupAnswers, seenUnitPriceCents }) => ({
    clientKey: key,
    productId,
    qty,
    selectedOptions,
    customAnswers,
    repeatedGroupAnswers,
    seenUnitPriceCents,
  }));

/**
 * După validarea serverului: cantitățile reduse și prețurile actuale devin cele păstrate (mesajele au fost deja
 * afișate o dată). Liniile indisponibile rămân, ca clientul să vadă de ce, până le elimină.
 * Liniile serverului vin în aceeași ordine (unite pe configurație identică).
 */
export function reconcileWithServer(lines, serverLines = []) {
  // două linii locale identice pentru server (ex. câmp necunoscut ignorat) -> o linie a serverului: păstrăm prima
  const seen = new Set();
  return lines.flatMap((l) => {
    const s = serverLineFor(l, serverLines);
    if (s && (s.clientKeys || []).length > 1) {
      const id = s.clientKeys.join("|");
      if (seen.has(id)) return [];
      seen.add(id);
    }
    if (!s || (s.status !== "ok" && s.status !== "adjusted")) return [l];
    return [{ ...l, qty: clampQty(s.qty), seenUnitPriceCents: Number.isInteger(s.unitPriceCents) ? s.unitPriceCents : l.seenUnitPriceCents }];
  });
}

/** Linia serverului corespunzătoare unei linii locale. */
export function serverLineFor(line, serverLines = []) {
  return serverLines.find((s) => (s.clientKeys || []).includes(line.key)) || null;
}

export function formatCents(cents, currency = "RON") {
  if (!Number.isFinite(cents)) return "";
  return new Intl.NumberFormat("ro-RO", { style: "currency", currency }).format(cents / 100);
}
