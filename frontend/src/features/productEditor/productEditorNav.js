// src/features/productEditor/productEditorNav.js
//
// Logica comună a editorului de produs (furnizor + Admin), fără React:
//   - mersul la câmpul / secțiunea care trebuie corectată (deschide <details>, derulează, focus);
//   - textele scurte din cardul de previzualizare (preț, disponibilitate, configurare);
//   - împărțirea verificării comune (checkProductForPublish) în „împiedică publicarea” / „recomandări”.
// Nimic de aici nu salvează și nu apelează serverul.

const FOCUSABLE = "input:not([type='hidden']):not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])";

/** Ținta din checkProductForPublish / ProductOrderTrial merge la secțiunile ProductOrderModeSection. */
export function isSellTarget(target) {
  return target?.step === "customization";
}

/**
 * Lista de id-uri DOM de încercat pentru o țintă: ancorele ei (cu aliasurile formularului curent),
 * apoi rezerva pe pas (ex. „details” -> cardul cu denumirea).
 */
export function anchorsForTarget(target, { aliases = {}, stepFallbacks = {} } = {}) {
  const anchors = Array.isArray(target?.anchors) ? target.anchors : [];
  const list = [];
  for (const anchor of anchors) {
    if (aliases[anchor]) list.push(aliases[anchor]);
    list.push(anchor);
  }
  const fallback = stepFallbacks[target?.step];
  if (fallback) list.push(...[].concat(fallback));
  return [...new Set(list.filter(Boolean))];
}

/** Derulează la primul element existent și îl activează (deschide secțiunile închise din jurul lui). */
export function revealElement(ids, doc = typeof document !== "undefined" ? document : null) {
  if (!doc) return false;
  for (const id of ids) {
    const element = doc.getElementById(id);
    if (!element) continue;
    let parent = element.parentElement;
    while (parent) {
      if (parent.tagName === "DETAILS" && !parent.open) parent.open = true;
      parent = parent.parentElement;
    }
    if (element.tagName === "DETAILS" && !element.open) element.open = true;
    element.scrollIntoView?.({ behavior: "smooth", block: "center" });
    const focusTarget = element.matches?.(FOCUSABLE) ? element : element.querySelector?.(FOCUSABLE);
    try {
      (focusTarget || element).focus?.({ preventScroll: true });
    } catch {
      /* focus indisponibil */
    }
    return true;
  }
  return false;
}

/* ---------------- verificare ---------------- */

/**
 * Împarte verificarea în două liste clare. `extraErrors` = reguli proprii salvării
 * (ex. fotografie lipsă, confirmare GPSR), deja aplicate de buton.
 */
export function readinessGroups(check, extraErrors = []) {
  const errors = [...extraErrors, ...(check?.errors || [])];
  const seen = new Set();
  const uniqueErrors = errors.filter((item) => {
    const key = item.code || item.message;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { errors: uniqueErrors, recommendations: check?.recommendations || [] };
}

/* ---------------- previzualizare ---------------- */

function fields(schema) {
  if (Array.isArray(schema)) return schema;
  if (Array.isArray(schema?.fields)) return schema.fields;
  return [];
}

function normalizeMode(value) {
  if (value === "DIRECT") return "READY_TO_BUY";
  if (value === "CUSTOMIZABLE") return "OPTIONS";
  return value || "READY_TO_BUY";
}

function formatRon(value) {
  const number = Number(String(value ?? "").replace(",", "."));
  if (!Number.isFinite(number) || number <= 0) return "";
  return `${number.toLocaleString("ro-RO", { minimumFractionDigits: number % 1 ? 2 : 0, maximumFractionDigits: 2 })} lei`;
}

const AVAILABILITY_TEXT = {
  PREORDER: "Precomandă",
  SOLD_OUT: "Epuizat",
};

/** Rezumatul afișat în cardul de previzualizare (doar text, din formularul curent, nesalvat). */
export function previewSummary(form = {}) {
  const mode = normalizeMode(form.orderMode);
  const options = fields(form.optionsSchema);
  const custom = fields(form.customSchema);
  const price = formatRon(form.price);
  const availability = String(form.availability || "").toUpperCase();

  let priceText;
  if (mode === "QUOTE_ONLY") priceText = price ? `Ofertă personalizată · de la ${price}` : "Preț la cerere (ofertă)";
  else priceText = price ? (options.length ? `de la ${price}` : price) : "Preț necompletat";

  let availabilityText;
  if (AVAILABILITY_TEXT[availability]) availabilityText = AVAILABILITY_TEXT[availability];
  else if (mode === "READY_TO_BUY") {
    const qty = Number(form.readyQty);
    availabilityText = Number.isFinite(qty) && String(form.readyQty ?? "") !== "" ? (qty > 0 ? `În stoc: ${qty} buc.` : "Stoc epuizat") : "Stoc necompletat";
  } else if (mode === "OPTIONS") {
    const days = Number(form.leadTimeDays);
    availabilityText = Number.isFinite(days) && days > 0 ? `Realizat la comandă în ${days} ${days === 1 ? "zi" : "zile"}` : "Realizat la comandă";
  } else availabilityText = "Clientul cere o ofertă";

  const configParts = [];
  if (options.length) configParts.push(`${options.length} ${options.length === 1 ? "variantă" : "variante"}`);
  if (custom.length) configParts.push(`${custom.length} ${custom.length === 1 ? "câmp de personalizare" : "câmpuri de personalizare"}`);

  return {
    mode,
    priceText,
    availabilityText,
    configText: configParts.join(" · "),
    title: String(form.title || "").trim(),
    mainImage: Array.isArray(form.images) && form.images.length ? form.images[0] : null,
    imageCount: Array.isArray(form.images) ? form.images.length : 0,
  };
}
